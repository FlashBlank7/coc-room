use crate::{keyring_entry, smoke_isolation};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
#[cfg(target_os = "windows")]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::{
    collections::{HashSet, VecDeque},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
#[cfg(not(unix))]
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::{process::CommandEvent, ShellExt};
use tokio::time::{timeout_at, Instant};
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
use zeroize::Zeroizing;
#[cfg(unix)]
use UnixSidecarChild as CommandChild;
const MAX_SOURCE_FILE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_PDF_SOURCE_FILE_BYTES: u64 = 200 * 1024 * 1024;
const MODULE_PARSER_TIMEOUT: Duration = Duration::from_secs(12 * 60 * 60);
const MODULE_PARSER_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);
const MAX_SIDECAR_STDOUT_BYTES: usize = 256 * 1024 * 1024;
const MAX_SIDECAR_STDERR_BYTES: usize = 1024 * 1024;
const SIDECAR_STDIN_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TEXT_SCALARS: usize = 5_000_000;
const MAX_TEXT_BYTES: usize = 25_000_000;
const MAX_PENDING_CANCELS: usize = 256;

#[derive(Default)]
pub(crate) struct AuthorizedModuleSources(Mutex<HashSet<PathBuf>>, Mutex<Option<SourcePreview>>);

#[derive(Clone)]
struct SourcePreview {
    path: PathBuf,
    source_name: String,
    text_digest: [u8; 32],
    file_digest: [u8; 32],
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn validate_source_text(text: &str) -> Result<(), String> {
    if text.is_empty()
        || text.len() > MAX_TEXT_BYTES
        || text.chars().take(MAX_TEXT_SCALARS + 1).count() > MAX_TEXT_SCALARS
    {
        return Err("模组文本为空或超过 500 万字符 / 2500 万 UTF-8 字节".into());
    }
    Ok(())
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> Result<String, String> {
    if bytes.len() % 2 != 0 {
        return Err("UTF-16 模组文本包含不完整的字符".into());
    }
    let units = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect::<Vec<_>>();
    String::from_utf16(&units).map_err(|_| "UTF-16 模组文本包含无效代理项".into())
}

fn decode_gb18030(bytes: &[u8]) -> Result<String, String> {
    // tauri-plugin-shell re-exports encoding_rs::Encoding. Use its strict,
    // portable GB18030 decoder so native file previews work on every desktop.
    tauri_plugin_shell::process::Encoding::for_label(b"gb18030")
        .expect("encoding_rs supports GB18030")
        .decode_without_bom_handling_and_without_replacement(bytes)
        .map(|text| text.into_owned())
        .ok_or_else(|| "模组文本不是有效的 UTF-8、UTF-16 或 GB18030".into())
}

fn decode_source_preview(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_TEXT_BYTES {
        return Err("模组文本超过 2500 万字节".into());
    }
    let text = if let Some(bytes) = bytes.strip_prefix(b"\xef\xbb\xbf") {
        String::from_utf8(bytes.to_vec()).map_err(|_| "UTF-8 模组文本编码无效".to_string())?
    } else if let Some(bytes) = bytes.strip_prefix(b"\xff\xfe") {
        decode_utf16(bytes, true)?
    } else if let Some(bytes) = bytes.strip_prefix(b"\xfe\xff") {
        decode_utf16(bytes, false)?
    } else if bytes.contains(&0) {
        let mut decoded: Option<((usize, usize), String)> = None;
        let mut ambiguous = false;
        if bytes.len() % 2 == 0 {
            for little_endian in [true, false] {
                let Ok(text) = decode_utf16(bytes, little_endian) else {
                    continue;
                };
                if text.chars().any(|character| {
                    character == char::REPLACEMENT_CHARACTER
                        || (character.is_control() && !matches!(character, '\t' | '\r' | '\n'))
                }) {
                    continue;
                }
                let ascii = text
                    .chars()
                    .filter(|character| {
                        character.is_ascii_graphic()
                            || matches!(character, ' ' | '\t' | '\r' | '\n')
                    })
                    .count();
                let linebreaks = text
                    .chars()
                    .filter(|character| matches!(character, '\r' | '\n'))
                    .count();
                // Match the Python loader: line breaks outrank sparse ASCII
                // structure. Letters alone cannot break an endian tie: CJK
                // characters such as 一 become ASCII N in the wrong direction.
                let structure = text
                    .chars()
                    .filter(|character| {
                        matches!(character, ' ' | '\t')
                            || character.is_ascii_digit()
                            || character.is_ascii_punctuation()
                    })
                    .count();
                // Strict decoding already validated surrogate pairs. Their
                // low bytes do not count against a lone ASCII endian signal.
                if ascii < 2
                    && linebreaks == 0
                    && structure == 0
                    && (ascii == 0
                        || text
                            .encode_utf16()
                            .any(|unit| unit & 0xff == 0 && !(0xd800..=0xdfff).contains(&unit)))
                {
                    continue;
                }
                let score = (linebreaks, structure);
                match decoded.as_ref().map(|(score, _)| *score) {
                    Some(best) if score < best => {}
                    Some(best) if score == best => ambiguous = true,
                    _ => {
                        decoded = Some((score, text));
                        ambiguous = false;
                    }
                }
            }
        }
        if ambiguous {
            return Err("无法确定 UTF-16 字节顺序；请保存为带 BOM 的 UTF-16 或 UTF-8".into());
        }
        decoded
            .map(|(_, text)| text)
            .ok_or_else(|| "模组文本包含无法识别的 NUL 字节或 UTF-16 编码".to_string())?
    } else if let Ok(text) = std::str::from_utf8(bytes) {
        text.to_owned()
    } else {
        decode_gb18030(bytes)?
    };
    if text.contains('\0') {
        return Err("模组文本包含 NUL 字符".into());
    }
    validate_source_text(&text)?;
    Ok(text)
}

fn matching_preview_path(
    authorized: &AuthorizedModuleSources,
    request: &ModuleParseRequest,
) -> Result<Option<(PathBuf, String)>, String> {
    let (Some(text), Some(name)) = (
        request.source_text.as_deref(),
        request.source_name.as_deref(),
    ) else {
        return Ok(None);
    };
    let preview = authorized.1.lock().map_err(|_| "模组状态不可用")?.clone();
    let Some(preview) = preview.filter(|preview| {
        preview.source_name == name && preview.text_digest == digest(text.as_bytes())
    }) else {
        return Ok(None);
    };
    let canonical = authorized_module_source(authorized, &preview.path)?;
    // Preserve the exact previewed file digest for the sidecar to compare
    // against the bytes it actually loads, after any provider probing.
    let expected_sha256 = preview
        .file_digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(Some((canonical, expected_sha256)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SelectedModuleSource {
    path: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[derive(Clone, Serialize)]
pub(crate) struct ModuleSourceDrop {
    pub(crate) paths: Vec<String>,
    pub(crate) position: tauri::PhysicalPosition<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Default)]
pub(crate) struct ModuleParserExecutionGate {
    state: Mutex<ParserExecutionState>,
}

#[derive(Default)]
struct ParserExecutionState {
    active: Option<(String, Arc<ParserCancellation>, bool)>,
    pending: VecDeque<String>,
    finished: VecDeque<String>,
}

#[derive(Default)]
struct ParserCancellation {
    requested: AtomicBool,
    #[cfg(unix)]
    process: Mutex<Option<Arc<UnixSidecarProcess>>>,
    #[cfg(target_os = "windows")]
    job: Mutex<Option<Arc<Mutex<ParserJobObject>>>>,
}

impl ParserCancellation {
    fn request(&self) {
        self.requested.store(true, Ordering::Release);
        #[cfg(unix)]
        if let Some(process) = self
            .process
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            process.terminate();
        }
        #[cfg(target_os = "windows")]
        if let Ok(job) = self.job.lock() {
            if let Some(job) = job.as_ref() {
                if let Ok(mut job) = job.lock() {
                    let _ = job.terminate();
                }
            }
        }
    }

    fn check(&self) -> Result<(), String> {
        if self.requested.load(Ordering::Acquire) {
            Err("模组解析已按请求停止，本次结果已丢弃".into())
        } else {
            Ok(())
        }
    }

    #[cfg(target_os = "windows")]
    fn register(&self, job: &Arc<Mutex<ParserJobObject>>) -> Result<(), String> {
        // Registration and cancellation share this lock. An early cancel is
        // observed before stdin can be written, including during Job binding.
        let mut registered = self.job.lock().map_err(|_| "模组状态不可用")?;
        *registered = Some(Arc::clone(job));
        if self.requested.load(Ordering::Acquire) {
            if let Ok(mut job) = job.lock() {
                let _ = job.terminate();
            }
            return self.check();
        }
        Ok(())
    }

    #[cfg(unix)]
    fn register(&self, process: &Arc<UnixSidecarProcess>) -> Result<(), String> {
        *self.process.lock().map_err(|_| "模组状态不可用")? = Some(Arc::clone(process));
        if self.requested.load(Ordering::Acquire) {
            process.terminate();
        }
        self.check()
    }
}

impl ModuleParserExecutionGate {
    fn try_acquire(&self, request_id: &str) -> Result<ModuleParserPermit<'_>, String> {
        let mut state = self.state.lock().map_err(|_| "模组状态不可用")?;
        // Consume an early keyed cancel even while another request is running.
        if let Some(index) = state.pending.iter().position(|id| id == request_id) {
            state.pending.remove(index);
            return Err("模组解析已按请求停止，本次结果已丢弃".into());
        }
        if state.active.is_some() {
            return Err("已有模组解析任务正在运行".into());
        }
        state.finished.retain(|id| id != request_id);
        let cancellation = Arc::new(ParserCancellation::default());
        state.active = Some((request_id.to_owned(), Arc::clone(&cancellation), false));
        Ok(ModuleParserPermit {
            gate: Some(self),
            request_id: request_id.to_owned(),
            cancellation,
        })
    }

    fn check_phase(
        &self,
        permit: &ModuleParserPermit<'_>,
        require_registered: bool,
    ) -> Result<(), String> {
        let state = self.state.lock().map_err(|_| "模组状态不可用")?;
        let Some((id, _, registered)) = state.active.as_ref() else {
            return Err("模组解析任务未运行".into());
        };
        if id != &permit.request_id || (require_registered && !registered) {
            return Err("模组解析进程尚未注册".into());
        }
        permit.cancellation.check()
    }

    fn spawn_child<T>(
        &self,
        permit: &ModuleParserPermit<'_>,
        spawn_and_register: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut state = self.state.lock().map_err(|_| "模组状态不可用")?;
        let Some((id, _, registered)) = state.active.as_mut() else {
            return Err("模组解析任务未运行".into());
        };
        if id != &permit.request_id {
            return Err("模组解析任务 ID 不匹配".into());
        }
        // This lock also guards request_cancel. Keep the last cancellation
        // checkpoint, native spawn, Job binding, and registration atomic so a
        // recorded early cancellation can never be followed by a late spawn.
        permit.cancellation.check()?;
        let child = spawn_and_register()?;
        *registered = true;
        Ok(child)
    }

    fn request_cancel(&self, request_id: Option<&str>) -> Result<CancelReceipt, String> {
        if let Some(id) = request_id {
            validate_request_id(id)?;
        }
        let mut state = self.state.lock().map_err(|_| "模组状态不可用")?;
        let Some(request_id) = request_id else {
            if let Some((_, cancellation, _)) = &state.active {
                cancellation.request();
                return Ok(CancelReceipt::Legacy(true));
            }
            return Ok(CancelReceipt::Legacy(false));
        };
        if let Some((id, cancellation, registered)) = &state.active {
            if id == request_id {
                cancellation.request();
                if *registered {
                    return Ok(CancelReceipt::Keyed {
                        status: ParserCancelStatus::Cancelled,
                    });
                }
            }
        }
        if state.finished.iter().any(|id| id == request_id) {
            return Ok(CancelReceipt::Keyed {
                status: ParserCancelStatus::NotFound,
            });
        }
        if !state.pending.iter().any(|id| id == request_id) {
            if state.pending.len() == MAX_PENDING_CANCELS {
                state.pending.pop_front();
            }
            state.pending.push_back(request_id.to_owned());
        }
        Ok(CancelReceipt::Keyed {
            status: ParserCancelStatus::Recorded,
        })
    }
}

struct ModuleParserPermit<'a> {
    gate: Option<&'a ModuleParserExecutionGate>,
    request_id: String,
    cancellation: Arc<ParserCancellation>,
}

impl ModuleParserPermit<'_> {
    fn unregister(&mut self) -> Result<(), String> {
        let Some(gate) = self.gate.take() else {
            return Ok(());
        };
        let mut state = gate.state.lock().map_err(|_| "模组状态不可用")?;
        // Only this permit can clear the active slot. Decide the outcome
        // under the same lock used to issue a cancellation receipt.
        state.active = None;
        state.pending.retain(|id| id != &self.request_id);
        if state.finished.len() == MAX_PENDING_CANCELS {
            state.finished.pop_front();
        }
        state
            .finished
            .push_back(std::mem::take(&mut self.request_id));
        self.cancellation.check()
    }

    fn finish<T>(mut self, result: Result<T, String>) -> Result<T, String> {
        self.unregister()?;
        result
    }
}

impl Drop for ModuleParserPermit<'_> {
    fn drop(&mut self) {
        let _ = self.unregister();
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ParserCancelStatus {
    Recorded,
    Cancelled,
    NotFound,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub(crate) enum CancelReceipt {
    Legacy(bool),
    Keyed { status: ParserCancelStatus },
}

fn validate_request_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 200 || id.chars().any(char::is_control) {
        Err("解析任务 ID 长度或字符无效".into())
    } else {
        Ok(())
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

// The shell plugin's public conversion preserves the resolved executable and
// environment. Own the Unix Child ourselves: the plugin otherwise reaps it on
// a background thread, making a separately registered raw PID unsafe to kill.
#[cfg(unix)]
pub(crate) struct UnixSidecarProcess(Mutex<Option<std::process::Child>>);

#[cfg(unix)]
impl UnixSidecarProcess {
    pub(crate) fn terminate(&self) {
        let mut process = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(child) = process.as_mut() {
            // spawn creates a private group. Holding the reap lock keeps
            // its leader's PID reserved until the kill command returns.
            let group_signal = std::process::Command::new("kill")
                .args(["-9", "--", &format!("-{}", child.id())])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            if !group_signal.is_ok_and(|status| status.success()) {
                let _ = child.kill();
            }
        }
    }
}

#[cfg(unix)]
pub(crate) struct UnixSidecarChild {
    pub(crate) process: Arc<UnixSidecarProcess>,
    stdin: Option<std::process::ChildStdin>,
}

#[cfg(unix)]
impl UnixSidecarChild {
    pub(crate) fn spawn(
        command: tauri_plugin_shell::process::Command,
    ) -> Result<(tauri::async_runtime::Receiver<CommandEvent>, Self), String> {
        Self::spawn_std(command.into())
    }

    pub(crate) fn spawn_std(
        mut command: std::process::Command,
    ) -> Result<(tauri::async_runtime::Receiver<CommandEvent>, Self), String> {
        use std::os::unix::process::{CommandExt, ExitStatusExt};
        command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = command
            .process_group(0)
            .spawn()
            .map_err(|e| e.to_string())?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("sidecar stdout is piped");
        let stderr = child.stderr.take().expect("sidecar stderr is piped");
        let process = Arc::new(UnixSidecarProcess(Mutex::new(Some(child))));
        let (sender, receiver) = tauri::async_runtime::channel(1);
        fn reader(
            mut pipe: impl Read + Send + 'static,
            sender: tauri::async_runtime::Sender<CommandEvent>,
            event: fn(Vec<u8>) -> CommandEvent,
        ) -> std::thread::JoinHandle<()> {
            std::thread::spawn(move || {
                let mut bytes = [0; 8192];
                loop {
                    let mut failed = false;
                    let message = match pipe.read(&mut bytes) {
                        Ok(0) => break,
                        Ok(size) => event(bytes[..size].to_vec()),
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) => {
                            failed = true;
                            CommandEvent::Error(e.to_string())
                        }
                    };
                    if sender.blocking_send(message).is_err() {
                        break;
                    }
                    if failed {
                        break;
                    }
                }
            })
        }
        let stdout = reader(stdout, sender.clone(), CommandEvent::Stdout);
        let stderr = reader(stderr, sender.clone(), CommandEvent::Stderr);
        let monitored = Arc::clone(&process);
        std::thread::spawn(move || {
            // Drain pipes before reaping. The unreaped child reserves its PID
            // even if it exits while descendants still hold an output pipe.
            let _ = stdout.join();
            let _ = stderr.join();
            loop {
                let outcome = {
                    let mut slot = monitored.0.lock().unwrap_or_else(|p| p.into_inner());
                    let child = slot.as_mut().expect("monitor owns child until reaping");
                    match child.try_wait() {
                        Ok(None) => None,
                        Ok(Some(status)) => {
                            *slot = None;
                            Some(CommandEvent::Terminated(
                                tauri_plugin_shell::process::TerminatedPayload {
                                    code: status.code(),
                                    signal: status.signal(),
                                },
                            ))
                        }
                        Err(error) => Some(CommandEvent::Error(error.to_string())),
                    }
                };
                if let Some(event) = outcome {
                    let _ = sender.blocking_send(event);
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        Ok((receiver, Self { process, stdin }))
    }

    pub(crate) fn write(&mut self, payload: &[u8]) -> Result<(), String> {
        use std::io::Write;
        self.stdin
            .take()
            .ok_or("sidecar stdin is closed")?
            .write_all(payload)
            .map_err(|e| e.to_string())
    }

    pub(crate) fn kill(self) -> Result<(), String> {
        self.process.terminate();
        Ok(())
    }
}

struct SidecarChildGuard {
    child: Option<CommandChild>,
    #[cfg(unix)]
    process: Arc<UnixSidecarProcess>,
    #[cfg(target_os = "windows")]
    job: Arc<Mutex<ParserJobObject>>,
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
                job: Arc::new(Mutex::new(job)),
            })
        }
        #[cfg(unix)]
        {
            Ok(Self {
                process: Arc::clone(&child.process),
                child: Some(child),
            })
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            Ok(Self { child: Some(child) })
        }
    }

    async fn write_with_deadline(
        &mut self,
        payload: Zeroizing<Vec<u8>>,
        deadline: Instant,
        cancellation: &ParserCancellation,
    ) -> Result<(), String> {
        cancellation.check()?;
        let child = self
            .child
            .take()
            .ok_or_else(|| "模组解析器进程不可用".to_string())?;
        let mut writer = tokio::task::spawn_blocking(move || {
            let mut child = child;
            let result = child
                .write(payload.as_slice())
                .map_err(|_| "无法向模组解析器写入请求".to_string());
            drop(child); // Close stdin as soon as the one-shot request is written.
            result
        });
        loop {
            if let Err(error) = cancellation.check() {
                self.terminate_job();
                return Err(error);
            }
            match timeout_at(
                deadline.min(Instant::now() + MODULE_PARSER_CANCEL_POLL_INTERVAL),
                &mut writer,
            )
            .await
            {
                Ok(Ok(result)) => {
                    cancellation.check()?;
                    return result;
                }
                Ok(Err(_)) => {
                    self.terminate_job();
                    return Err("模组解析器写入任务异常".into());
                }
                Err(_) if Instant::now() >= deadline => {
                    self.terminate_job();
                    return Err("向模组解析器写入请求超时，已终止解析器".into());
                }
                Err(_) => {}
            }
        }
    }

    fn terminate_job(&self) {
        #[cfg(unix)]
        self.process.terminate();
        #[cfg(target_os = "windows")]
        if let Ok(mut job) = self.job.lock() {
            let _ = job.terminate();
        }
    }

    fn disarm(&mut self) {
        drop(self.child.take());
    }

    fn kill(&mut self) {
        self.terminate_job();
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
pub(crate) struct ModuleParseRequest {
    id: String,
    action: String,
    #[serde(default, rename = "schemaVersion")]
    pub schema_version: Option<u8>,
    // 仅协议版本使用驼峰命名。裁决开关沿用 IPC 的下划线字段，保留显式关闭。
    #[serde(default)]
    enable_ai_adjudication: Option<bool>,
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
    // 只省略缺省值，Some(false) 必须传给 Python。
    #[serde(skip_serializing_if = "Option::is_none")]
    enable_ai_adjudication: Option<bool>,
    source_text: Option<&'a str>,
    source_path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_source_sha256: Option<&'a str>,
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

#[tauri::command]
pub(crate) async fn select_module_source(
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
pub(crate) async fn inspect_selected_module_source(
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
        file.take(MAX_TEXT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法读取所选模组文本".to_string())?;
        size = bytes.len() as u64;
        validate_module_source_size(size, &extension)?;
        let text = decode_source_preview(&bytes)?;
        *authorized.1.lock().map_err(|_| "模组状态不可用")? = Some(SourcePreview {
            path: canonical.clone(),
            source_name: canonical
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("模组文件名称无效")?
                .to_owned(),
            text_digest: digest(text.as_bytes()),
            file_digest: digest(&bytes),
        });
        Some(text)
    } else {
        None
    };
    Ok(SelectedModuleSource {
        path: path_to_string(&canonical)?,
        size,
        text,
    })
}

pub(crate) fn authorize_native_module_drop(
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

pub(crate) fn dropped_package_limit(path: &Path) -> Option<u64> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "cocmod" => Some(512 * 1024 * 1024),
        "json" => Some(16 * 1024 * 1024),
        _ => None,
    }
}

#[tauri::command]
pub(crate) async fn run_module_parser(
    app: tauri::AppHandle,
    authorized: State<'_, AuthorizedModuleSources>,
    execution_gate: State<'_, ModuleParserExecutionGate>,
    request: ModuleParseRequest,
) -> Result<Vec<Value>, String> {
    validate_parse_request(&request)?;
    if smoke_isolation::enabled() && request.action != "parse" && !request.mock.unwrap_or(false) {
        return Err("real AI is unavailable in isolated QA".into());
    }
    let permit = execution_gate.try_acquire(&request.id)?;
    let result =
        run_permitted_module_parser(&app, &authorized, &execution_gate, &request, &permit).await;
    permit.finish(result)
}

async fn run_permitted_module_parser(
    app: &tauri::AppHandle,
    authorized: &AuthorizedModuleSources,
    execution_gate: &ModuleParserExecutionGate,
    request: &ModuleParseRequest,
    permit: &ModuleParserPermit<'_>,
) -> Result<Vec<Value>, String> {
    permit.cancellation.check()?;
    let deadline = Instant::now() + MODULE_PARSER_TIMEOUT;
    let mock = request.mock.unwrap_or(false);

    let (source_path, expected_source_sha256) =
        if let Some(raw_path) = request.source_path.as_deref() {
            (
                Some(authorized_module_source(authorized, Path::new(raw_path))?),
                None,
            )
        } else {
            match matching_preview_path(authorized, request)? {
                Some((path, sha256)) => (Some(path), Some(sha256)),
                None => (None, None),
            }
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
    let sidecar = app
        .shell()
        .sidecar("module-parser")
        .map_err(|error| format!("无法加载模组解析器: {error}"))?
        .set_raw_out(true);
    let (sidecar, resolved_codex) = crate::codex_discovery::configure_shell_sidecar(app, sidecar)?;
    let codex_executable = if !mock && provider == Some("codex") {
        let executable = resolved_codex
            .ok_or_else(|| "未找到 Codex CLI；请先安装 Codex 或 OpenAI VS Code 扩展".to_string())?;
        let status = crate::codex_discovery::inspect_codex_executable(&executable).await;
        permit.cancellation.check()?;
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
            enable_ai_adjudication: request.enable_ai_adjudication,
            source_text: if source_path.is_some() {
                None
            } else {
                request.source_text.as_deref()
            },
            source_path: source_path_text.as_deref(),
            expected_source_sha256: expected_source_sha256.as_deref(),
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

    let (mut receiver, mut child) = execution_gate.spawn_child(permit, || {
        #[cfg(unix)]
        let (receiver, child) = UnixSidecarChild::spawn(sidecar)
            .map_err(|error| format!("无法启动模组解析器: {error}"))?;
        #[cfg(not(unix))]
        let (receiver, child) = sidecar
            .spawn()
            .map_err(|error| format!("无法启动模组解析器: {error}"))?;
        // Any failure here drops/kills the child before releasing the gate.
        let child = SidecarChildGuard::new(child)?;
        #[cfg(target_os = "windows")]
        permit.cancellation.register(&child.job)?;
        #[cfg(unix)]
        permit.cancellation.register(&child.process)?;
        Ok((receiver, child))
    })?;
    execution_gate.check_phase(permit, true)?;
    let mut stdin_payload = Zeroizing::new(Vec::with_capacity(serialized.len() + 1));
    stdin_payload.extend_from_slice(serialized.as_bytes());
    stdin_payload.push(b'\n');
    execution_gate.check_phase(permit, true)?;
    child
        .write_with_deadline(
            stdin_payload,
            deadline.min(Instant::now() + SIDECAR_STDIN_TIMEOUT),
            &permit.cancellation,
        )
        .await?;
    drop(serialized);
    drop(api_key);

    let mut stdout = Vec::new();
    let mut stdout_cursor = 0;
    let mut messages = Vec::new();
    let mut progress_state = ParserProgressState::default();
    let mut stderr_bytes = 0;
    loop {
        // Check the cancel flag between short recv windows so an explicit stop
        // from the module editor terminates the sidecar promptly. Returning
        // drops `child` (SidecarChildGuard), which kills the sidecar and, on
        // Windows, closes the KILL_ON_JOB_CLOSE job for its whole process tree.
        let event = loop {
            permit.cancellation.check()?;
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
                for mut message in parse_jsonl_messages(&stdout, &mut stdout_cursor, false)? {
                    validate_sidecar_request_id(&message, &request.id)?;
                    progress_state.validate_and_track(&mut message)?;
                    if message.get("type").and_then(Value::as_str) == Some("progress") {
                        app.emit("module-parser-progress", message.clone())
                            .map_err(|_| "无法向模组编辑器发送解析进度".to_string())?;
                    }
                    retain_parser_message(&mut messages, message);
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

    for mut message in parse_jsonl_messages(&stdout, &mut stdout_cursor, true)? {
        validate_sidecar_request_id(&message, &request.id)?;
        progress_state.validate_and_track(&mut message)?;
        if message.get("type").and_then(Value::as_str) == Some("progress") {
            app.emit("module-parser-progress", message.clone())
                .map_err(|_| "无法向模组编辑器发送解析进度".to_string())?;
        }
        retain_parser_message(&mut messages, message);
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
pub(crate) fn cancel_module_parse(
    execution_gate: State<'_, ModuleParserExecutionGate>,
    request_id: Option<String>,
) -> Result<CancelReceipt, String> {
    execution_gate.request_cancel(request_id.as_deref())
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

// 原生桥与网页桥遵守相同的可选字段边界；每个请求独立维护单调进度。
#[derive(Default)]
struct ParserProgressState {
    fraction: Option<f64>,
    elapsed_ms: Option<u64>,
}

impl ParserProgressState {
    fn validate_and_track(&mut self, message: &mut Value) -> Result<(), String> {
        if message.get("type").and_then(Value::as_str) != Some("progress") {
            return Ok(());
        }
        let invalid = || "模组解析器结构化进度无效".to_string();
        let object = message.as_object_mut().ok_or_else(invalid)?;
        if !object.get("stage").is_some_and(Value::is_string)
            || !object.get("message").is_some_and(Value::is_string) {
            return Err(invalid());
        }
        for key in ["fraction", "progress"] {
            if let Some(value) = object.get(key) {
                let number = value.as_f64().ok_or_else(invalid)?;
                if !number.is_finite() || !(0.0..=1.0).contains(&number) {
                    return Err(invalid());
                }
            }
        }
        for key in ["stageIndex", "stageTotal", "batchCompleted", "batchTotal", "elapsedMs"] {
            if let Some(value) = object.get(key) {
                if value.as_u64().filter(|number| *number <= 9_007_199_254_740_991).is_none() {
                    return Err(invalid());
                }
            }
        }
        for (key, maximum) in [("phase", 128), ("stageLabel", 256)] {
            if let Some(value) = object.get(key) {
                let text = value.as_str().ok_or_else(invalid)?;
                if text.trim().is_empty() || text.encode_utf16().count() > maximum {
                    return Err(invalid());
                }
            }
        }
        for (completed, total) in [("stageIndex", "stageTotal"), ("batchCompleted", "batchTotal")] {
            if let (Some(completed), Some(total)) = (object.get(completed).and_then(Value::as_u64), object.get(total).and_then(Value::as_u64)) {
                if completed > total { return Err(invalid()); }
            }
        }
        if object.get("isHeartbeat").is_some_and(|value| !value.is_boolean()) {
            return Err(invalid());
        }
        if object.get("stage").and_then(Value::as_str) == Some("waiting")
            || object.get("phase").and_then(Value::as_str) == Some("heartbeat") {
            object.insert("isHeartbeat".to_string(), Value::Bool(true));
        }
        if let Some(incoming) = object.get("fraction").or_else(|| object.get("progress")).and_then(Value::as_f64) {
            self.fraction = Some(self.fraction.unwrap_or(0.0).max(incoming));
        }
        if let Some(fraction) = self.fraction {
            object.insert("fraction".to_string(), serde_json::json!(fraction));
            if object.contains_key("progress") { object.insert("progress".to_string(), serde_json::json!(fraction)); }
        }
        if let Some(incoming) = object.get("elapsedMs").and_then(Value::as_u64) {
            self.elapsed_ms = Some(self.elapsed_ms.unwrap_or(0).max(incoming));
        }
        if let Some(elapsed_ms) = self.elapsed_ms {
            object.insert("elapsedMs".to_string(), serde_json::json!(elapsed_ms));
        }
        Ok(())
    }
}

fn retain_parser_message(messages: &mut Vec<Value>, message: Value) {
    // 连续同文案仅更新状态，长任务最多保存 200 条进度；终态不删除。
    let progress = message.get("type").and_then(Value::as_str) == Some("progress");
    if progress && messages.last().is_some_and(|last| last.get("type").and_then(Value::as_str) == Some("progress")
        && last.get("stage") == message.get("stage")
        && (last.get("message") == message.get("message") || (last["isHeartbeat"] == true && message["isHeartbeat"] == true))) {
        *messages.last_mut().expect("last message exists") = message;
        return;
    }
    messages.push(message);
    if progress && messages.iter().filter(|item| item.get("type").and_then(Value::as_str) == Some("progress")).count() > 200 {
        if let Some(index) = messages.iter().position(|item| item.get("type").and_then(Value::as_str) == Some("progress")) {
            messages.remove(index);
        }
    }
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
    validate_request_id(&request.id)?;
    if request
        .schema_version
        .is_some_and(|version| !matches!(version, 1 | 2))
    {
        return Err("不支持的模组协议版本".into());
    }
    if request.action != "parse_module" {
        if request.source_text.is_some()
            || request.source_path.is_none()
            || request.pdf_visual_page_numbers.is_some()
            || request.schema_version.is_some()
            || request.enable_ai_adjudication.is_some()
            || !request.source_path.as_deref().is_some_and(|path| {
                Path::new(path)
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
            })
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
    if let Some(text) = request.source_text.as_deref() {
        validate_source_text(text)?;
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
    } else if matches!(extension, "txt" | "md" | "markdown") {
        MAX_TEXT_BYTES as u64
    } else {
        MAX_SOURCE_FILE_BYTES
    };
    if size > size_limit {
        return Err(if extension == "pdf" {
            "PDF 模组来源不能超过 200 MiB".to_string()
        } else if matches!(extension, "txt" | "md" | "markdown") {
            "模组文本不能超过 2500 万字节".to_string()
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

#[cfg(test)]
mod tests {
    use super::*;
    fn keyed(status: ParserCancelStatus) -> CancelReceipt {
        CancelReceipt::Keyed { status }
    }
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
        assert!(validate_module_source_size(MAX_SOURCE_FILE_BYTES, "docx").is_ok());
        assert_eq!(
            validate_module_source_size(MAX_SOURCE_FILE_BYTES + 1, "docx").unwrap_err(),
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
        let permit = gate.try_acquire("first").unwrap();
        assert!(gate.try_acquire("second").is_err());
        drop(permit);
        assert!(gate.try_acquire("second").is_ok());
    }

    #[test]
    fn parser_cancellation_is_keyed_and_survives_an_early_request() {
        let gate = ModuleParserExecutionGate::default();
        gate.request_cancel(Some("early")).unwrap();
        assert!(gate.try_acquire("early").is_err());
        let permit = gate.try_acquire("active").unwrap();
        gate.request_cancel(Some("other")).unwrap();
        assert!(permit.cancellation.check().is_ok());
        gate.request_cancel(Some("active")).unwrap();
        assert!(permit.cancellation.check().is_err());
        drop(permit);
        assert!(gate.try_acquire("other").is_err());
        assert!(gate
            .try_acquire("fresh")
            .unwrap()
            .cancellation
            .check()
            .is_ok());
    }

    #[test]
    fn parser_pending_cancellations_are_bounded_and_consumed() {
        let gate = ModuleParserExecutionGate::default();
        for index in 0..MAX_PENDING_CANCELS + 1 {
            gate.request_cancel(Some(&format!("cancel-{index}")))
                .unwrap();
        }
        assert_eq!(
            gate.state.lock().unwrap().pending.len(),
            MAX_PENDING_CANCELS
        );
        assert!(gate.try_acquire("cancel-0").is_ok());
        assert!(gate.try_acquire("cancel-1").is_err());
        assert!(gate.try_acquire("cancel-1").is_ok());
        for invalid in ["", "bad\nrequest"] {
            assert!(gate.request_cancel(Some(invalid)).is_err());
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn early_cancellation_is_checked_during_process_registration() {
        let cancellation = ParserCancellation::default();
        cancellation.request();
        let job = Arc::new(Mutex::new(ParserJobObject { handle: None }));
        assert!(cancellation.register(&job).is_err());
        assert!(cancellation.job.lock().unwrap().is_some());
    }

    fn parser_request(provider: &str, model: &str) -> ModuleParseRequest {
        ModuleParseRequest {
            id: "parse-test".to_string(),
            action: "parse_module".to_string(),
            schema_version: None,
            enable_ai_adjudication: None,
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
            enable_ai_adjudication: None,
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
    fn structured_progress_is_validated_and_monotonic() {
        let mut state = ParserProgressState::default();
        let initial = serde_json::json!({ "type": "progress", "stage": "stage3", "message": "整理检定", "fraction": 0.6,
            "phase": "extract", "stageLabel": "检定", "stageIndex": 3, "stageTotal": 7,
            "batchCompleted": 1, "batchTotal": 2, "elapsedMs": 5000, "isHeartbeat": false });
        state.validate_and_track(&mut initial.clone()).unwrap();
        let mut heartbeat = initial.clone();
        heartbeat["stage"] = serde_json::json!("waiting");
        heartbeat["fraction"] = serde_json::json!(0.2);
        heartbeat["elapsedMs"] = serde_json::json!(1000);
        state.validate_and_track(&mut heartbeat).unwrap();
        assert_eq!(heartbeat["fraction"], 0.6);
        assert_eq!(heartbeat["elapsedMs"], 5000);
        assert_eq!(heartbeat["isHeartbeat"], true);
        let mut v2_tick = initial.clone();
        v2_tick["phase"] = serde_json::json!("heartbeat");
        state.validate_and_track(&mut v2_tick).unwrap();
        assert_eq!(v2_tick["isHeartbeat"], true);
        for (key, value) in [("fraction", serde_json::json!(2)), ("elapsedMs", serde_json::json!(-1)),
            ("batchCompleted", serde_json::json!(3)), ("stageTotal", serde_json::json!(1.5)),
            ("phase", Value::Null), ("isHeartbeat", serde_json::json!("true"))] {
            let mut invalid = initial.clone();
            invalid[key] = value;
            assert!(state.validate_and_track(&mut invalid).is_err(), "{key}");
        }
    }

    #[test]
    fn progress_history_is_coalesced_and_bounded_without_dropping_terminal() {
        let mut messages = Vec::new();
        for index in 0..230 {
            let progress = serde_json::json!({ "type": "progress", "stage": "extract", "message": index.to_string(), "elapsedMs": index });
            retain_parser_message(&mut messages, progress.clone());
            retain_parser_message(&mut messages, progress);
        }
        assert_eq!(messages.len(), 200);
        retain_parser_message(&mut messages, serde_json::json!({ "type": "result", "module": {} }));
        assert_eq!(messages.len(), 201);
        assert_eq!(messages.last().unwrap()["type"], "result");
    }

    #[test]
    fn source_preview_decodes_strict_utf8_and_utf16_without_replacement() {
        assert_eq!(
            decode_source_preview("原文😀".as_bytes()).unwrap(),
            "原文😀"
        );
        assert_eq!(
            decode_source_preview(b"\xef\xbb\xbfhello").unwrap(),
            "hello"
        );
        for little_endian in [false, true] {
            let mut bytes = if little_endian {
                vec![0xff, 0xfe]
            } else {
                vec![0xfe, 0xff]
            };
            for unit in "原文😀".encode_utf16() {
                bytes.extend(if little_endian {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }
            assert_eq!(decode_source_preview(&bytes).unwrap(), "原文😀");
        }
        assert_eq!(decode_source_preview(b"h\0e\0l\0l\0o\0").unwrap(), "hello");
        assert_eq!(decode_source_preview(b"\0h\0e\0l\0l\0o").unwrap(), "hello");
        assert!(decode_source_preview(b"\xef\xbb\xbf\xff").is_err());
        assert!(decode_source_preview(b"\xff\xfe\x00\xd8").is_err());
        assert!(decode_source_preview(b"\xfe\xff\x00").is_err());
        assert!(decode_source_preview(b"\x00\x01\x02\x03").is_err());
        assert!(decode_source_preview(b"\xff").is_err());
    }

    #[test]
    fn source_preview_decodes_gb18030_strictly() {
        assert_eq!(
            decode_source_preview(&[0xd6, 0xd0, 0xce, 0xc4]).unwrap(),
            "中文"
        );
        // GB18030 four-byte representation of U+1F600.
        assert_eq!(
            decode_source_preview(&[0x94, 0x39, 0xfc, 0x36]).unwrap(),
            "😀"
        );
        assert!(decode_source_preview(&[0x81]).is_err());
        assert!(decode_source_preview(&[0x81, 0x30, 0x81]).is_err());
    }

    #[test]
    fn gb18030_picker_preview_retains_the_authorized_source_and_raw_digest() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("scenario.txt");
        let bytes = [0xd6, 0xd0, 0xce, 0xc4, 0x94, 0x39, 0xfc, 0x36];
        std::fs::write(&path, bytes).unwrap();
        let authorized = AuthorizedModuleSources::default();
        let canonical = inspect_module_source(&path).unwrap();
        authorized.0.lock().unwrap().insert(canonical.clone());
        let preview = read_selected_module_source(&authorized, &path).unwrap();
        assert_eq!(preview.text.as_deref(), Some("中文😀"));
        assert_eq!(Path::new(&preview.path), canonical);
        let mut request = parser_request("codex", "");
        request.source_text = preview.text;
        request.source_name = Some("scenario.txt".into());
        assert_eq!(
            matching_preview_path(&authorized, &request).unwrap(),
            Some((canonical, format!("{:x}", Sha256::digest(bytes))))
        );
    }

    #[test]
    fn source_limits_count_unicode_scalars_and_keep_an_independent_byte_cap() {
        let text = "😀".repeat(MAX_TEXT_SCALARS);
        assert!(validate_source_text(&text).is_ok());
        assert!(validate_source_text(&(text + "😀")).is_err());
        assert!(validate_module_source_size(MAX_TEXT_BYTES as u64, "txt").is_ok());
        assert!(validate_module_source_size(MAX_TEXT_BYTES as u64 + 1, "txt").is_err());
        assert!(decode_source_preview(&vec![b'a'; MAX_TEXT_BYTES + 1]).is_err());
    }

    #[test]
    fn unchanged_authorized_preview_preserves_path_and_original_raw_digest_after_file_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("scenario.txt");
        std::fs::write(&path, b"\xff\xfeh\0i\0").unwrap();
        let authorized = AuthorizedModuleSources::default();
        let canonical = inspect_module_source(&path).unwrap();
        authorized.0.lock().unwrap().insert(canonical.clone());
        let preview = read_selected_module_source(&authorized, &path).unwrap();
        let mut request = parser_request("codex", "");
        request.source_text = preview.text;
        request.source_name = Some("scenario.txt".into());
        assert_eq!(
            matching_preview_path(&authorized, &request).unwrap(),
            Some((
                canonical.clone(),
                format!("{:x}", Sha256::digest(b"\xff\xfeh\0i\0"))
            ))
        );
        request.source_text = Some("edited".into());
        assert!(matching_preview_path(&authorized, &request)
            .unwrap()
            .is_none());
        request.source_text = Some("hi".into());
        std::fs::write(&path, "changed").unwrap();
        let matched = matching_preview_path(&authorized, &request)
            .unwrap()
            .unwrap();
        assert_eq!(matched.0, canonical);
        assert_eq!(
            matched.1,
            format!("{:x}", Sha256::digest(b"\xff\xfeh\0i\0"))
        );
        assert_ne!(matched.1, format!("{:x}", Sha256::digest(b"changed")));
        assert_eq!(matched.1.len(), 64);
        assert!(matched
            .1
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
    }
    #[test]
    fn blocked_stdin_child_fixture() {
        if std::env::var_os("COC_ROOM_PARSER_BLOCKED_STDIN_FIXTURE").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(unix)]
    #[test]
    fn stdin_eof_child_fixture() {
        if std::env::var_os("COC_ROOM_PARSER_STDIN_EOF_FIXTURE").is_some() {
            let mut bytes = Vec::new();
            std::io::stdin().read_to_end(&mut bytes).unwrap();
            assert_eq!(bytes, b"request\n");
        }
    }

    #[cfg(unix)]
    fn unix_fixture(
        name: &str,
        variable: &str,
    ) -> (
        tauri::async_runtime::Receiver<CommandEvent>,
        SidecarChildGuard,
    ) {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", name, "--nocapture"])
            .env(variable, "1")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let (receiver, child) = UnixSidecarChild::spawn_std(command).unwrap();
        (receiver, SidecarChildGuard::new(child).unwrap())
    }

    #[cfg(unix)]
    #[test]
    fn unix_registered_cancellation_interrupts_blocked_stdin() {
        let (mut receiver, mut child) = unix_fixture(
            "module_parse::tests::blocked_stdin_child_fixture",
            "COC_ROOM_PARSER_BLOCKED_STDIN_FIXTURE",
        );
        let cancellation = Arc::new(ParserCancellation::default());
        cancellation.register(&child.process).unwrap();
        let canceller = {
            let cancellation = Arc::clone(&cancellation);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                cancellation.request();
            })
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let started = std::time::Instant::now();
        runtime.block_on(async {
            assert!(child
                .write_with_deadline(
                    Zeroizing::new(vec![0; 8 * 1024 * 1024]),
                    Instant::now() + Duration::from_secs(10),
                    &cancellation
                )
                .await
                .is_err());
            while let Some(event) = tokio::time::timeout(Duration::from_secs(3), receiver.recv())
                .await
                .unwrap()
            {
                if matches!(event, CommandEvent::Terminated(_)) {
                    break;
                }
            }
        });
        canceller.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(4));
        assert!(child.process.0.lock().unwrap().is_none());
        cancellation.request(); // A late cancel must never signal a reaped PID.
    }

    #[cfg(unix)]
    #[test]
    fn unix_stdin_closes_after_payload_and_disarms_reaped_process() {
        let (mut receiver, mut child) = unix_fixture(
            "module_parse::tests::stdin_eof_child_fixture",
            "COC_ROOM_PARSER_STDIN_EOF_FIXTURE",
        );
        let cancellation = ParserCancellation::default();
        cancellation.register(&child.process).unwrap();
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(async {
                child
                    .write_with_deadline(
                        Zeroizing::new(b"request\n".to_vec()),
                        Instant::now() + Duration::from_secs(3),
                        &cancellation,
                    )
                    .await
                    .unwrap();
                loop {
                    match tokio::time::timeout(Duration::from_secs(3), receiver.recv())
                        .await
                        .unwrap()
                        .unwrap()
                    {
                        CommandEvent::Terminated(status) => {
                            assert_eq!(status.code, Some(0));
                            break;
                        }
                        CommandEvent::Error(error) => panic!("{error}"),
                        _ => {}
                    }
                }
            });
        assert!(child.process.0.lock().unwrap().is_none());
        child.disarm();
        cancellation.request();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cancelling_a_registered_job_unblocks_a_full_stdin_pipe_promptly() {
        use std::io::Write;
        let mut process = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "module_parse::tests::blocked_stdin_child_fixture",
                "--nocapture",
            ])
            .env("COC_ROOM_PARSER_BLOCKED_STDIN_FIXTURE", "1")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let job = match ParserJobObject::assign(process.id()) {
            Ok(job) => Arc::new(Mutex::new(job)),
            Err(error) => {
                let _ = process.kill();
                panic!("{error}");
            }
        };
        let cancellation = ParserCancellation::default();
        cancellation.register(&job).unwrap();
        let mut stdin = process.stdin.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let result = stdin.write_all(&vec![0; 8 * 1024 * 1024]);
            sender.send(result).unwrap();
        });
        assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
        let started = std::time::Instant::now();
        cancellation.request();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "cancel must not wait for stdin"
        );
        assert!(receiver
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .is_err());
        writer.join().unwrap();
        assert!(!process.wait().unwrap().success());
    }
    #[test]
    fn source_preview_bomless_utf16_matches_python_cjk_structural_fallback() {
        for text in [
            "# 雾中车站",
            "# 一路迷雾与车站\n一列深夜抵达的列车\n一次调查员的会面",
            "中文 1原文",
            "中文 原文",
            "中文1原文",
            "中文:原文",
            "中文\n原文",
            "中文\r\n原文",
            "一一 1原文",
            "一一\n原文",
        ] {
            for little_endian in [true, false] {
                let bytes = text
                    .encode_utf16()
                    .flat_map(|unit| {
                        if little_endian {
                            unit.to_le_bytes()
                        } else {
                            unit.to_be_bytes()
                        }
                    })
                    .collect::<Vec<_>>();
                assert_eq!(decode_source_preview(&bytes).unwrap(), text);
            }
        }
        assert!(validate_source_text("inline\u{0001}control").is_ok());
        assert!(decode_source_preview(b"\xef\xbb\xbftext\0").is_err());
        // Both byte orders decode and contain two ASCII letters. Their
        // structural evidence ties, so do not silently choose either text.
        assert!(decode_source_preview(b"A\0A\0\0A\0A")
            .unwrap_err()
            .contains("字节顺序"));
        for bytes in [
            b"A\0A\0\x85\0".as_slice(), // C1 control
            b"A\0A\0\x7f\0".as_slice(), // DEL
            b"A\0A\0\0\xd8".as_slice(), // lone surrogate
            b"A\0A\0x".as_slice(),      // partial UTF-16 unit
        ] {
            assert!(decode_source_preview(bytes).is_err(), "{bytes:?}");
        }
    }

    #[test]
    fn bomless_utf16_accepts_one_aligned_ascii_unit_in_either_byte_order() {
        for text in ["中A😀", "中A𐀀"] {
            for bytes in [
                text.encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>(),
                text.encode_utf16()
                    .flat_map(u16::to_be_bytes)
                    .collect::<Vec<_>>(),
            ] {
                assert_eq!(decode_source_preview(&bytes).unwrap(), text);
            }
        }
        for (bytes, expected) in [
            (b"\x2d\x4e\x41\x00".as_slice(), "中A"),
            (b"\x4e\x2d\x00\x41".as_slice(), "中A"),
            (b"A\0".as_slice(), "A"),
            (b"\0A".as_slice(), "A"),
        ] {
            assert_eq!(decode_source_preview(bytes).unwrap(), expected);
        }
        let ambiguous_cjk = b"\x2d\x4e\x87\x65";
        assert_eq!(
            decode_source_preview(ambiguous_cjk).unwrap(),
            decode_gb18030(ambiguous_cjk).unwrap()
        );
        for bytes in [b"A\0\xfd\xff", b"\0A\xff\xfd", b"A\0\0N"] {
            assert!(decode_source_preview(bytes).is_err());
        }
    }

    #[test]
    fn legacy_cancel_preserves_idle_and_active_boolean_results() {
        let gate = ModuleParserExecutionGate::default();
        assert_eq!(
            gate.request_cancel(None).unwrap(),
            CancelReceipt::Legacy(false)
        );
        let _permit = gate.try_acquire("legacy-active").unwrap();
        assert_eq!(
            gate.request_cancel(None).unwrap(),
            CancelReceipt::Legacy(true)
        );
        assert_eq!(
            serde_json::to_value(CancelReceipt::Legacy(false)).unwrap(),
            serde_json::json!(false)
        );
        assert_eq!(
            serde_json::to_value(keyed(ParserCancelStatus::Cancelled)).unwrap(),
            serde_json::json!({"status":"cancelled"})
        );
    }
    #[test]
    fn keyed_cancel_between_permit_and_binding_is_recorded_and_prevents_spawn() {
        let gate = ModuleParserExecutionGate::default();
        let permit = gate.try_acquire("preparing").unwrap();
        assert_eq!(
            gate.request_cancel(Some("preparing")).unwrap(),
            keyed(ParserCancelStatus::Recorded)
        );
        assert!(gate
            .state
            .lock()
            .unwrap()
            .pending
            .iter()
            .any(|id| id == "preparing"));
        assert!(gate.check_phase(&permit, false).is_err());
        let mut registration_ran = false;
        assert!(gate
            .spawn_child(&permit, || {
                registration_ran = true;
                Ok(())
            })
            .is_err());
        assert!(!registration_ran);
        drop(permit);
        assert!(gate.try_acquire("preparing").is_ok());
    }

    #[test]
    fn keyed_cancel_acknowledges_a_bound_child_and_preserves_the_stdin_checkpoint() {
        let gate = ModuleParserExecutionGate::default();
        let permit = gate.try_acquire("bound").unwrap();
        assert!(gate.check_phase(&permit, false).is_ok());
        assert!(gate.check_phase(&permit, true).is_err());
        gate.spawn_child(&permit, || Ok(())).unwrap();
        assert!(gate.check_phase(&permit, true).is_ok());
        assert_eq!(
            gate.request_cancel(Some("bound")).unwrap(),
            keyed(ParserCancelStatus::Cancelled)
        );
        assert!(gate.check_phase(&permit, true).is_err());
        assert!(gate.state.lock().unwrap().pending.is_empty());
    }

    #[test]
    fn cancellation_and_spawn_registration_use_one_atomic_checkpoint() {
        // Parse and both PDF preview actions share this same native launcher.
        for request_id in ["parse_module", "render_pdf_pages", "inspect_pdf_pages"] {
            let gate = ModuleParserExecutionGate::default();
            let permit = gate.try_acquire(request_id).unwrap();
            std::thread::scope(|scope| {
                let (started_tx, started_rx) = std::sync::mpsc::channel();
                let canceller = gate
                    .spawn_child(&permit, || {
                        let gate_ref = &gate;
                        let canceller = scope.spawn(move || {
                            started_tx.send(()).unwrap();
                            gate_ref.request_cancel(Some(request_id)).unwrap()
                        });
                        started_rx.recv_timeout(Duration::from_secs(3)).unwrap();
                        assert!(matches!(
                            gate.state.try_lock(),
                            Err(std::sync::TryLockError::WouldBlock)
                        ));
                        Ok(canceller)
                    })
                    .unwrap();
                // Cancellation cannot return "recorded" after a native spawn:
                // it waits until registration, then observes a bound child.
                assert_eq!(
                    canceller.join().unwrap(),
                    keyed(ParserCancelStatus::Cancelled)
                );
            });
            assert!(gate.check_phase(&permit, true).is_err());
            assert!(gate.state.lock().unwrap().pending.is_empty());
        }
    }

    #[test]
    fn failed_spawn_or_binding_never_registers_a_child_or_keeps_the_gate_busy() {
        let gate = ModuleParserExecutionGate::default();
        let permit = gate.try_acquire("failed-spawn").unwrap();
        let failure = gate.spawn_child(&permit, || Err::<(), _>("spawn or binding failed".into()));
        assert_eq!(failure.unwrap_err(), "spawn or binding failed");
        assert!(gate.check_phase(&permit, false).is_ok());
        assert!(gate.check_phase(&permit, true).is_err());
        assert_eq!(
            gate.request_cancel(Some("failed-spawn")).unwrap(),
            keyed(ParserCancelStatus::Recorded)
        );
        drop(permit);
        assert!(gate.try_acquire("next-request").is_ok());
    }

    #[test]
    fn registered_parse_completion_and_keyed_cancel_have_one_winner() {
        let gate = ModuleParserExecutionGate::default();
        for cancel_first in [true, false] {
            let permit = gate.try_acquire("exit-race").unwrap();
            gate.spawn_child(&permit, || Ok(())).unwrap();
            if cancel_first {
                assert_eq!(
                    gate.request_cancel(Some("exit-race")).unwrap(),
                    keyed(ParserCancelStatus::Cancelled)
                );
                assert!(permit.finish(Ok(())).unwrap_err().contains("已按请求停止"));
            } else {
                assert_eq!(permit.finish(Ok(123)), Ok(123));
            }
            let late = gate.request_cancel(Some("exit-race")).unwrap();
            assert_eq!(
                serde_json::to_value(late).unwrap(),
                serde_json::json!({"status":"not_found"})
            );
            assert!(gate.state.lock().unwrap().pending.is_empty());
        }
    }

    #[test]
    fn simultaneous_parse_completion_and_cancel_agree_on_the_result() {
        let gate = ModuleParserExecutionGate::default();
        for _ in 0..32 {
            let permit = gate.try_acquire("racing").unwrap();
            gate.spawn_child(&permit, || Ok(())).unwrap();
            let start = std::sync::Barrier::new(2);
            std::thread::scope(|scope| {
                let cancel = scope.spawn(|| {
                    start.wait();
                    gate.request_cancel(Some("racing")).unwrap()
                });
                start.wait();
                let result = permit.finish(Ok(()));
                let receipt = cancel.join().unwrap();
                assert!(matches!(
                    (receipt, result),
                    (
                        CancelReceipt::Keyed {
                            status: ParserCancelStatus::Cancelled
                        },
                        Err(_)
                    ) | (
                        CancelReceipt::Keyed {
                            status: ParserCancelStatus::NotFound
                        },
                        Ok(())
                    )
                ));
            });
        }
    }
}
