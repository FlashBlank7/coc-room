mod assets;
mod authority_storage;
mod codex_discovery;
mod codex_image;
mod module_library;
mod module_parse;
mod npc_reply;
mod seat_credentials;
mod smoke_isolation;
mod transport_observations;

use keyring::Entry;
use module_parse::{
    authorize_native_module_drop, dropped_package_limit, AuthorizedModuleSources,
    ModuleParserExecutionGate, ModuleSourceDrop,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;
use tauri_plugin_sql::{Migration, MigrationKind};
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "org.coc-room.desktop";
const KEYRING_ACCOUNT: &str = "deepseek-api-key";
const MAX_NETWORK_SMOKE_REPORT_BYTES: usize = 64 * 1024;
const MAX_NETWORK_SMOKE_RENDEZVOUS_BYTES: usize = 8 * 1024;
const MAX_STORAGE_SMOKE_EXPORT_BYTES: usize = 2 * 1024 * 1024;
const STORAGE_SMOKE_MARKDOWN_FILE: &str = "transcript.md";
const STORAGE_SMOKE_HTML_FILE: &str = "transcript.html";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStorageInfo {
    data_dir: PathBuf,
    database_file: PathBuf,
}

#[tauri::command]
fn get_desktop_storage_info(
    app: tauri::AppHandle,
    open_in_explorer: bool,
) -> Result<DesktopStorageInfo, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // tauri-plugin-sql resolves relative SQLite URLs against app_config_dir.
    let database_file = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("coc-room.db");
    if open_in_explorer {
        #[cfg(windows)]
        {
            std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
            std::process::Command::new("explorer.exe")
                .arg(&data_dir)
                .spawn()
                .map_err(|e| format!("无法打开数据目录: {e}"))?;
        }
        #[cfg(not(windows))]
        return Err("资源管理器仅在 Windows 上可用".into());
    }
    Ok(DesktopStorageInfo {
        data_dir,
        database_file,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkSmokeConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    relay_url: Option<String>,
    mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    process_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    generation: u8,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkSmokeRendezvous {
    protocol_version: u8,
    run_id: String,
    mode: String,
    room_id: String,
    host_peer_id: String,
    join_token: String,
    websocket_url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    invitation_v2: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    diagnostic_v2: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageSmokeExportResult {
    markdown_file: &'static str,
    html_file: &'static str,
    markdown_bytes: usize,
    html_bytes: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkSmokeReport {
    ok: bool,
    mode: String,
    message: String,
    details: Option<Value>,
}

fn keyring_entry() -> Result<Entry, String> {
    if smoke_isolation::enabled() {
        return Err("user API keys are unavailable in isolated QA".into());
    }
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(|error| error.to_string())
}

#[tauri::command]
fn save_deepseek_key(key: String) -> Result<(), String> {
    let key = Zeroizing::new(key);
    if key.is_empty() || key.len() > 512 {
        return Err("DeepSeek API Key 长度无效".to_string());
    }
    keyring_entry()?
        .set_password(key.as_str())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn has_deepseek_key() -> bool {
    keyring_entry()
        .and_then(|entry| entry.get_password().map_err(|error| error.to_string()))
        .map(|key| !Zeroizing::new(key).is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn delete_deepseek_key() -> Result<(), String> {
    match keyring_entry()?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn network_smoke_config() -> Result<Option<NetworkSmokeConfig>, String> {
    if smoke_isolation::enabled()
        && std::env::var("COC_ROOM_NETWORK_SMOKE_MODE").ok().as_deref() == Some("interactive")
    {
        return Ok(None);
    }
    raw_network_smoke_config()
}

fn raw_network_smoke_config() -> Result<Option<NetworkSmokeConfig>, String> {
    parse_network_smoke_config(
        std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_URL").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_MODE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_ROLE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_COORDINATION")
            .ok()
            .as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_RUN_ID")
            .ok()
            .as_deref(),
    )
}

fn parse_network_smoke_config(
    enabled: Option<&str>,
    relay_url: Option<&str>,
    mode: Option<&str>,
    process_role: Option<&str>,
    coordination_path: Option<&str>,
    run_id: Option<&str>,
) -> Result<Option<NetworkSmokeConfig>, String> {
    if enabled != Some("1") {
        return Ok(None);
    }
    let mode = mode
        .ok_or_else(|| "COC_ROOM_NETWORK_SMOKE_MODE is required".to_string())?
        .to_string();
    if !matches!(
        mode.as_str(),
        "direct"
            | "relay"
            | "storage"
            | "session-direct"
            | "session-relay"
            | "session-v2-direct"
            | "interactive"
    ) {
        return Err(
            "network smoke mode must be direct, relay, storage, session-direct, or session-relay"
                .to_string(),
        );
    }
    let relay_url = if mode == "storage" || mode == "interactive" {
        None
    } else {
        let relay_url = relay_url
            .ok_or_else(|| "COC_ROOM_NETWORK_SMOKE_URL is required".to_string())?
            .to_string();
        let parsed =
            tauri::Url::parse(&relay_url).map_err(|_| "network smoke relay URL is invalid")?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
            || parsed.query().is_some()
            || parsed.path() != "/"
            || !(parsed.scheme() == "https"
                || (parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))))
        {
            return Err("network smoke relay URL must use HTTPS or a loopback HTTP origin".into());
        }
        Some(relay_url)
    };
    let has_process_coordination =
        process_role.is_some() || coordination_path.is_some() || run_id.is_some();
    let process_role = if has_process_coordination {
        if !matches!(
            mode.as_str(),
            "direct"
                | "relay"
                | "storage"
                | "session-direct"
                | "session-relay"
                | "session-v2-direct"
                | "interactive"
        ) {
            return Err(
                "multi-process smoke is available only for direct, relay, session-direct, or "
                    .to_string()
                    + "session-relay mode",
            );
        }
        let role = process_role
            .filter(|role| {
                if mode == "storage" {
                    *role == "storage"
                } else {
                    matches!(*role, "host" | "player" | "single")
                }
            })
            .ok_or_else(|| "multi-process smoke role must be host or player".to_string())?;
        let path = coordination_path
            .map(Path::new)
            .ok_or_else(|| "multi-process smoke coordination path is required".to_string())?;
        validate_absolute_file_parent(path, "multi-process smoke coordination")?;
        let run_id = run_id
            .filter(|candidate| is_smoke_identifier(candidate))
            .ok_or_else(|| "multi-process smoke run ID is invalid".to_string())?;
        Some((role.to_string(), run_id.to_string()))
    } else {
        None
    };
    if matches!(
        mode.as_str(),
        "session-direct" | "session-relay" | "session-v2-direct"
    ) && process_role.is_none()
    {
        return Err("session smoke requires complete multi-process coordination".to_string());
    }
    Ok(Some(NetworkSmokeConfig {
        relay_url,
        mode,
        process_role: process_role
            .as_ref()
            .filter(|(role, _)| role != "single")
            .map(|(role, _)| role.clone()),
        run_id: process_role.map(|(_, run_id)| run_id),
        generation: std::env::var("COC_ROOM_NETWORK_SMOKE_GENERATION")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1),
    }))
}

fn is_smoke_identifier(value: &str) -> bool {
    (16..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn validate_absolute_file_parent(path: &Path, label: &str) -> Result<PathBuf, String> {
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(format!("{label} path must be an absolute file path"));
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("{label} path has no parent"))?
        .canonicalize()
        .map_err(|_| format!("{label} directory does not exist"))?;
    Ok(parent.join(
        path.file_name()
            .ok_or_else(|| format!("{label} path has no file name"))?,
    ))
}

fn network_smoke_process_context(expected_role: &str) -> Result<(String, String, PathBuf), String> {
    let config = parse_network_smoke_config(
        std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_URL").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_MODE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_ROLE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_COORDINATION")
            .ok()
            .as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_RUN_ID")
            .ok()
            .as_deref(),
    )?
    .ok_or_else(|| "network smoke mode is not enabled".to_string())?;
    if config.process_role.as_deref() != Some(expected_role) {
        return Err(format!(
            "network smoke rendezvous command requires the {expected_role} role"
        ));
    }
    let run_id = config
        .run_id
        .ok_or_else(|| "multi-process smoke run ID is missing".to_string())?;
    let target = validate_absolute_file_parent(
        Path::new(
            &std::env::var("COC_ROOM_NETWORK_SMOKE_COORDINATION")
                .map_err(|_| "multi-process smoke coordination path is required".to_string())?,
        ),
        "multi-process smoke coordination",
    )?;
    Ok((config.mode, run_id, target))
}

fn validate_network_smoke_rendezvous(
    rendezvous: &NetworkSmokeRendezvous,
    expected_mode: &str,
    expected_run_id: &str,
) -> Result<(), String> {
    if rendezvous.protocol_version != 1
        || rendezvous.mode != expected_mode
        || rendezvous.run_id != expected_run_id
    {
        return Err("network smoke rendezvous does not match this run".to_string());
    }
    if !is_smoke_identifier(&rendezvous.room_id)
        || !(8..=64).contains(&rendezvous.host_peer_id.len())
        || !rendezvous
            .host_peer_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("network smoke rendezvous room identity is invalid".to_string());
    }
    if !(20..=128).contains(&rendezvous.join_token.len())
        || !rendezvous
            .join_token
            .bytes()
            .all(|byte| byte.is_ascii_graphic())
    {
        return Err("network smoke rendezvous join token is invalid".to_string());
    }
    if expected_mode == "session-v2-direct" {
        let invitation = rendezvous
            .invitation_v2
            .as_ref()
            .and_then(Value::as_object)
            .ok_or("V2 smoke invitation is missing")?;
        if invitation.get("protocolVersion").and_then(Value::as_u64) != Some(2)
            || invitation.get("roomId").and_then(Value::as_str) != Some(rendezvous.room_id.as_str())
            || invitation.get("hostPeerId").and_then(Value::as_str)
                != Some(rendezvous.host_peer_id.as_str())
            || invitation.get("role").and_then(Value::as_str) != Some("player")
            || invitation
                .get("seatSecret")
                .and_then(Value::as_str)
                .map(|v| (32..=256).contains(&v.len()))
                != Some(true)
        {
            return Err("V2 smoke invitation does not match this room/host".into());
        }
    }
    let websocket_url = rendezvous.websocket_url.as_str();
    let parsed =
        tauri::Url::parse(websocket_url).map_err(|_| "network smoke WebSocket URL is invalid")?;
    if websocket_url.len() > 2_048
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || !(parsed.scheme() == "wss"
            || (parsed.scheme() == "ws"
                && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))))
    {
        return Err("network smoke rendezvous WebSocket URL must use WSS or loopback WS".into());
    }
    Ok(())
}

fn persist_network_smoke_rendezvous(
    target: &Path,
    rendezvous: &NetworkSmokeRendezvous,
    expected_mode: &str,
    expected_run_id: &str,
) -> Result<(), String> {
    validate_network_smoke_rendezvous(rendezvous, expected_mode, expected_run_id)?;
    let serialized = serde_json::to_vec(rendezvous)
        .map_err(|_| "network smoke rendezvous could not be serialized".to_string())?;
    if serialized.len() > MAX_NETWORK_SMOKE_RENDEZVOUS_BYTES {
        return Err("network smoke rendezvous exceeds the size limit".to_string());
    }
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "network smoke rendezvous path has no valid file name".to_string())?;
    let staging = target.with_file_name(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "network smoke rendezvous clock is invalid".to_string())?
            .as_nanos()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|error| format!("cannot create network smoke rendezvous staging file: {error}"))?;
    let write_result = file
        .write_all(&serialized)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("cannot persist network smoke rendezvous: {error}"));
    drop(file);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&staging);
        return Err(error);
    }
    let link_result = std::fs::hard_link(&staging, target)
        .map_err(|error| format!("cannot publish network smoke rendezvous atomically: {error}"));
    let _ = std::fs::remove_file(&staging);
    link_result
}

fn load_network_smoke_rendezvous(
    target: &Path,
    expected_mode: &str,
    expected_run_id: &str,
) -> Result<Option<NetworkSmokeRendezvous>, String> {
    let file = match File::open(target) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("cannot read network smoke rendezvous: {error}")),
    };
    let mut serialized = Vec::new();
    std::io::Read::take(file, (MAX_NETWORK_SMOKE_RENDEZVOUS_BYTES + 1) as u64)
        .read_to_end(&mut serialized)
        .map_err(|error| format!("cannot read network smoke rendezvous: {error}"))?;
    if serialized.len() > MAX_NETWORK_SMOKE_RENDEZVOUS_BYTES {
        return Err("network smoke rendezvous exceeds the size limit".to_string());
    }
    let rendezvous: NetworkSmokeRendezvous = serde_json::from_slice(&serialized)
        .map_err(|_| "network smoke rendezvous is invalid JSON".to_string())?;
    validate_network_smoke_rendezvous(&rendezvous, expected_mode, expected_run_id)?;
    Ok(Some(rendezvous))
}

#[tauri::command]
fn publish_network_smoke_rendezvous(rendezvous: NetworkSmokeRendezvous) -> Result<(), String> {
    let (mode, run_id, target) = network_smoke_process_context("host")?;
    persist_network_smoke_rendezvous(&target, &rendezvous, &mode, &run_id)
}

#[tauri::command]
fn read_network_smoke_rendezvous() -> Result<Option<NetworkSmokeRendezvous>, String> {
    let (mode, run_id, target) = network_smoke_process_context("player")?;
    load_network_smoke_rendezvous(&target, &mode, &run_id)
}

#[tauri::command]
fn network_smoke_database() -> Result<Option<String>, String> {
    // All QA databases use the ordinary preload and complete production migrations,
    // inside the startup-validated unique Tauri app_data_dir namespace.
    if std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref() == Some("1")
        && !smoke_isolation::enabled()
    {
        return Err("isolated QA context has not been validated".into());
    }
    Ok(None)
}

#[tauri::command]
fn finish_network_smoke(app: tauri::AppHandle, report: NetworkSmokeReport) -> Result<(), String> {
    if std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref() != Some("1") {
        return Err("network smoke mode is not enabled".to_string());
    }
    if !matches!(
        report.mode.as_str(),
        "direct"
            | "relay"
            | "storage"
            | "session-direct"
            | "session-relay"
            | "session-v2-direct"
            | "interactive"
    ) || report.message.len() > 4_000
    {
        return Err("network smoke report is invalid".to_string());
    }
    let target = PathBuf::from(
        std::env::var("COC_ROOM_NETWORK_SMOKE_RESULT")
            .map_err(|_| "COC_ROOM_NETWORK_SMOKE_RESULT is required".to_string())?,
    );
    if !target.is_absolute() || target.file_name().is_none() {
        return Err("network smoke result path must be an absolute file path".to_string());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "network smoke result path has no parent".to_string())?
        .canonicalize()
        .map_err(|_| "network smoke result directory does not exist".to_string())?;
    let target = parent.join(
        target
            .file_name()
            .ok_or_else(|| "network smoke result path has no file name".to_string())?,
    );
    let serialized = serde_json::to_vec(&report)
        .map_err(|_| "network smoke report could not be serialized".to_string())?;
    if serialized.len() > MAX_NETWORK_SMOKE_REPORT_BYTES {
        return Err("network smoke report exceeds the size limit".to_string());
    }
    let qa = smoke_isolation::current().ok_or("isolated QA context has not been validated")?;
    let config = raw_network_smoke_config()?.ok_or("smoke mode is missing")?;
    if report.mode != config.mode
        || target
            != qa
                .run_root
                .join(format!("{}.result-g{}.json", qa.role, qa.generation))
    {
        return Err("QA report does not match this role/run/mode".into());
    }
    let mut result = serde_json::to_value(&report).map_err(|_| "cannot encode QA result")?;
    if let Some(object) = result.as_object_mut() {
        object.insert("runId".into(), Value::String(qa.run_id.clone()));
        object.insert("role".into(), Value::String(qa.role.clone()));
        object.insert("generation".into(), serde_json::json!(qa.generation));
        object.insert("pid".into(), serde_json::json!(std::process::id()));
    }
    smoke_isolation::atomic_result(&target, &result)?;
    app.exit(if report.ok { 0 } else { 1 });
    Ok(())
}

#[tauri::command]
fn write_storage_smoke_exports(
    markdown: String,
    html: String,
) -> Result<StorageSmokeExportResult, String> {
    let configured_directory =
        std::env::var_os("COC_ROOM_NETWORK_SMOKE_EXPORT_DIR").map(PathBuf::from);
    let directory = validate_storage_smoke_export_directory(
        std::env::var("COC_ROOM_NETWORK_SMOKE").ok().as_deref(),
        std::env::var("COC_ROOM_NETWORK_SMOKE_MODE").ok().as_deref(),
        configured_directory.as_deref(),
    )?;
    persist_storage_smoke_exports(&directory, &markdown, &html)
}

fn validate_storage_smoke_export_directory(
    enabled: Option<&str>,
    mode: Option<&str>,
    directory: Option<&Path>,
) -> Result<PathBuf, String> {
    if enabled != Some("1") || mode != Some("storage") {
        return Err("storage smoke export is not enabled".to_string());
    }
    let directory =
        directory.ok_or_else(|| "COC_ROOM_NETWORK_SMOKE_EXPORT_DIR is required".to_string())?;
    if !directory.is_absolute() {
        return Err("storage smoke export directory must be absolute".to_string());
    }
    let canonical = directory
        .canonicalize()
        .map_err(|_| "storage smoke export directory does not exist".to_string())?;
    if !canonical.is_dir() {
        return Err("storage smoke export target must be a directory".to_string());
    }
    Ok(canonical)
}

fn persist_storage_smoke_exports(
    directory: &Path,
    markdown: &str,
    html: &str,
) -> Result<StorageSmokeExportResult, String> {
    let markdown_bytes =
        write_new_storage_smoke_file(directory, STORAGE_SMOKE_MARKDOWN_FILE, markdown.as_bytes())?;
    let html_bytes =
        write_new_storage_smoke_file(directory, STORAGE_SMOKE_HTML_FILE, html.as_bytes())?;
    Ok(StorageSmokeExportResult {
        markdown_file: STORAGE_SMOKE_MARKDOWN_FILE,
        html_file: STORAGE_SMOKE_HTML_FILE,
        markdown_bytes,
        html_bytes,
    })
}

fn write_new_storage_smoke_file(
    directory: &Path,
    file_name: &'static str,
    content: &[u8],
) -> Result<usize, String> {
    if content.is_empty() || content.len() > MAX_STORAGE_SMOKE_EXPORT_BYTES {
        return Err(format!(
            "storage smoke {file_name} is empty or exceeds the size limit"
        ));
    }
    let target = directory.join(file_name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|error| format!("cannot create storage smoke {file_name}: {error}"))?;
    file.write_all(content)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("cannot persist storage smoke {file_name}: {error}"))?;
    Ok(content.len())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    smoke_isolation::initialize_app_seat_service(&context.config().identifier);
    let isolation = match smoke_isolation::initialize() {
        Ok(value) => value,
        Err(error) => {
            eprintln!("native QA startup refused: {error}");
            std::process::exit(2);
        }
    };
    if let Some(qa) = isolation {
        context.config_mut().identifier = qa.identifier.clone();
        for window in &mut context.config_mut().app.windows {
            window.title = format!(
                "{} [QA {} {} g{}]",
                window.title, qa.role, qa.run_id, qa.generation
            );
        }
    }
    let migrations = vec![
        Migration {
            version: 1,
            description: "initial local-first schema",
            sql: include_str!("../migrations/0001_initial.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "preserve every module revision",
            sql: include_str!("../migrations/0002_module_revision_history.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "content addressed assets boards and room seats",
            sql: include_str!("../migrations/0003_assets_boards_and_seats.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "protocol v2 seats authority and redacted projections",
            sql: include_str!("../migrations/0004_protocol_v2.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "persist exact asset grants and resumable downloads",
            sql: include_str!("../migrations/0005_asset_transfer_persistence.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "persist unfinished module editor drafts",
            sql: include_str!("../migrations/0006_module_drafts.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "本地模组原件引用及历史资料登记",
            sql: include_str!("../migrations/0007_module_library.sql"),
            kind: MigrationKind::Up,
        },
    ];

    let builder = tauri::Builder::default();
    let builder = if smoke_isolation::enabled() {
        builder.append_invoke_initialization_script(
            ";window.__COC_ROOM_QA_TRANSPORT_OBSERVATIONS__=true;",
        )
    } else {
        builder
    };
    builder
        .manage(AuthorizedModuleSources::default())
        .manage(ModuleParserExecutionGate::default())
        .manage(codex_image::CodexImageExecutionState::default())
        .manage(npc_reply::NpcReplyExecutionState::default())
        .on_window_event(|window, event| {
            let tauri::WindowEvent::DragDrop(
                event @ tauri::DragDropEvent::Drop { paths, position },
            ) = event
            else {
                return;
            };
            if window.label() != "main" {
                return;
            }
            let package = paths.first().and_then(|path| dropped_package_limit(path));
            let result = if let (Some(limit), [path]) = (package, paths.as_slice()) {
                // Only the individual file physically dropped into the main window is readable.
                (|| {
                    let file = path
                        .canonicalize()
                        .map_err(|_| "无法访问拖入的模组包".to_string())?;
                    let meta = file
                        .metadata()
                        .map_err(|_| "无法读取模组包信息".to_string())?;
                    if dropped_package_limit(&file) != Some(limit)
                        || !meta.is_file()
                        || meta.len() == 0
                        || meta.len() > limit
                    {
                        return Err("模组包为空、是文件夹或超过文件大小上限".to_string());
                    }
                    window
                        .fs_scope()
                        .allow_file(file)
                        .map_err(|error| error.to_string())
                })()
            } else {
                authorize_native_module_drop(
                    &window.state::<AuthorizedModuleSources>(),
                    window.label(),
                    event,
                )
            };
            let error = result.err().filter(|_| paths.len() == 1);
            // Tauri emits its built-in drop event BEFORE Builder listeners run.
            // This separate event guarantees authorization precedes JS inspection.
            // Invalid drops still reach the UI for a specific validation message.
            let _ = window.emit_to(
                "main",
                "module-source-drop",
                ModuleSourceDrop {
                    paths: paths
                        .iter()
                        .map(|path| path.to_string_lossy().into_owned())
                        .collect(),
                    position: *position,
                    error,
                },
            );
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:coc-room.db", migrations)
                .build(),
        )
        .invoke_handler({
            let handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
                Box::new(tauri::generate_handler![
                    save_deepseek_key,
                    authority_storage::save_authority_event_v2,
                    module_library::stage_module_pdf,
                    module_library::module_library_write,
                    module_library::load_module_pdf,
                    module_library::module_pdf_metadata,
                    has_deepseek_key,
                    delete_deepseek_key,
                    seat_credentials::save_room_seat_secret,
                    seat_credentials::compute_room_seat_proof,
                    seat_credentials::save_room_seat_verifier,
                    seat_credentials::compute_expected_seat_proof,
                    seat_credentials::register_room_seat_verifier,
                    seat_credentials::verify_room_seat_proof,
                    codex_discovery::codex_status,
                    codex_discovery::check_codex_cli_status,
                    codex_discovery::get_codex_executable_config,
                    get_desktop_storage_info,
                    codex_discovery::set_codex_executable_override,
                    network_smoke_config,
                    smoke_isolation::publish_network_smoke_phase,
                    smoke_isolation::read_network_smoke_control,
                    transport_observations::record_transport_observation,
                    publish_network_smoke_rendezvous,
                    read_network_smoke_rendezvous,
                    network_smoke_database,
                    finish_network_smoke,
                    write_storage_smoke_exports,
                    assets::select_and_import_asset,
                    assets::import_asset_bytes,
                    assets::import_received_asset,
                    assets::persist_asset_download_chunk,
                    assets::load_asset_download,
                    assets::discard_asset_download,
                    assets::list_unreferenced_assets,
                    assets::add_asset_reference,
                    assets::delete_unreferenced_asset,
                    assets::resolve_asset_path,
                    assets::read_asset_chunk,
                    assets::verify_managed_asset,
                    codex_image::codex_image_capabilities,
                    codex_image::run_codex_image_job,
                    codex_image::cancel_codex_image_job,
                    npc_reply::run_npc_reply,
                    npc_reply::cancel_npc_reply,
                    npc_reply::run_character_draft,
                    npc_reply::cancel_character_draft,
                    npc_reply::run_npc_stats_draft,
                    npc_reply::cancel_npc_stats_draft,
                    npc_reply::run_keeper_turn,
                    npc_reply::cancel_keeper_turn,
                    npc_reply::run_keeper_guide,
                    npc_reply::cancel_keeper_guide,
                    module_parse::select_module_source,
                    module_parse::inspect_selected_module_source,
                    module_parse::run_module_parser,
                    module_parse::cancel_module_parse
                ]);
            move |invoke: tauri::ipc::Invoke| {
                if smoke_isolation::enabled()
                    && matches!(
                        invoke.message.command(),
                        "save_deepseek_key"
                            | "has_deepseek_key"
                            | "delete_deepseek_key"
                            | "run_codex_image_job"
                            | "run_npc_reply"
                            | "run_character_draft"
                            | "run_npc_stats_draft"
                            | "run_keeper_turn"
                            | "run_keeper_guide"
                    )
                {
                    invoke
                        .resolver
                        .reject("real AI and user API keys are unavailable in isolated QA");
                    return true;
                }
                handler(invoke)
            }
        })
        .setup(|app| {
            codex_image::recover_stale_image_executor_state(app.handle())
                .map_err(std::io::Error::other)?;
            assets::initialize_asset_store(app.handle()).map_err(std::io::Error::other)?;
            #[cfg(debug_assertions)]
            {
                app.get_webview_window("main")
                    .expect("main window")
                    .open_devtools();
            }
            Ok(())
        })
        .run(context)
        .expect("error while running coc-room");
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::{Connection, Row, SqliteConnection};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn network_smoke_configuration_is_explicit_and_restricts_plain_http() {
        assert!(
            parse_network_smoke_config(None, None, None, None, None, None)
                .expect("disabled smoke mode should be valid")
                .is_none()
        );
        assert!(parse_network_smoke_config(
            Some("1"),
            Some("http://relay.example.test"),
            Some("direct"),
            None,
            None,
            None,
        )
        .is_err());

        let config = parse_network_smoke_config(
            Some("1"),
            Some("http://127.0.0.1:8787"),
            Some("relay"),
            None,
            None,
            None,
        )
        .expect("loopback relay smoke should be accepted")
        .expect("enabled smoke should return a configuration");
        assert_eq!(config.relay_url.as_deref(), Some("http://127.0.0.1:8787"));
        assert_eq!(config.mode, "relay");

        let storage =
            parse_network_smoke_config(Some("1"), None, Some("storage"), None, None, None)
                .expect("storage smoke should not require a relay URL")
                .expect("storage smoke should return a configuration");
        assert!(storage.relay_url.is_none());
        assert_eq!(storage.mode, "storage");
        assert!(parse_network_smoke_config(
            Some("1"),
            Some("http://127.0.0.1:8787"),
            Some("session-relay"),
            None,
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn smoke_relay_origin_cannot_hide_a_remote_host_in_userinfo() {
        for url in [
            "http://127.0.0.1:8787@evil.test",
            "http://localhost:8787@evil.test",
            "https://example.test/#secret",
            "https://example.test/path",
        ] {
            assert!(parse_network_smoke_config(
                Some("1"),
                Some(url),
                Some("direct"),
                None,
                None,
                None
            )
            .is_err());
        }
    }

    #[test]
    fn multi_process_network_smoke_requires_complete_isolated_coordination() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after Unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "coc-room-process-smoke-config-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).expect("unique smoke directory should be created");
        let coordination = directory.join("rendezvous.json");
        let coordination_text = coordination.to_string_lossy();

        assert!(parse_network_smoke_config(
            Some("1"),
            Some("http://127.0.0.1:8787"),
            Some("direct"),
            Some("host"),
            None,
            Some("run_1234567890abcdef"),
        )
        .is_err());
        let config = parse_network_smoke_config(
            Some("1"),
            Some("http://127.0.0.1:8787"),
            Some("direct"),
            Some("host"),
            Some(&coordination_text),
            Some("run_1234567890abcdef"),
        )
        .expect("complete multi-process configuration should be accepted")
        .expect("enabled smoke should return a configuration");
        assert_eq!(config.process_role.as_deref(), Some("host"));
        assert_eq!(config.run_id.as_deref(), Some("run_1234567890abcdef"));
        let session_config = parse_network_smoke_config(
            Some("1"),
            Some("http://127.0.0.1:8787"),
            Some("session-relay"),
            Some("player"),
            Some(&coordination_text),
            Some("run_1234567890abcdef"),
        )
        .expect("RoomSession multi-process configuration should be accepted")
        .expect("enabled RoomSession smoke should return a configuration");
        assert_eq!(session_config.mode, "session-relay");
        assert_eq!(session_config.process_role.as_deref(), Some("player"));
        assert!(parse_network_smoke_config(
            Some("1"),
            None,
            Some("storage"),
            Some("player"),
            Some(&coordination_text),
            Some("run_1234567890abcdef"),
        )
        .is_err());

        std::fs::remove_dir(&directory).expect("test directory should be removed");
    }

    #[test]
    fn network_smoke_rendezvous_is_run_bound_size_limited_and_never_overwritten() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after Unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "coc-room-process-smoke-rendezvous-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).expect("unique smoke directory should be created");
        let target = directory.join("rendezvous.json");
        let run_id = "run_1234567890abcdef";
        let rendezvous = NetworkSmokeRendezvous {
            protocol_version: 1,
            run_id: run_id.to_string(),
            mode: "relay".to_string(),
            room_id: "room_1234567890abcdef".to_string(),
            host_peer_id: "smoke-host-1234567890abcdef".to_string(),
            join_token: "smoke-host-1234567890abcdef.secret_token_1234567890".to_string(),
            invitation_v2: None,
            diagnostic_v2: None,
            websocket_url: "ws://127.0.0.1:8787/v1/rooms/test/ws".to_string(),
        };

        persist_network_smoke_rendezvous(&target, &rendezvous, "relay", run_id)
            .expect("first rendezvous publish should create the file");
        assert!(persist_network_smoke_rendezvous(&target, &rendezvous, "relay", run_id).is_err());
        let loaded = load_network_smoke_rendezvous(&target, "relay", run_id)
            .expect("matching rendezvous should be readable")
            .expect("published rendezvous should exist");
        assert_eq!(loaded.run_id, run_id);
        assert_eq!(loaded.join_token, rendezvous.join_token);
        assert!(load_network_smoke_rendezvous(&target, "relay", "other_1234567890abcd").is_err());

        std::fs::remove_file(&target).expect("test rendezvous should be removed");
        std::fs::remove_dir(&directory).expect("test directory should be removed");
    }

    #[test]
    fn storage_smoke_exports_require_explicit_mode_and_never_overwrite() {
        assert!(validate_storage_smoke_export_directory(None, None, None).is_err());
        assert!(validate_storage_smoke_export_directory(
            Some("1"),
            Some("storage"),
            Some(Path::new("relative-directory")),
        )
        .is_err());

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after Unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "coc-room-storage-smoke-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).expect("unique smoke directory should be created");
        let canonical =
            validate_storage_smoke_export_directory(Some("1"), Some("storage"), Some(&directory))
                .expect("explicit absolute smoke directory should be accepted");

        let result = persist_storage_smoke_exports(&canonical, "# transcript\n", "<!doctype html>")
            .expect("first export should create both files");
        assert_eq!(result.markdown_bytes, 13);
        assert_eq!(result.html_bytes, 15);
        assert_eq!(
            std::fs::read_to_string(canonical.join(STORAGE_SMOKE_MARKDOWN_FILE))
                .expect("markdown should be readable"),
            "# transcript\n"
        );
        assert_eq!(
            std::fs::read_to_string(canonical.join(STORAGE_SMOKE_HTML_FILE))
                .expect("HTML should be readable"),
            "<!doctype html>"
        );
        assert!(persist_storage_smoke_exports(&canonical, "replacement", "replacement").is_err());
        assert!(write_new_storage_smoke_file(
            &canonical,
            "oversized.txt",
            &vec![b'x'; MAX_STORAGE_SMOKE_EXPORT_BYTES + 1],
        )
        .is_err());

        std::fs::remove_file(canonical.join(STORAGE_SMOKE_MARKDOWN_FILE))
            .expect("test markdown should be removed");
        std::fs::remove_file(canonical.join(STORAGE_SMOKE_HTML_FILE))
            .expect("test HTML should be removed");
        std::fs::remove_dir(&canonical).expect("empty test directory should be removed");
    }

    #[test]
    fn deleting_a_sqlite_room_cascades_its_events() {
        tauri::async_runtime::block_on(async {
            let mut connection = SqliteConnection::connect("sqlite::memory:")
                .await
                .expect("in-memory SQLite should open");
            sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                .execute(&mut connection)
                .await
                .expect("initial schema should apply");
            sqlx::raw_sql(include_str!(
                "../migrations/0002_module_revision_history.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("current schema should apply");
            sqlx::query(
                "INSERT INTO rooms (id, name, local_role, local_peer_id, host_peer_id, invite_token, join_token, relay_url, last_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("storage-smoke-room")
            .bind("Storage smoke")
            .bind("host")
            .bind("storage-smoke-host")
            .bind("storage-smoke-host")
            .bind("throwaway-token")
            .bind(Option::<String>::None)
            .bind("wss://storage-smoke.invalid")
            .bind(1_i64)
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("smoke room should insert");
            sqlx::query(
                "INSERT INTO room_events (room_id, event_id, seq, event_type, sender_id, created_at, event_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("storage-smoke-room")
            .bind("throwaway-event")
            .bind(1_i64)
            .bind("chat.message")
            .bind("storage-smoke-host")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("{}")
            .execute(&mut connection)
            .await
            .expect("smoke event should insert");

            sqlx::query("DELETE FROM rooms WHERE id=?")
                .bind("storage-smoke-room")
                .execute(&mut connection)
                .await
                .expect("room deletion should succeed");

            let room_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM rooms WHERE id=?")
                .bind("storage-smoke-room")
                .fetch_one(&mut connection)
                .await
                .expect("room count should be readable");
            let event_count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM room_events WHERE room_id=?")
                    .bind("storage-smoke-room")
                    .fetch_one(&mut connection)
                    .await
                    .expect("event count should be readable");
            assert_eq!(room_count, 0);
            assert_eq!(event_count, 0);
        });
    }

    #[test]
    fn module_revision_migration_preserves_legacy_data_and_accepts_history() {
        tauri::async_runtime::block_on(async {
            let mut connection = SqliteConnection::connect("sqlite::memory:")
                .await
                .expect("in-memory SQLite should open");
            sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                .execute(&mut connection)
                .await
                .expect("legacy schema should apply");

            let legacy_json = serde_json::json!({
                "schemaVersion": 1,
                "moduleId": "legacy-module",
                "revision": 4,
                "metadata": {
                    "title": "Legacy",
                    "authors": [],
                    "language": "zh-CN",
                    "summary": "",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-04T00:00:00.000Z"
                },
                "overview": "",
                "sourceDocuments": [],
                "chapters": [],
                "scenes": [],
                "locations": [],
                "npcs": [],
                "clues": [],
                "handouts": [],
                "suggestedChecks": [],
                "keeperNotes": [],
                "relations": [],
                "extensions": {}
            })
            .to_string();
            sqlx::query(
                "INSERT INTO modules (id, title, schema_version, source_text, module_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("legacy-module")
            .bind("Legacy")
            .bind(1_i64)
            .bind("legacy source")
            .bind(&legacy_json)
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-04T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("legacy module should insert");
            sqlx::query(
                "INSERT INTO modules (id, title, schema_version, source_text, module_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("corrupt-module")
            .bind("Corrupt but preserved")
            .bind(1_i64)
            .bind("recover me")
            .bind("not valid JSON")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-02T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("legacy SQLite could contain externally modified data");

            sqlx::raw_sql(include_str!(
                "../migrations/0002_module_revision_history.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("revision migration should apply");

            let row =
                sqlx::query("SELECT revision, source_text, module_json FROM modules WHERE id=?")
                    .bind("legacy-module")
                    .fetch_one(&mut connection)
                    .await
                    .expect("legacy module should survive migration");
            assert_eq!(row.get::<i64, _>("revision"), 4);
            assert_eq!(row.get::<String, _>("source_text"), "legacy source");
            assert_eq!(row.get::<String, _>("module_json"), legacy_json);

            let corrupt_row =
                sqlx::query("SELECT revision, source_text, module_json FROM modules WHERE id=?")
                    .bind("corrupt-module")
                    .fetch_one(&mut connection)
                    .await
                    .expect("migration should preserve malformed legacy rows instead of aborting");
            assert_eq!(corrupt_row.get::<i64, _>("revision"), 1);
            assert_eq!(corrupt_row.get::<String, _>("source_text"), "recover me");
            assert_eq!(
                corrupt_row.get::<String, _>("module_json"),
                "not valid JSON"
            );

            sqlx::query(
                "INSERT INTO modules (id, revision, title, schema_version, source_text, module_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("legacy-module")
            .bind(5_i64)
            .bind("Legacy v5")
            .bind(1_i64)
            .bind("new source")
            .bind("{}")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-05T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("same module id should accept a newer revision");

            let revision_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM modules WHERE id=?")
                .bind("legacy-module")
                .fetch_one(&mut connection)
                .await
                .expect("history should be queryable");
            assert_eq!(revision_count, 2);

            let duplicate = sqlx::query(
                "INSERT INTO modules (id, revision, title, schema_version, source_text, module_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("legacy-module")
            .bind(5_i64)
            .bind("Duplicate")
            .bind(1_i64)
            .bind("")
            .bind("{}")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-05T00:00:00.000Z")
            .execute(&mut connection)
            .await;
            assert!(
                duplicate.is_err(),
                "composite key must reject an exact duplicate revision"
            );
        });
    }

    #[test]
    fn module_draft_migration_is_additive_and_drafts_remain_separate_from_modules() {
        tauri::async_runtime::block_on(async {
            let mut connection = SqliteConnection::connect("sqlite::memory:")
                .await
                .expect("in-memory SQLite should open");
            sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                .execute(&mut connection)
                .await
                .expect("initial schema should apply");
            sqlx::raw_sql(include_str!(
                "../migrations/0002_module_revision_history.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("module history schema should apply");

            let package_json = serde_json::json!({
                "schemaVersion": 1,
                "moduleId": "saved-module",
                "revision": 1,
                "metadata": {
                    "title": "Saved module",
                    "authors": [],
                    "language": "zh-CN",
                    "summary": "",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                },
                "overview": "",
                "sourceDocuments": [],
                "chapters": [],
                "scenes": [],
                "locations": [],
                "npcs": [],
                "clues": [],
                "handouts": [],
                "suggestedChecks": [],
                "keeperNotes": [],
                "relations": [],
                "extensions": {}
            })
            .to_string();
            sqlx::query(
                "INSERT INTO modules (id, revision, title, schema_version, source_text, module_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind("saved-module")
            .bind(1_i64)
            .bind("Saved module")
            .bind(1_i64)
            .bind("published source")
            .bind(&package_json)
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("pre-migration module should insert");

            sqlx::raw_sql(include_str!("../migrations/0006_module_drafts.sql"))
                .execute(&mut connection)
                .await
                .expect("module draft migration should apply to an existing database");

            let module_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM modules")
                .fetch_one(&mut connection)
                .await
                .expect("published modules should remain queryable");
            assert_eq!(module_count, 1);

            sqlx::query(
                "INSERT INTO module_drafts (draft_id, module_json, source_text, source_name, warnings_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind("active-editor")
            .bind(&package_json)
            .bind("unfinished source")
            .bind("scenario.md")
            .bind("[\"review location reference\"]")
            .bind("2026-01-02T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("draft should insert without becoming a published module");

            let draft_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM module_drafts")
                .fetch_one(&mut connection)
                .await
                .expect("draft count should be readable");
            assert_eq!(draft_count, 1);
            let module_count_after_draft: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM modules")
                .fetch_one(&mut connection)
                .await
                .expect("published module count should remain readable");
            assert_eq!(module_count_after_draft, 1);

            sqlx::query("DELETE FROM module_drafts WHERE draft_id=?")
                .bind("active-editor")
                .execute(&mut connection)
                .await
                .expect("draft should delete independently");
            let retained_module_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM modules")
                .fetch_one(&mut connection)
                .await
                .expect("published module should survive draft deletion");
            assert_eq!(retained_module_count, 1);
        });
    }

    #[test]
    fn asset_board_and_seat_migration_is_additive_and_keeps_verifiers_out_of_sqlite() {
        tauri::async_runtime::block_on(async {
            let mut connection = SqliteConnection::connect("sqlite::memory:")
                .await
                .expect("in-memory SQLite should open");
            sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                .execute(&mut connection)
                .await
                .expect("initial schema should apply");
            sqlx::raw_sql(include_str!(
                "../migrations/0002_module_revision_history.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("module history migration should apply");
            sqlx::raw_sql(include_str!(
                "../migrations/0003_assets_boards_and_seats.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("asset migration should apply to an existing database");
            sqlx::raw_sql(include_str!("../migrations/0004_protocol_v2.sql"))
                .execute(&mut connection)
                .await
                .expect("protocol v2 migration should apply after the asset migration");
            sqlx::raw_sql(include_str!(
                "../migrations/0005_asset_transfer_persistence.sql"
            ))
            .execute(&mut connection)
            .await
            .expect("asset transfer persistence migration should apply after protocol v2");

            sqlx::query(
                "INSERT INTO rooms (id, name, local_role, local_peer_id, host_peer_id, invite_token, relay_url, created_at, updated_at) VALUES (?, ?, 'host', ?, ?, ?, ?, ?, ?)",
            )
            .bind("room_abcdefghijklmnop")
            .bind("Asset test")
            .bind("host_abcdefghijklmnop")
            .bind("host_abcdefghijklmnop")
            .bind("test-invite-token-value")
            .bind("wss://asset-test.invalid")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("room should insert after migration");

            let asset_id = format!("sha256:{}", "a".repeat(64));
            sqlx::query(
                "INSERT INTO assets (asset_id, media_kind, media_type, byte_length, pixel_width, pixel_height, storage_key, created_at, last_verified_at) VALUES (?, 'image', 'image/webp', 4, 1, 1, ?, ?, ?)",
            )
            .bind(&asset_id)
            .bind(format!("aa/{}.webp", "a".repeat(64)))
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("valid asset metadata should insert");
            sqlx::query(
                "INSERT INTO asset_refs (asset_id, owner_type, owner_id, owner_revision, slot, created_at) VALUES (?, 'module', 'module-a', 1, 'location.background', ?)",
            )
            .bind(&asset_id)
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("asset reference should insert");
            assert!(
                sqlx::query("DELETE FROM assets WHERE asset_id=?")
                    .bind(&asset_id)
                    .execute(&mut connection)
                    .await
                    .is_err(),
                "a referenced asset must not be deletable"
            );

            sqlx::query(
                "INSERT INTO room_seat_verifiers (room_id, seat_id, kdf_version, proof_version, created_at, updated_at) VALUES (?, 'investigator-1', 1, 1, ?, ?)",
            )
            .bind("room_abcdefghijklmnop")
            .bind("2026-01-01T00:00:00.000Z")
            .bind("2026-01-01T00:00:00.000Z")
            .execute(&mut connection)
            .await
            .expect("seat verifier metadata should insert without credential material");
            let columns = sqlx::query("PRAGMA table_info(room_seat_verifiers)")
                .fetch_all(&mut connection)
                .await
                .expect("seat table columns should be inspectable");
            let column_names = columns
                .iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<Vec<_>>();
            assert!(!column_names.iter().any(|name| {
                name == "verifier" || name == "secret" || name == "derived_verifier"
            }));
        });
    }
}
