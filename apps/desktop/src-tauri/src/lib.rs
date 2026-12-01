mod assets;
mod authority_storage;
mod codex_image;
mod npc_reply;
mod seat_credentials;
mod smoke_isolation;
mod transport_observations;

use keyring::Entry;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tauri_plugin_sql::{Migration, MigrationKind};
use tokio::{
    io::AsyncReadExt,
    process::Command as TokioCommand,
    time::{timeout, timeout_at, Instant},
};
use zeroize::Zeroizing;

#[cfg(target_os = "windows")]
use std::os::windows::{
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::CommandExt,
};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
    },
};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const KEYRING_SERVICE: &str = "org.coc-room.desktop";
const KEYRING_ACCOUNT: &str = "deepseek-api-key";
const MAX_SOURCE_FILE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_PDF_SOURCE_FILE_BYTES: u64 = 200 * 1024 * 1024;
const MODULE_PARSER_TIMEOUT: Duration = Duration::from_secs(12 * 60 * 60);
const MODULE_PARSER_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(200);
const MAX_SIDECAR_STDOUT_BYTES: usize = 256 * 1024 * 1024;
const MAX_SIDECAR_STDERR_BYTES: usize = 1024 * 1024;
const MAX_CODEX_PROBE_BYTES: u64 = 4 * 1024;
const CODEX_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const SIDECAR_STDIN_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_NETWORK_SMOKE_REPORT_BYTES: usize = 64 * 1024;
const MAX_NETWORK_SMOKE_RENDEZVOUS_BYTES: usize = 8 * 1024;
const MAX_STORAGE_SMOKE_EXPORT_BYTES: usize = 2 * 1024 * 1024;
const STORAGE_SMOKE_MARKDOWN_FILE: &str = "transcript.md";
const STORAGE_SMOKE_HTML_FILE: &str = "transcript.html";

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

#[derive(Default)]
struct AuthorizedModuleSources(Mutex<HashSet<PathBuf>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SelectedModuleSource {
    path: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[derive(Clone, Serialize)]
struct ModuleSourceDrop {
    paths: Vec<String>,
    position: tauri::PhysicalPosition<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Default)]
struct ModuleParserExecutionGate {
    running: AtomicBool,
    cancel_requested: AtomicBool,
}

impl ModuleParserExecutionGate {
    fn try_acquire(&self) -> Result<ModuleParserPermit<'_>, String> {
        self.running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "已有模组解析任务正在运行".to_string())?;
        // A cancel request always belongs to exactly one run; a stale flag
        // from a request that raced a finished run must not kill this one.
        self.cancel_requested.store(false, Ordering::Release);
        Ok(ModuleParserPermit {
            running: &self.running,
        })
    }

    /// Requests the active parse to stop. Returns whether a parse was running.
    fn request_cancel(&self) -> bool {
        if !self.running.load(Ordering::Acquire) {
            return false;
        }
        self.cancel_requested.store(true, Ordering::Release);
        true
    }

    fn cancel_pending(&self) -> bool {
        self.cancel_requested.load(Ordering::Acquire)
    }
}

struct ModuleParserPermit<'a> {
    running: &'a AtomicBool,
}

impl Drop for ModuleParserPermit<'_> {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
    }
}

// Stays armed across awaits so early returns and cancelled command futures terminate the child.
#[cfg(target_os = "windows")]
struct ParserJobObject {
    handle: Option<OwnedHandle>,
}

#[cfg(target_os = "windows")]
impl ParserJobObject {
    fn assign(process_id: u32) -> Result<Self, String> {
        // SAFETY: every handle is checked for null, the information buffer has the exact
        // Windows ABI type/size, and temporary process handles are closed on every path.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("无法创建模组解析进程作业".to_string());
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return Err("无法配置模组解析进程作业".to_string());
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, process_id);
            if process.is_null() {
                CloseHandle(job);
                return Err("无法打开模组解析器进程".to_string());
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return Err("无法隔离模组解析器进程树".to_string());
            }
            Ok(Self {
                handle: Some(OwnedHandle::from_raw_handle(job)),
            })
        }
    }

    fn terminate(&mut self) -> Result<(), String> {
        let Some(handle) = self.handle.as_ref() else {
            return Ok(());
        };
        // SAFETY: handle is an owned, live Job Object handle created in assign().
        if unsafe { TerminateJobObject(handle.as_raw_handle(), 1) } != 0 {
            return Ok(());
        }
        // Closing a configured KILL_ON_JOB_CLOSE handle is the fail-safe if an
        // explicit termination request itself fails.
        drop(self.handle.take());
        Err("无法终止模组解析进程作业".to_string())
    }
}

struct SidecarChildGuard {
    child: Option<CommandChild>,
    #[cfg(target_os = "windows")]
    job: ParserJobObject,
}

impl SidecarChildGuard {
    fn new(child: CommandChild) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        {
            let job = match ParserJobObject::assign(child.pid()) {
                Ok(job) => job,
                Err(error) => {
                    let _ = child.kill();
                    return Err(error);
                }
            };
            Ok(Self {
                child: Some(child),
                job,
            })
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(Self { child: Some(child) })
        }
    }

    #[cfg(target_os = "windows")]
    async fn write_with_deadline(
        &mut self,
        payload: Zeroizing<Vec<u8>>,
        deadline: Instant,
    ) -> Result<(), String> {
        let child = self
            .child
            .take()
            .ok_or_else(|| "模组解析器进程不可用".to_string())?;
        let mut writer = tokio::task::spawn_blocking(move || {
            let mut child = child;
            let result = child
                .write(payload.as_slice())
                .map_err(|_| "无法向模组解析器写入请求".to_string());
            (child, result)
        });
        match timeout_at(deadline, &mut writer).await {
            Ok(Ok((child, result))) => {
                self.child = Some(child);
                result
            }
            Ok(Err(_)) => {
                let _ = self.job.terminate();
                Err("模组解析器写入任务异常".to_string())
            }
            Err(_) => {
                let termination = self.job.terminate();
                // Terminating (or fail-safe closing) the Job closes every pipe reader,
                // so the blocking WriteFile completes and can be joined instead of
                // leaking a detached blocking task.
                if let Ok((child, _)) = writer.await {
                    self.child = Some(child);
                }
                match termination {
                    Ok(()) => Err("向模组解析器写入请求超时，已终止解析器".to_string()),
                    Err(error) => Err(error),
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn write(&mut self, payload: &[u8]) -> Result<(), String> {
        let child = self
            .child
            .as_mut()
            .ok_or_else(|| "模组解析器进程不可用".to_string())?;
        child
            .write(payload)
            .map_err(|_| "无法向模组解析器写入请求".to_string())
    }

    fn disarm(&mut self) {
        drop(self.child.take());
    }

    fn kill(&mut self) {
        if let Some(child) = self.child.take() {
            let _ = child.kill();
        }
    }
}

impl Drop for SidecarChildGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModuleParseRequest {
    id: String,
    action: String,
    #[serde(default, rename = "schemaVersion")]
    pub schema_version: Option<u8>,
    source_text: Option<String>,
    source_path: Option<String>,
    source_name: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    page_numbers: Option<Vec<u16>>,
    pdf_visual_page_numbers: Option<Vec<u16>>,
    mock: Option<bool>,
}

#[derive(Serialize)]
struct SidecarParseRequest<'a> {
    id: &'a str,
    action: &'a str,
    #[serde(rename = "schemaVersion", skip_serializing_if = "Option::is_none")]
    schema_version: Option<u8>,
    source_text: Option<&'a str>,
    source_path: Option<&'a str>,
    source_name: Option<&'a str>,
    provider: Option<&'a str>,
    model: Option<&'a str>,
    page_numbers: Option<&'a [u16]>,
    pdf_visual_page_numbers: Option<&'a [u16]>,
    mock: bool,
    api_key: Option<&'a str>,
    codex_executable: Option<&'a str>,
    cache_dir: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CodexStatus {
    installed: bool,
    compatible: bool,
    authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

fn find_codex_executable() -> Option<PathBuf> {
    if let Some(path_value) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path_value) {
            #[cfg(target_os = "windows")]
            let candidate = directory.join("codex.exe");
            #[cfg(not(target_os = "windows"))]
            let candidate = directory.join("codex");
            if candidate.is_file() {
                if let Ok(canonical) = candidate.canonicalize() {
                    return Some(canonical);
                }
            }
        }
    }
    let mut candidates = Vec::new();
    #[cfg(target_os = "windows")]
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        for extension_root in [".vscode/extensions", ".vscode-insiders/extensions"] {
            let root = PathBuf::from(&profile).join(extension_root);
            let Ok(entries) = std::fs::read_dir(root) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if !name.starts_with("openai.chatgpt-") || !name.ends_with("-win32-x64") {
                    continue;
                }
                let candidate = entry.path().join("bin/windows-x86_64/codex.exe");
                if candidate.is_file() {
                    if let Ok(canonical) = candidate.canonicalize() {
                        candidates.push(canonical);
                    }
                }
            }
        }
    }
    candidates.into_iter().max_by_key(|path| {
        path.metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
    })
}

fn apply_minimal_codex_environment(command: &mut TokioCommand) {
    command.env_clear();
    for key in [
        "APPDATA",
        "CODEX_HOME",
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "LANG",
        "LC_ALL",
        "LOCALAPPDATA",
        "NO_PROXY",
        "PATH",
        "PATHEXT",
        "SSL_CERT_DIR",
        "SSL_CERT_FILE",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command.env("NO_COLOR", "1");
}

async fn run_codex_probe(program: &Path, arguments: &[&str]) -> Option<(bool, Vec<u8>)> {
    let mut command = TokioCommand::new(program);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    apply_minimal_codex_environment(&mut command);
    #[cfg(target_os = "windows")]
    command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let outcome = timeout(CODEX_PROBE_TIMEOUT, async {
        let mut output = Vec::new();
        stdout
            .take(MAX_CODEX_PROBE_BYTES + 1)
            .read_to_end(&mut output)
            .await?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status.success(), output))
    })
    .await;
    match outcome {
        Ok(Ok((success, output))) if output.len() as u64 <= MAX_CODEX_PROBE_BYTES => {
            Some((success, output))
        }
        _ => {
            let _ = child.kill().await;
            None
        }
    }
}

async fn inspect_codex_executable(executable: &Path) -> CodexStatus {
    let version_probe = run_codex_probe(executable, &["--version"]).await;
    let version = version_probe
        .as_ref()
        .filter(|(success, _)| *success)
        .and_then(|(_, output)| String::from_utf8(output.clone()).ok())
        .map(|value| value.trim().chars().take(160).collect::<String>())
        .filter(|value| !value.is_empty());
    let compatible = version
        .as_deref()
        .is_some_and(|value| value.starts_with("codex-cli "));
    let authenticated = if compatible {
        run_codex_probe(executable, &["login", "status"])
            .await
            .is_some_and(|(success, _)| success)
    } else {
        false
    };
    CodexStatus {
        installed: true,
        compatible,
        authenticated,
        version,
    }
}

#[tauri::command]
async fn codex_status() -> CodexStatus {
    let Some(executable) = find_codex_executable() else {
        return CodexStatus {
            installed: false,
            compatible: false,
            authenticated: false,
            version: None,
        };
    };
    inspect_codex_executable(&executable).await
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

#[tauri::command]
async fn select_module_source(
    app: tauri::AppHandle,
    authorized: State<'_, AuthorizedModuleSources>,
) -> Result<Option<String>, String> {
    let selected = app
        .dialog()
        .file()
        .add_filter("模组原文", &["txt", "md", "markdown", "docx", "pdf", "zip"])
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|_| "文件对话框没有返回本机路径".to_string())?;
    let canonical = inspect_module_source(&path)?;
    authorized
        .0
        .lock()
        .map_err(|_| "模组文件授权状态不可用".to_string())?
        .insert(canonical.clone());
    Ok(Some(path_to_string(&canonical)?))
}

#[tauri::command]
async fn inspect_selected_module_source(
    window: tauri::WebviewWindow,
    authorized: State<'_, AuthorizedModuleSources>,
    path: String,
) -> Result<SelectedModuleSource, String> {
    if window.label() != "main" {
        return Err("请在主窗口选择模组原文".to_string());
    }
    read_selected_module_source(&authorized, Path::new(&path))
}

fn authorized_module_source(
    authorized: &AuthorizedModuleSources,
    path: &Path,
) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "所选模组文件不存在或不可访问".to_string())?;
    if !authorized
        .0
        .lock()
        .map_err(|_| "模组文件授权状态不可用".to_string())?
        .contains(&canonical)
    {
        return Err("请通过模组编辑器选择文件，或将单个模组原文拖入窗口".to_string());
    }
    inspect_module_source(&canonical)
}

fn read_selected_module_source(
    authorized: &AuthorizedModuleSources,
    path: &Path,
) -> Result<SelectedModuleSource, String> {
    let canonical = authorized_module_source(authorized, path)?;
    let file = File::open(&canonical).map_err(|_| "无法读取所选模组文件".to_string())?;
    let mut size = file
        .metadata()
        .map_err(|_| "无法读取所选模组文件信息".to_string())?
        .len();
    let extension = canonical
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    validate_module_source_size(size, &extension)?;
    let text = if matches!(extension.as_str(), "txt" | "md" | "markdown") {
        let mut bytes = Vec::new();
        // Bound the read as well as metadata: a selected file may grow meanwhile.
        file.take(MAX_SOURCE_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法读取所选模组文本".to_string())?;
        size = bytes.len() as u64;
        validate_module_source_size(size, &extension)?;
        // Match the existing browser TextDecoder/readTextFile UTF-8 preview.
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        Some(String::from_utf8_lossy(bytes).into_owned())
    } else {
        None
    };
    Ok(SelectedModuleSource {
        path: path_to_string(&canonical)?,
        size,
        text,
    })
}

fn authorize_native_module_drop(
    authorized: &AuthorizedModuleSources,
    window_label: &str,
    event: &tauri::DragDropEvent,
) -> Result<(), String> {
    let tauri::DragDropEvent::Drop { paths, .. } = event else {
        return Ok(());
    };
    if window_label != "main" || paths.len() != 1 {
        return Err("请在主窗口一次拖入一个模组原文文件".to_string());
    }
    let canonical = inspect_module_source(&paths[0])?;
    path_to_string(&canonical)?;
    authorized
        .0
        .lock()
        .map_err(|_| "模组文件授权状态不可用".to_string())?
        .insert(canonical);
    Ok(())
}

fn dropped_package_limit(path: &Path) -> Option<u64> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "cocmod" => Some(512 * 1024 * 1024),
        "json" => Some(16 * 1024 * 1024),
        _ => None,
    }
}

#[tauri::command]
async fn run_module_parser(
    app: tauri::AppHandle,
    authorized: State<'_, AuthorizedModuleSources>,
    execution_gate: State<'_, ModuleParserExecutionGate>,
    request: ModuleParseRequest,
) -> Result<Vec<Value>, String> {
    validate_parse_request(&request)?;
    if smoke_isolation::enabled() && request.action != "parse" && !request.mock.unwrap_or(false) {
        return Err("real AI is unavailable in isolated QA".into());
    }
    let _permit = execution_gate.try_acquire()?;
    let deadline = Instant::now() + MODULE_PARSER_TIMEOUT;
    let mock = request.mock.unwrap_or(false);

    let source_path = if let Some(raw_path) = request.source_path.as_deref() {
        Some(authorized_module_source(&authorized, Path::new(raw_path))?)
    } else {
        None
    };
    let source_path_text = source_path.as_deref().map(path_to_string).transpose()?;
    let source_name = source_path
        .as_deref()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .or(request.source_name.as_deref())
        .unwrap_or("module")
        .to_string();

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("无法定位应用缓存目录: {error}"))?
        .join("module-parser");
    std::fs::create_dir_all(&cache_dir)
        .map_err(|error| format!("无法创建模组解析缓存目录: {error}"))?;
    let cache_dir_text = path_to_string(&cache_dir)?;

    let provider = request.provider.as_deref();
    let model = request.model.as_deref();
    let codex_executable = if !mock && provider == Some("codex") {
        let executable = find_codex_executable()
            .ok_or_else(|| "未找到 Codex CLI；请先安装 Codex 或 OpenAI VS Code 扩展".to_string())?;
        let status = inspect_codex_executable(&executable).await;
        if !status.compatible {
            return Err("Codex CLI 版本不兼容；请更新 Codex 后重试".to_string());
        }
        if !status.authenticated {
            return Err("Codex CLI 尚未登录；请先在终端运行 codex login".to_string());
        }
        Some(executable)
    } else {
        None
    };
    let codex_executable_text = codex_executable
        .as_deref()
        .map(path_to_string)
        .transpose()?;
    let api_key = if mock || provider != Some("deepseek") {
        None
    } else {
        Some(Zeroizing::new(
            keyring_entry()?
                .get_password()
                .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
        ))
    };
    let serialized = {
        let sidecar_request = SidecarParseRequest {
            id: &request.id,
            action: &request.action,
            schema_version: request.schema_version,
            source_text: request.source_text.as_deref(),
            source_path: source_path_text.as_deref(),
            source_name: Some(&source_name),
            provider,
            model,
            page_numbers: request.page_numbers.as_deref(),
            pdf_visual_page_numbers: request.pdf_visual_page_numbers.as_deref(),
            mock,
            api_key: api_key.as_deref().map(String::as_str),
            codex_executable: codex_executable_text.as_deref(),
            cache_dir: &cache_dir_text,
        };
        Zeroizing::new(
            serde_json::to_string(&sidecar_request)
                .map_err(|error| format!("无法序列化解析请求: {error}"))?,
        )
    };

    let sidecar = app
        .shell()
        .sidecar("module-parser")
        .map_err(|error| format!("无法加载模组解析器: {error}"))?
        // Line mode buffers until a delimiter; raw mode lets our byte caps apply incrementally.
        .set_raw_out(true);
    let (mut receiver, child) = sidecar
        .spawn()
        .map_err(|error| format!("无法启动模组解析器: {error}"))?;
    let mut child = SidecarChildGuard::new(child)?;
    let mut stdin_payload = Zeroizing::new(Vec::with_capacity(serialized.len() + 1));
    stdin_payload.extend_from_slice(serialized.as_bytes());
    stdin_payload.push(b'\n');
    #[cfg(target_os = "windows")]
    child
        .write_with_deadline(
            stdin_payload,
            deadline.min(Instant::now() + SIDECAR_STDIN_TIMEOUT),
        )
        .await?;
    #[cfg(not(target_os = "windows"))]
    {
        child.write(stdin_payload.as_slice())?;
        drop(stdin_payload);
    }
    drop(serialized);
    drop(api_key);

    let mut stdout = Vec::new();
    let mut stdout_cursor = 0;
    let mut messages = Vec::new();
    let mut stderr_bytes = 0;
    loop {
        // Check the cancel flag between short recv windows so an explicit stop
        // from the module editor terminates the sidecar promptly. Returning
        // drops `child` (SidecarChildGuard), which kills the sidecar and, on
        // Windows, closes the KILL_ON_JOB_CLOSE job for its whole process tree.
        let event = loop {
            if execution_gate.cancel_pending() {
                return Err("模组解析已按请求停止，本次结果已丢弃".to_string());
            }
            let poll_deadline = deadline.min(Instant::now() + MODULE_PARSER_CANCEL_POLL_INTERVAL);
            match timeout_at(poll_deadline, receiver.recv()).await {
                Ok(Some(event)) => break event,
                Ok(None) => return Err("模组解析器通信异常".to_string()),
                Err(_) if Instant::now() >= deadline => {
                    return Err("模组解析超时，已终止解析器".to_string())
                }
                Err(_) => {}
            }
        };
        match event {
            CommandEvent::Stdout(bytes) => {
                if !append_bytes_bounded(&mut stdout, &bytes, MAX_SIDECAR_STDOUT_BYTES) {
                    return Err("模组解析器输出超过安全上限，已终止解析器".to_string());
                }
                for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, false)? {
                    validate_sidecar_request_id(&message, &request.id)?;
                    if message.get("type").and_then(Value::as_str) == Some("progress") {
                        app.emit("module-parser-progress", message.clone())
                            .map_err(|_| "无法向模组编辑器发送解析进度".to_string())?;
                    }
                    messages.push(message);
                }
            }
            CommandEvent::Stderr(bytes) => {
                if !add_size_bounded(&mut stderr_bytes, bytes.len(), MAX_SIDECAR_STDERR_BYTES) {
                    return Err("模组解析器错误输出超过安全上限，已终止解析器".to_string());
                }
            }
            CommandEvent::Error(_) => {
                return Err("模组解析器通信异常".to_string());
            }
            CommandEvent::Terminated(status) => {
                child.disarm();
                if status.code != Some(0) {
                    return Err(sidecar_exit_summary(stderr_bytes).to_string());
                }
                break;
            }
            _ => return Err("模组解析器返回未知事件".to_string()),
        }
    }

    for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, true)? {
        validate_sidecar_request_id(&message, &request.id)?;
        if message.get("type").and_then(Value::as_str) == Some("progress") {
            app.emit("module-parser-progress", message.clone())
                .map_err(|_| "无法向模组编辑器发送解析进度".to_string())?;
        }
        messages.push(message);
    }
    if messages.is_empty() {
        Err("模组解析器没有返回结果".to_string())
    } else {
        Ok(messages)
    }
}

/// Stops the parse currently running in `run_module_parser`, terminating its
/// sidecar so it stops consuming provider tokens. Returns whether a parse was
/// running when the request arrived.
#[tauri::command]
fn cancel_module_parse(execution_gate: State<'_, ModuleParserExecutionGate>) -> bool {
    execution_gate.request_cancel()
}

fn parse_jsonl_messages(
    bytes: &[u8],
    cursor: &mut usize,
    include_unterminated: bool,
) -> Result<Vec<Value>, String> {
    let mut messages = Vec::new();
    while *cursor < bytes.len() {
        let remaining = &bytes[*cursor..];
        let newline = remaining.iter().position(|byte| *byte == b'\n');
        let Some(line_len) = newline.or_else(|| include_unterminated.then_some(remaining.len()))
        else {
            break;
        };
        let line_end = *cursor + line_len;
        let next_cursor = if newline.is_some() {
            line_end + 1
        } else {
            line_end
        };
        let line = std::str::from_utf8(&bytes[*cursor..line_end])
            .map_err(|_| "模组解析器返回了非 UTF-8 输出".to_string())?
            .trim_end_matches('\r')
            .trim();
        *cursor = next_cursor;
        if line.is_empty() {
            continue;
        }
        messages.push(
            serde_json::from_str::<Value>(line)
                .map_err(|error| format!("解析器返回了非法 JSONL: {error}"))?,
        );
    }
    Ok(messages)
}

fn validate_sidecar_request_id(message: &Value, request_id: &str) -> Result<(), String> {
    if message.get("request_id").and_then(Value::as_str) != Some(request_id) {
        return Err("模组解析器返回了不匹配的任务 ID".to_string());
    }
    Ok(())
}

fn append_bytes_bounded(buffer: &mut Vec<u8>, bytes: &[u8], limit: usize) -> bool {
    let Some(new_len) = buffer.len().checked_add(bytes.len()) else {
        return false;
    };
    if new_len > limit {
        return false;
    }
    buffer.extend_from_slice(bytes);
    true
}

fn add_size_bounded(total: &mut usize, added: usize, limit: usize) -> bool {
    let Some(new_total) = total.checked_add(added) else {
        return false;
    };
    if new_total > limit {
        return false;
    }
    *total = new_total;
    true
}

fn sidecar_exit_summary(stderr_bytes: usize) -> &'static str {
    if stderr_bytes == 0 {
        "模组解析器异常退出"
    } else {
        "模组解析器异常退出（stderr 已脱敏）"
    }
}

fn validate_parse_request(request: &ModuleParseRequest) -> Result<(), String> {
    if !matches!(
        request.action.as_str(),
        "parse_module" | "render_pdf_pages" | "inspect_pdf_pages"
    ) {
        return Err("不支持的模组解析操作".to_string());
    }
    if request.id.is_empty() || request.id.len() > 200 {
        return Err("解析任务 ID 长度无效".to_string());
    }
    if request.action != "parse_module" {
        if request.source_text.is_some()
            || request.source_path.is_none()
            || request.pdf_visual_page_numbers.is_some()
            || request.schema_version.is_some()
        {
            return Err("PDF 页面检查必须提供已授权 PDF 路径".to_string());
        }
        let pages = request
            .page_numbers
            .as_deref()
            .ok_or_else(|| "PDF 页面检查缺少页码".to_string())?;
        let unique = pages.iter().copied().collect::<HashSet<_>>();
        if pages.is_empty()
            || pages.len() > 4
            || unique.len() != pages.len()
            || pages.iter().any(|page| !(1..=300).contains(page))
        {
            return Err("PDF 页面检查页码必须是 1 到 300 内的 1–4 个不重复页码".to_string());
        }
        return Ok(());
    }
    if request.page_numbers.is_some()
        || request.source_text.is_some() == request.source_path.is_some()
    {
        return Err("必须且只能提供文本或已授权文件路径之一".to_string());
    }
    if request
        .source_text
        .as_ref()
        .is_some_and(|text| text.is_empty() || text.len() > 5_000_000)
    {
        return Err("模组文本为空或超过 500 万字符".to_string());
    }
    let source_name = request
        .source_name
        .as_deref()
        .ok_or_else(|| "模组来源名称无效".to_string())?;
    if source_name.is_empty()
        || source_name.len() > 260
        || source_name.chars().any(char::is_control)
    {
        return Err("模组来源名称无效".to_string());
    }
    let provider = request
        .provider
        .as_deref()
        .ok_or_else(|| "不支持的模组解析服务".to_string())?;
    if !matches!(provider, "codex" | "deepseek") {
        return Err("不支持的模组解析服务".to_string());
    }
    if let Some(pages) = request.pdf_visual_page_numbers.as_deref() {
        let unique = pages.iter().copied().collect::<HashSet<_>>();
        let is_pdf_path = request.source_path.as_deref().is_some_and(|path| {
            Path::new(path)
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
        });
        if provider != "codex"
            || request.mock.unwrap_or(false)
            || !is_pdf_path
            || pages.is_empty()
            || pages.len() > 4
            || unique.len() != pages.len()
            || pages.iter().any(|page| !(1..=300).contains(page))
        {
            return Err("PDF 视觉解析仅支持 Codex 对已授权 PDF 的 1–4 个不重复页码".to_string());
        }
    }
    let model = request.model.as_deref().unwrap_or("");
    if (provider == "deepseek" && model.is_empty())
        || model.len() > 100
        || !model
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err("解析模型名称无效".to_string());
    }
    Ok(())
}

fn inspect_module_source(path: &Path) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "所选模组文件不存在或不可访问".to_string())?;
    let metadata = canonical
        .metadata()
        .map_err(|_| "无法读取所选模组文件信息".to_string())?;
    if !metadata.is_file() {
        return Err("模组来源必须是普通文件".to_string());
    }
    let extension = canonical
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "模组文件缺少受支持的扩展名".to_string())?;
    if !matches!(
        extension.as_str(),
        "txt" | "md" | "markdown" | "docx" | "pdf" | "zip"
    ) {
        return Err("只支持 TXT、Markdown、DOCX、PDF 或单文档 ZIP".to_string());
    }
    validate_module_source_size(metadata.len(), &extension)?;
    Ok(canonical)
}

fn validate_module_source_size(size: u64, extension: &str) -> Result<(), String> {
    if size == 0 {
        return Err("模组原文文件为空".to_string());
    }
    let size_limit = if extension == "pdf" {
        MAX_PDF_SOURCE_FILE_BYTES
    } else {
        MAX_SOURCE_FILE_BYTES
    };
    if size > size_limit {
        return Err(if extension == "pdf" {
            "PDF 模组来源不能超过 200 MiB".to_string()
        } else {
            "模组来源不能超过 100 MiB".to_string()
        });
    }
    Ok(())
}

fn path_to_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| "当前版本不支持非 Unicode 文件路径".to_string())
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
                    let file = path.canonicalize().map_err(|_| "无法访问拖入的模组包".to_string())?;
                    let meta = file.metadata().map_err(|_| "无法读取模组包信息".to_string())?;
                    if dropped_package_limit(&file) != Some(limit) || !meta.is_file() || meta.len() == 0 || meta.len() > limit {
                        return Err("模组包为空、是文件夹或超过文件大小上限".to_string());
                    }
                    window.fs_scope().allow_file(file).map_err(|error| error.to_string())
                })()
            } else {
                authorize_native_module_drop(&window.state::<AuthorizedModuleSources>(), window.label(), event)
            };
            let error = result
            .err()
            .filter(|_| paths.len() == 1);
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
                    has_deepseek_key,
                    delete_deepseek_key,
                    seat_credentials::save_room_seat_secret,
                    seat_credentials::compute_room_seat_proof,
                    seat_credentials::save_room_seat_verifier,
                    seat_credentials::compute_expected_seat_proof,
                    seat_credentials::register_room_seat_verifier,
                    seat_credentials::verify_room_seat_proof,
                    codex_status,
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
                    select_module_source,
                    inspect_selected_module_source,
                    run_module_parser,
                    cancel_module_parse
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
    fn module_source_inspection_rejects_unselected_paths_and_revalidates_selected_files() {
        let directory = tempfile::tempdir().expect("test directory");
        let path = directory.path().join("scenario.md");
        std::fs::write(&path, "private source").expect("test source");
        let authorized = AuthorizedModuleSources::default();
        assert!(read_selected_module_source(&authorized, &path).is_err());

        let canonical = inspect_module_source(&path).expect("valid source");
        authorized.0.lock().unwrap().insert(canonical.clone());
        assert_eq!(
            authorized_module_source(&authorized, &path).unwrap(),
            canonical
        );
        std::fs::write(&path, "").expect("empty selected source");
        assert!(read_selected_module_source(&authorized, &path)
            .err()
            .unwrap()
            .contains("为空"));
    }

    #[test]
    fn module_source_native_drop_authorizes_only_one_actual_drop_in_main() {
        let directory = tempfile::tempdir().expect("test directory");
        let first = directory.path().join("first.md");
        let second = directory.path().join("second.md");
        std::fs::write(&first, "first").unwrap();
        std::fs::write(&second, "second").unwrap();
        let authorized = AuthorizedModuleSources::default();
        let position = tauri::PhysicalPosition::new(10.0, 20.0);
        for event in [
            tauri::DragDropEvent::Enter {
                paths: vec![first.clone()],
                position,
            },
            tauri::DragDropEvent::Over { position },
            tauri::DragDropEvent::Leave,
        ] {
            authorize_native_module_drop(&authorized, "main", &event).unwrap();
            assert!(authorized_module_source(&authorized, &first).is_err());
        }
        let drop = tauri::DragDropEvent::Drop {
            paths: vec![first.clone()],
            position,
        };
        assert!(authorize_native_module_drop(&authorized, "other", &drop).is_err());
        assert!(authorize_native_module_drop(
            &authorized,
            "main",
            &tauri::DragDropEvent::Drop {
                paths: vec![first.clone(), second.clone()],
                position,
            }
        )
        .is_err());
        assert!(authorized.0.lock().unwrap().is_empty());

        authorize_native_module_drop(&authorized, "main", &drop).unwrap();
        assert!(authorized_module_source(&authorized, &first).is_ok());
        assert!(authorized_module_source(&authorized, &second).is_err());
    }

    #[test]
    fn module_source_native_drop_rejects_empty_unsupported_and_directory_sources() {
        let directory = tempfile::tempdir().expect("test directory");
        let empty = directory.path().join("empty.txt");
        let unsupported = directory.path().join("program.exe");
        std::fs::write(&empty, "").unwrap();
        std::fs::write(&unsupported, "not a module").unwrap();
        let authorized = AuthorizedModuleSources::default();
        for path in [empty, unsupported, directory.path().to_path_buf()] {
            assert!(authorize_native_module_drop(
                &authorized,
                "main",
                &tauri::DragDropEvent::Drop {
                    paths: vec![path],
                    position: tauri::PhysicalPosition::new(0.0, 0.0),
                }
            )
            .is_err());
        }
        assert!(authorized.0.lock().unwrap().is_empty());
    }

    #[test]
    fn module_source_preview_includes_utf8_text_and_binary_metadata_only() {
        let directory = tempfile::tempdir().expect("test directory");
        let authorized = AuthorizedModuleSources::default();
        for extension in ["txt", "md", "MARKDOWN", "docx", "pdf", "zip"] {
            let path = directory.path().join(format!("scenario.{extension}"));
            std::fs::write(&path, "\u{feff}原文").unwrap();
            authorize_native_module_drop(
                &authorized,
                "main",
                &tauri::DragDropEvent::Drop {
                    paths: vec![path.clone()],
                    position: tauri::PhysicalPosition::new(0.0, 0.0),
                },
            )
            .unwrap();
            let result = read_selected_module_source(&authorized, &path).unwrap();
            assert_eq!(result.size, 9);
            assert_eq!(Path::new(&result.path), path.canonicalize().unwrap());
            let json = serde_json::to_value(&result).unwrap();
            if matches!(extension, "txt" | "md" | "MARKDOWN") {
                assert_eq!(result.text.as_deref(), Some("原文"));
            } else {
                assert!(result.text.is_none());
                assert!(json.get("text").is_none());
            }
        }
    }

    #[test]
    fn module_source_size_boundaries_match_the_reported_limits() {
        assert!(validate_module_source_size(0, "md").is_err());
        assert!(validate_module_source_size(MAX_SOURCE_FILE_BYTES, "md").is_ok());
        assert_eq!(
            validate_module_source_size(MAX_SOURCE_FILE_BYTES + 1, "md").unwrap_err(),
            "模组来源不能超过 100 MiB"
        );
        assert!(validate_module_source_size(MAX_PDF_SOURCE_FILE_BYTES, "pdf").is_ok());
        assert_eq!(
            validate_module_source_size(MAX_PDF_SOURCE_FILE_BYTES + 1, "pdf").unwrap_err(),
            "PDF 模组来源不能超过 200 MiB"
        );
    }

    #[test]
    fn parser_execution_gate_allows_only_one_permit() {
        let gate = ModuleParserExecutionGate::default();
        let permit = gate.try_acquire().expect("first permit should succeed");

        assert!(gate.try_acquire().is_err());

        drop(permit);
        assert!(gate.try_acquire().is_ok());
    }

    #[test]
    fn parser_cancel_requests_apply_only_to_the_active_run() {
        let gate = ModuleParserExecutionGate::default();
        assert!(!gate.request_cancel(), "idle gate has nothing to cancel");
        assert!(!gate.cancel_pending());

        let permit = gate.try_acquire().expect("permit should succeed");
        assert!(gate.request_cancel());
        assert!(gate.cancel_pending());
        drop(permit);

        let _next = gate
            .try_acquire()
            .expect("gate should be reusable after a cancelled run");
        assert!(
            !gate.cancel_pending(),
            "a stale cancel must not kill the next run"
        );
    }

    fn parser_request(provider: &str, model: &str) -> ModuleParseRequest {
        ModuleParseRequest {
            id: "parse-test".to_string(),
            action: "parse_module".to_string(),
            schema_version: None,
            source_text: Some("# Test".to_string()),
            source_path: None,
            source_name: Some("test.md".to_string()),
            provider: Some(provider.to_string()),
            model: Some(model.to_string()),
            page_numbers: None,
            pdf_visual_page_numbers: None,
            mock: Some(false),
        }
    }

    #[test]
    fn parser_request_allows_codex_default_but_requires_a_deepseek_model() {
        assert!(validate_parse_request(&parser_request("codex", "")).is_ok());
        assert!(validate_parse_request(&parser_request("deepseek", "")).is_err());
        assert!(validate_parse_request(&parser_request("unknown", "model")).is_err());
    }

    #[test]
    fn parser_request_accepts_only_bounded_unique_pdf_page_selections() {
        let request = ModuleParseRequest {
            id: "pdf-pages".to_string(),
            action: "render_pdf_pages".to_string(),
            schema_version: None,
            source_text: None,
            source_path: Some("C:\\module.pdf".to_string()),
            source_name: None,
            provider: None,
            model: None,
            page_numbers: Some(vec![1, 3, 8]),
            pdf_visual_page_numbers: None,
            mock: None,
        };
        assert!(validate_parse_request(&request).is_ok());
        assert!(validate_parse_request(&ModuleParseRequest {
            page_numbers: Some(vec![1, 1]),
            ..request
        })
        .is_err());
    }

    #[test]
    fn parser_request_limits_pdf_visual_pages_to_live_codex_pdf_sources() {
        let mut request = parser_request("codex", "");
        request.source_text = None;
        request.source_path = Some("C:\\module.pdf".to_string());
        request.source_name = Some("module.pdf".to_string());
        request.pdf_visual_page_numbers = Some(vec![2, 4]);
        assert!(validate_parse_request(&request).is_ok());

        request.provider = Some("deepseek".to_string());
        assert!(validate_parse_request(&request).is_err());
        request.provider = Some("codex".to_string());
        request.pdf_visual_page_numbers = Some(vec![2, 2]);
        assert!(validate_parse_request(&request).is_err());
        request.pdf_visual_page_numbers = Some(vec![1]);
        request.source_path = Some("C:\\module.md".to_string());
        assert!(validate_parse_request(&request).is_err());
    }

    #[test]
    fn bounded_byte_append_is_atomic_at_limit() {
        let mut buffer = Vec::new();

        assert!(append_bytes_bounded(&mut buffer, b"abc", 3));
        assert_eq!(buffer, b"abc");
        assert!(!append_bytes_bounded(&mut buffer, b"x", 3));
        assert_eq!(buffer, b"abc");
    }

    #[test]
    fn bounded_stderr_counter_rejects_overflow_without_mutation() {
        let mut total = 0;

        assert!(add_size_bounded(&mut total, 3, 3));
        assert_eq!(total, 3);
        assert!(!add_size_bounded(&mut total, 1, 3));
        assert_eq!(total, 3);
    }

    #[test]
    fn stderr_summary_never_returns_raw_stderr() {
        let secret = "sk-do-not-return-this";
        let summary = sidecar_exit_summary(secret.len());

        assert_eq!(summary, "模组解析器异常退出（stderr 已脱敏）");
        assert!(!summary.contains(secret));
    }

    #[test]
    fn jsonl_messages_are_emitted_only_after_a_complete_line() {
        let mut cursor = 0;
        let partial = br#"{"request_id":"task-1","type":"progress"}"#;

        assert!(parse_jsonl_messages(partial, &mut cursor, false)
            .expect("partial JSONL should wait")
            .is_empty());
        assert_eq!(cursor, 0);

        let mut complete = partial.to_vec();
        complete.extend_from_slice(b"\n");
        let messages = parse_jsonl_messages(&complete, &mut cursor, false)
            .expect("complete JSONL should parse");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["type"], "progress");
        assert_eq!(cursor, complete.len());
    }

    #[test]
    fn sidecar_messages_must_match_the_active_request() {
        let message = serde_json::json!({ "request_id": "other", "type": "progress" });

        assert!(validate_sidecar_request_id(&message, "active").is_err());
        assert!(validate_sidecar_request_id(&message, "other").is_ok());
    }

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
