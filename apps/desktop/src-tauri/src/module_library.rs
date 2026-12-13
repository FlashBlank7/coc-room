//! 本地模组书架的唯一写入入口；原件路径只能由已校验的摘要生成。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{Pool, Row, Sqlite, SqliteConnection};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tauri::{Manager, State};
use tauri_plugin_sql::{DbInstances, DbPool};

const ORIGINAL: &str = "org.coc-room.original-source.v1";
const PDF_LIMIT: usize = 200 * 1024 * 1024;
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OriginalSource {
    file_name: String,
    mime_type: String,
    byte_length: u64,
    sha256: String,
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    page_count: Option<u64>,
}

impl OriginalSource {
    fn validate(&self) -> Result<(), String> {
        if self.file_name.trim() != self.file_name
            || self.file_name.is_empty()
            || self.file_name.encode_utf16().count() > 255
            || !self.file_name.to_lowercase().ends_with(".pdf")
            || self
                .file_name
                .chars()
                .any(|c| c <= '\u{1f}' || "<>:\"/\\|?*".contains(c))
            || self.mime_type != "application/pdf"
            || self.byte_length == 0
            || self.byte_length > PDF_LIMIT as u64
            || !valid_sha(&self.sha256)
            || self
                .page_count
                .is_some_and(|n| n == 0 || n > SAFE_INTEGER as u64)
        {
            return Err("PDF 原件元数据无效".into());
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(crate) enum SourceKey {
    Revision(i64),
    Hash(String),
}

impl SourceKey {
    fn text(&self) -> Result<String, String> {
        match self {
            Self::Revision(n) if *n > 0 && *n <= SAFE_INTEGER => Ok(n.to_string()),
            Self::Hash(hash) if valid_sha(hash) => Ok(hash.to_lowercase()),
            _ => Err("原件索引必须是有效修订号或 SHA-256".into()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum LibraryWrite {
    Save {
        package: Value,
        #[serde(rename = "sourceText")]
        source_text: String,
        #[serde(
            rename = "expectedBaseRevision",
            default,
            deserialize_with = "optional_non_null"
        )]
        expected_base_revision: Option<i64>,
        #[serde(default)]
        restore: bool,
        #[serde(rename = "requireOriginal", default)]
        require_original: bool,
    },
    Delete {
        #[serde(rename = "moduleId")]
        module_id: String,
        #[serde(default, deserialize_with = "optional_non_null")]
        revision: Option<i64>,
    },
    Bind {
        #[serde(rename = "moduleId")]
        module_id: String,
        key: SourceKey,
        original: OriginalSource,
    },
    Unbind {
        #[serde(rename = "moduleId")]
        module_id: String,
        key: SourceKey,
    },
}

fn optional_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn valid_sha(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_module_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'-')
                || (i > 0 && matches!(b, b'.' | b':'))
        })
    {
        return Err("模组标识无效".into());
    }
    Ok(())
}

fn gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn source_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // 冒烟运行只使用启动时已验证的隔离目录，禁止退回真实用户资料。
    let base = if let Some(qa) = crate::smoke_isolation::current() {
        qa.roaming.clone()
    } else {
        if std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref() == Some("1") {
            return Err("隔离测试环境尚未初始化".into());
        }
        app.path().app_data_dir().map_err(|e| e.to_string())?
    };
    let root = base.join("module-sources");
    fs::create_dir_all(&root).map_err(|e| format!("无法创建原件目录: {e}"))?;
    if fs::symlink_metadata(&root)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("原件目录不能是符号链接".into());
    }
    Ok(root)
}

async fn database_pool(databases: &DbInstances, url: &str) -> Result<Pool<Sqlite>, String> {
    // 只取插件已加载的池；不接受路径，也不会打开渲染进程指定的数据库。
    if url != "sqlite:coc-room.db" {
        return Err("仅支持已加载的模组资料库".into());
    }
    match databases.0.read().await.get(url) {
        Some(DbPool::Sqlite(pool)) => Ok(pool.clone()),
        None => Err("本地数据库尚未初始化".into()),
    }
}

fn db_error(e: sqlx::Error) -> String {
    format!("模组资料库操作失败: {e}")
}

fn pdf_digest(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > PDF_LIMIT || !bytes.starts_with(b"%PDF-") {
        return Err("PDF 原件格式无效或超过 200 MiB".into());
    }
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn verified_pdf(root: &Path, original: &OriginalSource) -> Result<Option<Vec<u8>>, String> {
    original.validate()?;
    let path = root.join(format!("{}.pdf", original.sha256.to_lowercase()));
    let metadata = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法读取 PDF 原件: {e}")),
    };
    if !metadata.file_type().is_file() || metadata.len() != original.byte_length {
        return Err("PDF 原件长度或文件类型不符".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(PDF_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 != original.byte_length
        || pdf_digest(&bytes)? != original.sha256.to_lowercase()
    {
        return Err("PDF 原件摘要不符".into());
    }
    Ok(Some(bytes))
}

fn stage(root: &Path, bytes: &[u8]) -> Result<String, String> {
    let hash = pdf_digest(bytes)?;
    let original = OriginalSource {
        file_name: "original.pdf".into(),
        mime_type: "application/pdf".into(),
        byte_length: bytes.len() as u64,
        sha256: hash.clone(),
        page_count: None,
    };
    if verified_pdf(root, &original)?.is_some() {
        return Ok(hash);
    }
    let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    temp.write_all(bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    if fs::read(temp.path()).map_err(|e| e.to_string())? != bytes {
        return Err("PDF 暂存校验失败".into());
    }
    let destination = root.join(format!("{hash}.pdf"));
    if let Err(e) = temp.persist_noclobber(destination) {
        if verified_pdf(root, &original)?.is_none() {
            return Err(format!("无法原子保存 PDF 原件: {}", e.error));
        }
    }
    verified_pdf(root, &original)?.ok_or("PDF 原件保存后丢失")?;
    Ok(hash)
}

#[tauri::command]
pub(crate) async fn stage_module_pdf(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("PDF 上传必须使用原始二进制".into());
    };
    let _guard = gate().lock().await;
    stage(&source_root(&app)?, bytes)
}

fn package_original(package: &Value) -> Result<Option<OriginalSource>, String> {
    package
        .get("extensions")
        .and_then(|e| e.get(ORIGINAL))
        .map(|value| {
            let original: OriginalSource =
                serde_json::from_value(value.clone()).map_err(|_| "PDF 原件扩展无效")?;
            original.validate()?;
            Ok(original)
        })
        .transpose()
}

fn validate_source_document(package: &Value, original: &OriginalSource) -> Result<(), String> {
    if package.get("schemaVersion").and_then(Value::as_i64) != Some(2) {
        return Ok(());
    }
    if let Some(documents) = package.get("sourceDocuments").and_then(Value::as_array) {
        let pdfs = documents
            .iter()
            .filter(|document| {
                document.get("mediaType").and_then(Value::as_str) == Some("application/pdf")
            })
            .collect::<Vec<_>>();
        if !pdfs.is_empty()
            && !pdfs.iter().any(|document| {
                document
                    .get("fileSha256")
                    .and_then(Value::as_str)
                    .is_some_and(|sha| sha.eq_ignore_ascii_case(&original.sha256))
            })
        {
            return Err("PDF 原件与 V2 蓝图文件摘要不一致".into());
        }
    }
    Ok(())
}

fn same_original(a: &OriginalSource, b: &OriginalSource) -> bool {
    let mut a = a.clone();
    let mut b = b.clone();
    a.sha256.make_ascii_lowercase();
    b.sha256.make_ascii_lowercase();
    a == b
}

async fn bind(
    connection: &mut SqliteConnection,
    root: &Path,
    module_id: &str,
    key: &SourceKey,
    original: &OriginalSource,
) -> Result<(), String> {
    let key_text = key.text()?;
    original.validate()?;
    if matches!(key, SourceKey::Hash(hash) if !hash.eq_ignore_ascii_case(&original.sha256)) {
        return Err("原件索引与摘要不符".into());
    }
    if let SourceKey::Revision(revision) = key {
        let saved: Option<String> =
            sqlx::query_scalar("SELECT module_json FROM modules WHERE id=? AND revision=?")
                .bind(module_id)
                .bind(revision)
                .fetch_optional(&mut *connection)
                .await
                .map_err(db_error)?;
        if let Some(saved) = saved {
            let package: Value = serde_json::from_str(&saved).map_err(|_| "已存模组 JSON 无效")?;
            validate_source_document(&package, original)?;
            if package_original(&package)?
                .is_some_and(|expected| !same_original(&expected, original))
            {
                return Err("原件与已存修订的扩展不符".into());
            }
        }
    } else {
        let saved: Vec<String> = sqlx::query_scalar("SELECT module_json FROM modules WHERE id=?")
            .bind(module_id)
            .fetch_all(&mut *connection)
            .await
            .map_err(db_error)?;
        for saved in saved {
            let package: Value = serde_json::from_str(&saved).map_err(|_| "已存模组 JSON 无效")?;
            if let Some(expected) = package_original(&package)? {
                if expected.sha256.eq_ignore_ascii_case(&original.sha256) {
                    validate_source_document(&package, original)?;
                }
                if expected.sha256.eq_ignore_ascii_case(&original.sha256)
                    && !same_original(&expected, original)
                {
                    return Err("原件与已存修订的扩展不符".into());
                }
            }
        }
    }
    verified_pdf(root, original)?.ok_or("PDF 原件尚未暂存")?;
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT original_json FROM module_source_refs WHERE module_id=? AND source_key=?",
    )
    .bind(module_id)
    .bind(&key_text)
    .fetch_optional(&mut *connection)
    .await
    .map_err(db_error)?;
    if let Some(existing) = existing {
        let existing: OriginalSource =
            serde_json::from_str(&existing).map_err(|_| "已有原件元数据无效")?;
        if !same_original(&existing, original) {
            return Err("同一原件索引不能覆盖为不同文件或元数据".into());
        }
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO module_source_refs(module_id,source_key,sha256,original_json) VALUES(?,?,?,?)",
    )
    .bind(module_id)
    .bind(key_text)
    .bind(original.sha256.to_lowercase())
    .bind(serde_json::to_string(original).map_err(|e| e.to_string())?)
    .execute(&mut *connection)
    .await
    .map_err(db_error)?;
    Ok(())
}

async fn persist(pool: &Pool<Sqlite>, root: &Path, request: LibraryWrite) -> Result<(), String> {
    let mut connection = pool.acquire().await.map_err(db_error)?;
    sqlx::query("PRAGMA busy_timeout=5000")
        .execute(&mut *connection)
        .await
        .map_err(db_error)?;
    // 先取得写锁，再读取当前版本；所有冲突检查与写入都保留在同一事务中。
    let mut transaction = sqlx::Connection::begin_with(&mut *connection, "BEGIN IMMEDIATE")
        .await
        .map_err(db_error)?;
    let mut garbage = Vec::<String>::new();
    match request {
        LibraryWrite::Save {
            mut package,
            source_text,
            expected_base_revision,
            restore,
            require_original,
        } => {
            let module_id = package
                .get("moduleId")
                .and_then(Value::as_str)
                .ok_or("模组缺少标识")?;
            validate_module_id(module_id)?;
            let revision = package
                .get("revision")
                .and_then(Value::as_i64)
                .filter(|v| *v > 0 && *v <= SAFE_INTEGER)
                .ok_or("模组修订号无效")?;
            let schema = package
                .get("schemaVersion")
                .and_then(Value::as_i64)
                .filter(|v| matches!(v, 1 | 2))
                .ok_or("模组协议版本无效")?;
            // 允许先按修订暂存再提交。新修订补戳，备份恢复必须保留历史原包。
            let prebound: Option<String> = sqlx::query_scalar(
                "SELECT original_json FROM module_source_refs WHERE module_id=? AND source_key=?",
            )
            .bind(module_id)
            .bind(revision.to_string())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(db_error)?;
            if let Some(json) = prebound {
                let bound: OriginalSource =
                    serde_json::from_str(&json).map_err(|_| "已有原件元数据无效")?;
                bound.validate()?;
                validate_source_document(&package, &bound)?;
                if let Some(declared) = package_original(&package)? {
                    if !same_original(&bound, &declared) {
                        return Err("该修订已绑定其他 PDF".into());
                    }
                } else if !restore {
                    let extensions = package
                        .get_mut("extensions")
                        .and_then(Value::as_object_mut)
                        .ok_or("模组扩展无效")?;
                    extensions.insert(
                        ORIGINAL.to_string(),
                        serde_json::to_value(&bound).map_err(|e| e.to_string())?,
                    );
                }
            }
            let module_id = package["moduleId"].as_str().ok_or("模组缺少标识")?;
            let metadata = package
                .get("metadata")
                .and_then(Value::as_object)
                .ok_or("模组缺少元数据")?;
            let text = |key: &str| {
                metadata
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| format!("模组缺少 {key}"))
            };
            let latest: i64 =
                sqlx::query_scalar("SELECT COALESCE(MAX(revision),0) FROM modules WHERE id=?")
                    .bind(module_id)
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(db_error)?;
            let conflict = || format!("MODULE_REVISION_CONFLICT:{latest}");
            if let Some(expected) = expected_base_revision {
                if restore {
                    return Err("恢复历史修订不能同时指定当前版本比较".into());
                }
                if expected < 0
                    || expected >= SAFE_INTEGER
                    || latest != expected
                    || revision != expected + 1
                {
                    return Err(conflict());
                }
            } else if !restore && revision <= latest {
                return Err(conflict());
            }
            let existing = sqlx::query(
                "SELECT module_json,source_text FROM modules WHERE id=? AND revision=?",
            )
            .bind(module_id)
            .bind(revision)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(db_error)?;
            let original = package_original(&package)?;
            if let Some(original) = &original {
                validate_source_document(&package, original)?;
            }
            if let Some(existing) = existing {
                let stored: Value = serde_json::from_str(existing.get("module_json"))
                    .map_err(|_| "已存模组 JSON 无效")?;
                if !restore
                    || stored != package
                    || existing.get::<String, _>("source_text") != source_text
                {
                    return Err(conflict());
                }
            } else {
                sqlx::query("INSERT INTO modules(id,revision,title,schema_version,source_text,module_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
                    .bind(module_id).bind(revision).bind(text("title")?).bind(schema).bind(&source_text)
                    .bind(serde_json::to_string(&package).map_err(|e| e.to_string())?).bind(text("createdAt")?).bind(text("updatedAt")?)
                    .execute(&mut *transaction).await.map_err(db_error)?;
            }
            if let Some(original) = original {
                if verified_pdf(root, &original)?.is_some() {
                    bind(
                        &mut transaction,
                        root,
                        module_id,
                        &SourceKey::Revision(revision),
                        &original,
                    )
                    .await?;
                } else {
                    if require_original {
                        return Err("PDF 原件尚未暂存".into());
                    }
                    sqlx::query(
                        "DELETE FROM module_source_refs WHERE module_id=? AND source_key=?",
                    )
                    .bind(module_id)
                    .bind(revision.to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(db_error)?;
                }
            } else if require_original {
                return Err("模组缺少 PDF 原件扩展".into());
            }
        }
        LibraryWrite::Bind {
            module_id,
            key,
            original,
        } => {
            validate_module_id(&module_id)?;
            bind(&mut transaction, root, &module_id, &key, &original).await?;
        }
        LibraryWrite::Unbind { module_id, key } => {
            validate_module_id(&module_id)?;
            garbage = sqlx::query_scalar("DELETE FROM module_source_refs WHERE module_id=? AND source_key=? RETURNING sha256")
                .bind(module_id).bind(key.text()?).fetch_all(&mut *transaction).await.map_err(db_error)?;
        }
        LibraryWrite::Delete {
            module_id,
            revision,
        } => {
            validate_module_id(&module_id)?;
            if revision.is_some_and(|n| n <= 0 || n > SAFE_INTEGER) {
                return Err("模组修订号无效".into());
            }
            if let Some(revision) = revision {
                garbage = sqlx::query_scalar("DELETE FROM module_source_refs WHERE module_id=? AND source_key=? RETURNING sha256")
                    .bind(&module_id).bind(revision.to_string()).fetch_all(&mut *transaction).await.map_err(db_error)?;
                sqlx::query("DELETE FROM modules WHERE id=? AND revision=?")
                    .bind(&module_id)
                    .bind(revision)
                    .execute(&mut *transaction)
                    .await
                    .map_err(db_error)?;
            } else {
                garbage = sqlx::query_scalar(
                    "DELETE FROM module_source_refs WHERE module_id=? RETURNING sha256",
                )
                .bind(&module_id)
                .fetch_all(&mut *transaction)
                .await
                .map_err(db_error)?;
                sqlx::query("DELETE FROM modules WHERE id=?")
                    .bind(&module_id)
                    .execute(&mut *transaction)
                    .await
                    .map_err(db_error)?;
            }
        }
    }
    transaction.commit().await.map_err(db_error)?;
    if garbage.is_empty() {
        return Ok(());
    }
    // 先提交引用删除，再另取写锁回收；提交失败不能删除仍被引用的文件。
    let mut transaction = sqlx::Connection::begin_with(&mut *connection, "BEGIN IMMEDIATE")
        .await
        .map_err(db_error)?;
    for hash in garbage {
        let refs: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM module_source_refs WHERE sha256=?")
                .bind(&hash)
                .fetch_one(&mut *transaction)
                .await
                .map_err(db_error)?;
        if refs == 0 && valid_sha(&hash) {
            match fs::remove_file(root.join(format!("{}.pdf", hash.to_lowercase()))) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("无法移除未引用原件: {e}")),
            }
        }
    }
    transaction.commit().await.map_err(db_error)
}

#[tauri::command]
pub(crate) async fn module_library_write(
    app: tauri::AppHandle,
    databases: State<'_, DbInstances>,
    database_url: String,
    request: LibraryWrite,
) -> Result<(), String> {
    let _guard = gate().lock().await;
    persist(
        &database_pool(&databases, &database_url).await?,
        &source_root(&app)?,
        request,
    )
    .await
}

async fn lookup(
    pool: &Pool<Sqlite>,
    module_id: &str,
    key: &SourceKey,
) -> Result<Option<OriginalSource>, String> {
    validate_module_id(module_id)?;
    let key_text = key.text()?;
    let row: Option<String> = match key {
        SourceKey::Revision(_) => sqlx::query_scalar("SELECT original_json FROM module_source_refs WHERE module_id=? AND source_key=?")
            .bind(module_id).bind(key_text).fetch_optional(pool).await.map_err(db_error)?,
        SourceKey::Hash(_) => sqlx::query_scalar("SELECT original_json FROM module_source_refs WHERE module_id=? AND sha256=? ORDER BY source_key LIMIT 1")
            .bind(module_id).bind(key_text).fetch_optional(pool).await.map_err(db_error)?,
    };
    row.map(|json| {
        let original: OriginalSource = serde_json::from_str(&json).map_err(|_| "原件元数据无效")?;
        original.validate()?;
        Ok(original)
    })
    .transpose()
}

#[tauri::command]
pub(crate) async fn load_module_pdf(
    app: tauri::AppHandle,
    databases: State<'_, DbInstances>,
    database_url: String,
    module_id: String,
    key: SourceKey,
) -> Result<tauri::ipc::Response, String> {
    let _guard = gate().lock().await;
    let original = lookup(
        &database_pool(&databases, &database_url).await?,
        &module_id,
        &key,
    )
    .await?;
    let bytes = original
        .map(|o| verified_pdf(&source_root(&app)?, &o))
        .transpose()?
        .flatten()
        .unwrap_or_default();
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn module_pdf_metadata(
    app: tauri::AppHandle,
    databases: State<'_, DbInstances>,
    database_url: String,
    module_id: String,
    key: SourceKey,
) -> Result<Option<OriginalSource>, String> {
    let _guard = gate().lock().await;
    let original = lookup(
        &database_pool(&databases, &database_url).await?,
        &module_id,
        &key,
    )
    .await?;
    match original {
        Some(original) if verified_pdf(&source_root(&app)?, &original)?.is_some() => {
            Ok(Some(original))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    fn run(future: impl std::future::Future<Output = ()>) {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future);
    }

    async fn fixture() -> (tempfile::TempDir, Pool<Sqlite>) {
        let directory = tempfile::tempdir().unwrap();
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(directory.path().join("library-test.db"))
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        for migration in [
            include_str!("../migrations/0001_initial.sql"),
            include_str!("../migrations/0002_module_revision_history.sql"),
            include_str!("../migrations/0007_module_library.sql"),
        ] {
            sqlx::raw_sql(migration).execute(&pool).await.unwrap();
        }
        (directory, pool)
    }

    fn package(id: &str, revision: i64, original: Option<&OriginalSource>) -> Value {
        let mut package = json!({"schemaVersion":2,"moduleId":id,"revision":revision,
            "metadata":{"title":"原件测试","createdAt":"2026-12-13T00:00:00Z","updatedAt":"2026-12-13T00:00:00Z"},"extensions":{}});
        if let Some(original) = original {
            package["extensions"][ORIGINAL] = serde_json::to_value(original).unwrap();
        }
        package
    }

    fn save(package: Value, expected: Option<i64>, restore: bool, require: bool) -> LibraryWrite {
        LibraryWrite::Save {
            package,
            source_text: "原文".into(),
            expected_base_revision: expected,
            restore,
            require_original: require,
        }
    }

    fn original(root: &Path) -> OriginalSource {
        let bytes = b"%PDF-1.7\noriginal test";
        OriginalSource {
            file_name: "test.pdf".into(),
            mime_type: "application/pdf".into(),
            byte_length: bytes.len() as u64,
            sha256: stage(root, bytes).unwrap(),
            page_count: Some(1),
        }
    }

    #[test]
    fn raw_pdf_validation_dedup_and_tamper_detection() {
        assert!(serde_json::from_value::<LibraryWrite>(
            json!({"action":"delete","moduleId":"a","revision":null})
        )
        .is_err());
        let directory = tempfile::tempdir().unwrap();
        assert!(stage(directory.path(), b"not a pdf").is_err());
        let original = original(directory.path());
        assert_eq!(
            stage(directory.path(), b"%PDF-1.7\noriginal test").unwrap(),
            original.sha256
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
        fs::write(
            directory.path().join(format!("{}.pdf", original.sha256)),
            b"%PDF-tampered",
        )
        .unwrap();
        assert!(verified_pdf(directory.path(), &original).is_err());
        assert!(SourceKey::Hash("../test".into()).text().is_err());
        assert!(serde_json::from_value::<LibraryWrite>(
            json!({"action":"delete","moduleId":"a","untrusted":true})
        )
        .is_err());
    }

    #[test]
    fn early_binding_stamps_only_new_revisions() {
        run(async {
            let (directory, pool) = fixture().await;
            let pdf = original(directory.path());
            persist(
                &pool,
                directory.path(),
                LibraryWrite::Bind {
                    module_id: "early".into(),
                    key: SourceKey::Revision(1),
                    original: pdf.clone(),
                },
            )
            .await
            .unwrap();
            persist(
                &pool,
                directory.path(),
                save(package("early", 1, None), Some(0), false, false),
            )
            .await
            .unwrap();
            let raw: String =
                sqlx::query_scalar("SELECT module_json FROM modules WHERE id='early'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(
                package_original(&serde_json::from_str(&raw).unwrap()).unwrap(),
                Some(pdf)
            );
        });
    }

    #[test]
    fn concurrent_cas_and_immutable_restore() {
        run(async {
            let (directory, pool) = fixture().await;
            let first = package("module-cas", 1, None);
            let concurrent_save = |pool: Pool<Sqlite>, root: PathBuf, package: Value| {
                tokio::spawn(async move {
                    persist(&pool, &root, save(package, Some(0), false, false)).await
                })
            };
            let a = concurrent_save(pool.clone(), directory.path().to_path_buf(), first.clone());
            let b = concurrent_save(pool.clone(), directory.path().to_path_buf(), first.clone());
            let (a, b) = (a.await.unwrap(), b.await.unwrap());
            assert_ne!(a.is_ok(), b.is_ok());
            assert_eq!(a.err().or(b.err()).unwrap(), "MODULE_REVISION_CONFLICT:1");
            persist(
                &pool,
                directory.path(),
                save(first.clone(), None, true, false),
            )
            .await
            .unwrap();
            let mut changed = first;
            changed["metadata"]["title"] = json!("改写");
            assert!(
                persist(&pool, directory.path(), save(changed, None, true, false))
                    .await
                    .is_err()
            );
            persist(
                &pool,
                directory.path(),
                save(package("module-cas", 2, None), Some(1), false, false),
            )
            .await
            .unwrap();
            let revisions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM modules")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(revisions, 2);
        });
    }

    #[test]
    fn refs_are_module_scoped_and_gc_waits_for_last_reference() {
        run(async {
            let (directory, pool) = fixture().await;
            let original = original(directory.path());
            for id in ["module-a", "module-b"] {
                persist(
                    &pool,
                    directory.path(),
                    save(package(id, 1, Some(&original)), Some(0), false, true),
                )
                .await
                .unwrap();
            }
            assert!(
                lookup(&pool, "module-c", &SourceKey::Hash(original.sha256.clone()))
                    .await
                    .unwrap()
                    .is_none()
            );
            assert!(
                lookup(&pool, "module-a", &SourceKey::Hash(original.sha256.clone()))
                    .await
                    .unwrap()
                    .is_some()
            );
            persist(
                &pool,
                directory.path(),
                LibraryWrite::Delete {
                    module_id: "module-a".into(),
                    revision: Some(1),
                },
            )
            .await
            .unwrap();
            assert!(verified_pdf(directory.path(), &original).unwrap().is_some());
            let mut mismatch = original.clone();
            mismatch.file_name = "different.pdf".into();
            assert!(persist(
                &pool,
                directory.path(),
                LibraryWrite::Bind {
                    module_id: "module-b".into(),
                    key: SourceKey::Revision(1),
                    original: mismatch
                }
            )
            .await
            .is_err());
            persist(
                &pool,
                directory.path(),
                LibraryWrite::Unbind {
                    module_id: "module-b".into(),
                    key: SourceKey::Revision(1),
                },
            )
            .await
            .unwrap();
            assert!(verified_pdf(directory.path(), &original).unwrap().is_none());
            sqlx::raw_sql(include_str!("../migrations/0007_module_library.sql"))
                .execute(&pool)
                .await
                .unwrap();
            assert!(lookup(&pool, "module-b", &SourceKey::Revision(1))
                .await
                .unwrap()
                .is_none());
        });
    }

    #[test]
    fn detached_save_requires_opt_in_for_missing_pdf_and_trigger_registers_cli_insert() {
        run(async {
            let (directory, pool) = fixture().await;
            let original = original(directory.path());
            fs::remove_file(directory.path().join(format!("{}.pdf", original.sha256))).unwrap();
            assert!(persist(
                &pool,
                directory.path(),
                save(
                    package("module-a", 1, Some(&original)),
                    Some(0),
                    false,
                    true
                )
            )
            .await
            .is_err());
            persist(
                &pool,
                directory.path(),
                save(
                    package("module-a", 1, Some(&original)),
                    Some(0),
                    false,
                    false,
                ),
            )
            .await
            .unwrap();
            assert!(lookup(&pool, "module-a", &SourceKey::Revision(1))
                .await
                .unwrap()
                .is_none());
            let original = original.clone();
            stage(directory.path(), b"%PDF-1.7\noriginal test").unwrap();
            sqlx::query("INSERT INTO modules(id,revision,title,schema_version,source_text,module_json,created_at,updated_at) VALUES('cli-module',1,'CLI',2,'source',?,'now','now')")
            .bind(package("cli-module",1,Some(&original)).to_string()).execute(&pool).await.unwrap();
            assert!(lookup(&pool, "cli-module", &SourceKey::Revision(1))
                .await
                .unwrap()
                .is_some());
            assert!(verified_pdf(directory.path(), &original).unwrap().is_some());
        });
    }

    #[test]
    fn v2_original_must_match_pdf_document_and_restore_cannot_use_cas() {
        run(async {
            let (directory, pool) = fixture().await;
            let original = original(directory.path());
            let mut package = package("module-v2", 1, Some(&original));
            package["sourceDocuments"] =
                json!([{"mediaType":"application/pdf","fileSha256":"a".repeat(64)}]);
            assert!(persist(
                &pool,
                directory.path(),
                save(package.clone(), Some(0), false, true)
            )
            .await
            .unwrap_err()
            .contains("V2"));
            package["sourceDocuments"][0]["fileSha256"] = json!(original.sha256);
            assert!(persist(
                &pool,
                directory.path(),
                save(package.clone(), Some(0), true, true)
            )
            .await
            .is_err());
            persist(&pool, directory.path(), save(package, Some(0), false, true))
                .await
                .unwrap();
        });
    }
}
