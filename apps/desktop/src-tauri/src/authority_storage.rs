//! The SQL plugin borrows a connection for each execute call. A logical event
//! write must instead hold one native transaction until all projections commit.
use serde_json::{json, Value};
use sqlx::{Pool, Row, Sqlite};
use tauri::State;
use tauri_plugin_sql::{DbInstances, DbPool};

#[tauri::command]
pub(crate) async fn save_authority_event_v2(
    databases: State<'_, DbInstances>,
    database_url: String,
    event: Value,
) -> Result<bool, String> {
    validate_database_url(&database_url)?;
    // Use only an already loaded plugin pool: never open a renderer-supplied path.
    let pool = {
        let instances = databases.0.read().await;
        match instances.get(&database_url) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            None => return Err("本地数据库尚未初始化".into()),
        }
    };
    persist_authority_event(&pool, &event).await
}

fn validate_database_url(value: &str) -> Result<(), String> {
    let name = value
        .strip_prefix("sqlite:")
        .ok_or("仅支持已加载的本地 SQLite 数据库")?;
    if !(4..=128).contains(&name.len())
        || !name.ends_with(".db")
        || name.starts_with('.')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err("数据库名称必须是安全的 SQLite 文件名".into());
    }
    Ok(())
}

struct Metadata<'a> {
    room_id: &'a str,
    event_id: &'a str,
    sequence: i64,
    occurred_at: &'a str,
}

fn metadata(event: &Value) -> Result<Metadata<'_>, String> {
    let object = event.as_object().ok_or("V2 权威事件必须是对象")?;
    if event.get("protocolVersion").and_then(Value::as_u64) != Some(2)
        || object.keys().any(|key| {
            !matches!(
                key.as_str(),
                "protocolVersion"
                    | "roomId"
                    | "eventId"
                    | "sequence"
                    | "sender"
                    | "occurredAt"
                    | "audience"
                    | "causedByCommandId"
                    | "type"
                    | "payload"
            )
        })
        || !event.get("sender").is_some_and(Value::is_object)
        || !event.get("audience").is_some_and(Value::is_object)
        || !event.get("payload").is_some_and(Value::is_object)
    {
        return Err("V2 权威事件结构无效".into());
    }
    let text = |key: &str| {
        event
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("V2 权威事件缺少 {key}"))
    };
    let room_id = text("roomId")?;
    let event_id = text("eventId")?;
    let occurred_at = text("occurredAt")?;
    let event_type = text("type")?;
    let sequence = event
        .get("sequence")
        .and_then(Value::as_i64)
        .filter(|seq| *seq > 0 && *seq <= 9_007_199_254_740_991)
        .ok_or("V2 权威事件序号无效")?;
    if room_id.is_empty()
        || room_id.len() > 128
        || !room_id.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'-')
                || (i > 0 && matches!(b, b'.' | b':'))
        })
        || event_id.len() != 36
        || !event_id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
        || occurred_at.is_empty()
        || occurred_at.len() > 64
        || occurred_at.chars().any(char::is_control)
        || event_type.is_empty()
        || event_type.len() > 80
        || !event_type
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b == b'.')
    {
        return Err("V2 权威事件标识或时间无效".into());
    }
    Ok(Metadata {
        room_id,
        event_id,
        sequence,
        occurred_at,
    })
}

fn db_error(error: sqlx::Error) -> String {
    format!("无法原子保存 V2 权威事件: {error}")
}

async fn persist_authority_event(pool: &Pool<Sqlite>, event: &Value) -> Result<bool, String> {
    let meta = metadata(event)?;
    let serialized = serde_json::to_string(event).map_err(|_| "无法编码 V2 权威事件")?;
    let full_view = json!({"view":"full","event":event});
    let view_json = serde_json::to_string(&full_view).map_err(|_| "无法编码 V2 完整投影")?;

    // Acquire the writer before any conflict reads. Every statement below uses
    // this same connection; dropping the transaction rolls back on all errors.
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await.map_err(db_error)?;
    let room = sqlx::query("SELECT protocol_version, local_role FROM rooms WHERE id=?")
        .bind(meta.room_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(db_error)?
        .ok_or("V2 房间必须先保存")?;
    if room.get::<i64, _>("protocol_version") != 2 || room.get::<String, _>("local_role") != "host"
    {
        return Err("只有本机 V2 主持房间可以保存权威事件".into());
    }
    let existing = sqlx::query("SELECT event_id, seq, event_json FROM room_authority_events_v2 WHERE room_id=? AND (event_id=? OR seq=?)")
        .bind(meta.room_id).bind(meta.event_id).bind(meta.sequence)
        .fetch_all(&mut *transaction).await.map_err(db_error)?;
    let inserted = existing.is_empty();
    if !inserted {
        let row = &existing[0];
        let stored: Value = serde_json::from_str(row.get::<&str, _>("event_json"))
            .map_err(|_| "已有 V2 权威事件 JSON 无效")?;
        if existing.len() != 1
            || row.get::<&str, _>("event_id") != meta.event_id
            || row.get::<i64, _>("seq") != meta.sequence
            || stored != *event
        {
            return Err("V2 权威事件 ID、序号或内容冲突".into());
        }
    }

    let views = sqlx::query("SELECT event_id, seq, visibility, view_json FROM room_event_views_v2 WHERE room_id=? AND (event_id=? OR seq=?)")
        .bind(meta.room_id).bind(meta.event_id).bind(meta.sequence)
        .fetch_all(&mut *transaction).await.map_err(db_error)?;
    let mut upgrade_view = false;
    if let Some(row) = views.first() {
        if views.len() != 1
            || row.get::<&str, _>("event_id") != meta.event_id
            || row.get::<i64, _>("seq") != meta.sequence
        {
            return Err("V2 投影事件 ID 或序号冲突".into());
        }
        let stored: Value = serde_json::from_str(row.get::<&str, _>("view_json"))
            .map_err(|_| "已有 V2 投影 JSON 无效")?;
        if row.get::<&str, _>("visibility") == "redacted"
            && stored.get("view").and_then(Value::as_str) == Some("redacted")
        {
            upgrade_view = true;
        } else if row.get::<&str, _>("visibility") != "full" || stored != full_view {
            return Err("V2 完整事件投影不能被修改或降级".into());
        }
    }

    if !inserted && !views.is_empty() && !upgrade_view {
        transaction.commit().await.map_err(db_error)?;
        return Ok(false);
    }
    if inserted {
        sqlx::query("INSERT INTO room_authority_events_v2 (room_id,event_id,seq,occurred_at,event_json) VALUES (?,?,?,?,?)")
            .bind(meta.room_id).bind(meta.event_id).bind(meta.sequence).bind(meta.occurred_at).bind(&serialized)
            .execute(&mut *transaction).await.map_err(db_error)?;
    }
    if views.is_empty() {
        sqlx::query("INSERT INTO room_event_views_v2 (room_id,event_id,seq,visibility,occurred_at,view_json) VALUES (?,?,?,'full',?,?)")
            .bind(meta.room_id).bind(meta.event_id).bind(meta.sequence).bind(meta.occurred_at).bind(&view_json)
            .execute(&mut *transaction).await.map_err(db_error)?;
    } else if upgrade_view {
        sqlx::query("UPDATE room_event_views_v2 SET visibility='full',occurred_at=?,view_json=? WHERE room_id=? AND event_id=? AND seq=?")
            .bind(meta.occurred_at).bind(&view_json).bind(meta.room_id).bind(meta.event_id).bind(meta.sequence)
            .execute(&mut *transaction).await.map_err(db_error)?;
    }
    sqlx::query("UPDATE rooms SET last_seq=MAX(last_seq,?),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND protocol_version=2")
        .bind(meta.sequence).bind(meta.room_id).execute(&mut *transaction).await.map_err(db_error)?;
    transaction.commit().await.map_err(db_error)?;
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }
    async fn fixture() -> (tempfile::TempDir, Pool<Sqlite>) {
        let directory = tempfile::tempdir().unwrap();
        let options = SqliteConnectOptions::new()
            .filename(directory.path().join("authority.db"))
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal);
        let pool = SqlitePoolOptions::new()
            .min_connections(4)
            .max_connections(8)
            .connect_with(options)
            .await
            .unwrap();
        for migration in [
            include_str!("../migrations/0001_initial.sql"),
            include_str!("../migrations/0002_module_revision_history.sql"),
            include_str!("../migrations/0003_assets_boards_and_seats.sql"),
            include_str!("../migrations/0004_protocol_v2.sql"),
            include_str!("../migrations/0005_asset_transfer_persistence.sql"),
            include_str!("../migrations/0006_module_drafts.sql"),
        ] {
            sqlx::raw_sql(migration).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO rooms (id,name,local_role,local_peer_id,host_peer_id,invite_token,relay_url,created_at,updated_at,protocol_version) VALUES ('room-test','test','host','peer-host','peer-host','test-token','wss://test.invalid','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',2)").execute(&pool).await.unwrap();
        (directory, pool)
    }
    fn event(sequence: i64) -> Value {
        json!({"protocolVersion":2,"roomId":"room-test","eventId":format!("00000000-0000-4000-8000-{sequence:012}"),"sequence":sequence,"occurredAt":"2026-11-07T00:00:00Z","sender":{"seatId":"host","role":"host","displayName":"KP","extensions":{}},"audience":{"kind":"room"},"type":"chat.message","payload":{"message":format!("真实SQLite事件 {sequence} 🦋"),"format":"plain"}})
    }
    async fn counts(pool: &Pool<Sqlite>) -> (i64, i64, i64) {
        let row=sqlx::query("SELECT (SELECT COUNT(*) FROM room_authority_events_v2) AS authority,(SELECT COUNT(*) FROM room_event_views_v2) AS views,(SELECT last_seq FROM rooms WHERE id='room-test') AS last_seq").fetch_one(pool).await.unwrap();
        (row.get("authority"), row.get("views"), row.get("last_seq"))
    }
    #[test]
    fn command_inputs_cannot_open_paths_or_accept_invalid_event_metadata() {
        assert!(validate_database_url("sqlite:coc-room.db").is_ok());
        for path in [
            "sqlite:../user.db",
            "sqlite:F:/secret.db",
            "sqlite:.hidden.db",
            "sqlite:foo.db?mode=rw",
            "postgres:foo.db",
        ] {
            assert!(validate_database_url(path).is_err());
        }
        let mut e = event(1);
        assert!(metadata(&e).is_ok());
        e["sequence"] = json!(0);
        assert!(metadata(&e).is_err());
        e["sequence"] = json!(1);
        e["roomId"] = json!("../bad");
        assert!(metadata(&e).is_err());
    }
    #[test]
    fn separate_pool_connections_reproduce_the_split_transaction_lock() {
        runtime().block_on(async {
            let (_dir, pool) = fixture().await;
            let transaction = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            let mut unrelated = pool.acquire().await.unwrap();
            sqlx::query("PRAGMA busy_timeout=60")
                .execute(&mut *unrelated)
                .await
                .unwrap();
            let error = sqlx::query("UPDATE rooms SET name='blocked' WHERE id='room-test'")
                .execute(&mut *unrelated)
                .await
                .unwrap_err();
            assert_eq!(
                error.as_database_error().and_then(|e| e.code()).as_deref(),
                Some("5")
            );
            transaction.rollback().await.unwrap();
            sqlx::query("UPDATE rooms SET name='unlocked' WHERE id='room-test'")
                .execute(&mut *unrelated)
                .await
                .unwrap();
            drop(unrelated);
            pool.close().await;
        });
    }
    #[test]
    fn duplicate_events_and_redacted_upgrades_preserve_atomic_identity() {
        runtime().block_on(async {
        let (_dir,pool)=fixture().await;let e=event(1);
        let redacted=json!({"view":"redacted","protocolVersion":2,"roomId":"room-test","eventId":e["eventId"],"sequence":1,"occurredAt":e["occurredAt"]});
        sqlx::query("INSERT INTO room_event_views_v2 (room_id,event_id,seq,visibility,occurred_at,view_json) VALUES ('room-test',?,1,'redacted',?,?)").bind(e["eventId"].as_str().unwrap()).bind(e["occurredAt"].as_str().unwrap()).bind(redacted.to_string()).execute(&pool).await.unwrap();
        assert!(persist_authority_event(&pool,&e).await.unwrap());assert!(!persist_authority_event(&pool,&e).await.unwrap());assert_eq!(counts(&pool).await,(1,1,1));
        let stored:String=sqlx::query_scalar("SELECT view_json FROM room_event_views_v2").fetch_one(&pool).await.unwrap();assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(),json!({"view":"full","event":e}));
        let mut changed=e.clone();changed["payload"]["message"]=json!("mutated");assert!(persist_authority_event(&pool,&changed).await.is_err());
        changed=e.clone();changed["sequence"]=json!(2);assert!(persist_authority_event(&pool,&changed).await.is_err());
        changed=event(2);changed["sequence"]=json!(1);assert!(persist_authority_event(&pool,&changed).await.is_err());assert_eq!(counts(&pool).await,(1,1,1));pool.close().await;
    });
    }
    #[test]
    fn failed_final_statement_rolls_back_both_tables_and_releases_the_writer() {
        runtime().block_on(async {
        let (_dir,pool)=fixture().await;
        sqlx::raw_sql("CREATE TRIGGER fail_room_progress BEFORE UPDATE OF last_seq ON rooms BEGIN SELECT RAISE(ABORT,'injected final statement failure'); END;").execute(&pool).await.unwrap();
        assert!(persist_authority_event(&pool,&event(1)).await.unwrap_err().contains("injected final statement failure"));assert_eq!(counts(&pool).await,(0,0,0));
        sqlx::query("DROP TRIGGER fail_room_progress").execute(&pool).await.unwrap();assert!(persist_authority_event(&pool,&event(1)).await.unwrap());assert_eq!(counts(&pool).await,(1,1,1));pool.close().await;
    });
    }
    #[test]
    fn projection_conflicts_and_missing_rooms_leave_no_partial_authority() {
        runtime().block_on(async {
        let (_dir,pool)=fixture().await;let other=event(2);
        sqlx::query("INSERT INTO room_event_views_v2 (room_id,event_id,seq,visibility,occurred_at,view_json) VALUES ('room-test',?,1,'full',?,?)").bind(other["eventId"].as_str().unwrap()).bind(other["occurredAt"].as_str().unwrap()).bind(json!({"view":"full","event":other}).to_string()).execute(&pool).await.unwrap();
        assert!(persist_authority_event(&pool,&event(1)).await.is_err());assert_eq!(counts(&pool).await,(0,1,0));
        sqlx::query("DELETE FROM room_event_views_v2").execute(&pool).await.unwrap();let mut missing=event(1);missing["roomId"]=json!("missing");assert!(persist_authority_event(&pool,&missing).await.is_err());
        assert_eq!(counts(&pool).await,(0,0,0));sqlx::query("UPDATE rooms SET local_role='player' WHERE id='room-test'").execute(&pool).await.unwrap();assert!(persist_authority_event(&pool,&event(1)).await.is_err());assert_eq!(counts(&pool).await,(0,0,0));pool.close().await;
    });
    }
    #[test]
    fn parallel_ui_reads_and_event_writes_share_no_transaction_state() {
        runtime().block_on(async {
            let (_dir, pool) = fixture().await;
            let mut workers = Vec::new();
            for index in 0..6 {
                let cloned = pool.clone();
                workers.push(tokio::spawn(async move {
                    for offset in 1..=8 {
                        let seq = index * 8 + offset;
                        assert!(persist_authority_event(&cloned, &event(seq)).await.unwrap());
                        assert!(!persist_authority_event(&cloned, &event(seq)).await.unwrap());
                    }
                }));
            }
            for _ in 0..3 {
                let cloned = pool.clone();
                workers.push(tokio::spawn(async move {
                    for _ in 0..80 {
                        let (authority, views, _) = counts(&cloned).await;
                        assert_eq!(authority, views);
                        sqlx::query("UPDATE rooms SET name=name WHERE id='room-test'")
                            .execute(&cloned)
                            .await
                            .unwrap();
                        tokio::task::yield_now().await;
                    }
                }));
            }
            for worker in workers {
                worker.await.unwrap();
            }
            assert_eq!(counts(&pool).await, (48, 48, 48));
            let e = event(49);
            let mut duplicates = Vec::new();
            for _ in 0..8 {
                let cloned = pool.clone();
                let candidate = e.clone();
                duplicates.push(tokio::spawn(async move {
                    persist_authority_event(&cloned, &candidate).await.unwrap()
                }));
            }
            let mut inserted = 0;
            for worker in duplicates {
                inserted += usize::from(worker.await.unwrap());
            }
            assert_eq!(inserted, 1);
            assert_eq!(counts(&pool).await, (49, 49, 49));
            pool.close().await;
        });
    }
}
