#[cfg(unix)]
use crate::module_parse::{UnixSidecarChild as CommandChild, UnixSidecarProcess};
use keyring::Entry;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::State;
#[cfg(not(unix))]
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::{process::CommandEvent, ShellExt};
use tokio::time::{timeout_at, Instant};
use zeroize::Zeroizing;

#[cfg(target_os = "windows")]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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

const KEYRING_SERVICE: &str = "org.coc-room.desktop";
const KEYRING_ACCOUNT: &str = "deepseek-api-key";
const NPC_REPLY_TIMEOUT: Duration = Duration::from_secs(1800);
const SIDECAR_STDIN_TIMEOUT: Duration = Duration::from_secs(60);
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);
const MAX_NPC_REPLY_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_NPC_REPLY_STDOUT_BYTES: usize = 64 * 1024 * 1024;
const MAX_NPC_REPLY_STDERR_BYTES: usize = 1024 * 1024;
const MAX_CONCURRENT_NPC_REPLIES: usize = 16;
const MAX_PINS: usize = 64;
const MAX_PIN_CHARS: usize = 400_000;
const MAX_MESSAGES: usize = 200;
const MAX_MESSAGE_CHARS: usize = 100_000;
const MAX_CHARACTER_PROMPT_CHARS: usize = 100_000;
const MAX_CHARACTER_REQUEST_BYTES: usize = 8 * 1024 * 1024;
const MAX_TEXT_AI_HISTORY_IDS: usize = 256;

#[derive(Default)]
pub(crate) struct NpcReplyExecutionState {
    jobs: Mutex<TextAiJobs>,
}

#[derive(Default)]
struct TextAiJobs {
    active: HashMap<String, TextAiJob>,
    history: HashMap<String, TextAiOutcome>,
    history_order: VecDeque<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextAiOutcome {
    Cancelled,
    Finished,
}

struct TextAiJob {
    cancellation: Arc<AtomicBool>,
    bound: bool,
    #[cfg(unix)]
    process: Option<Arc<UnixSidecarProcess>>,
    #[cfg(target_os = "windows")]
    process_job: Option<Arc<Mutex<NpcParserJobObject>>>,
}

impl TextAiJobs {
    fn record_outcome(&mut self, request_id: &str, outcome: TextAiOutcome) {
        if self
            .history
            .insert(request_id.to_string(), outcome)
            .is_none()
        {
            self.history_order.push_back(request_id.to_string());
        }
        while self.history_order.len() > MAX_TEXT_AI_HISTORY_IDS {
            // Active cancellation intents must survive unrelated early cancels.
            let Some(index) = self
                .history_order
                .iter()
                .position(|id| !self.active.contains_key(id))
            else {
                break;
            };
            let id = self.history_order.remove(index).unwrap();
            self.history.remove(&id);
        }
    }
}

impl NpcReplyExecutionState {
    fn acquire(&self, request_id: &str) -> Result<NpcReplyPermit<'_>, String> {
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| "NPC 回复取消状态不可用".to_string())?;
        if jobs.history.get(request_id) == Some(&TextAiOutcome::Cancelled) {
            return Err("AI 文本任务已取消".to_string());
        }
        if jobs.active.len() >= MAX_CONCURRENT_NPC_REPLIES {
            return Err("NPC 自动回复并发已达到上限".to_string());
        }
        let cancellation = Arc::new(AtomicBool::new(false));
        if jobs.active.contains_key(request_id) {
            return Err("NPC 回复任务 ID 已在运行".to_string());
        }
        // An explicit new run may reuse a completed ID. Until then, its history
        // entry makes a late keyed cancel return not_found.
        jobs.history.remove(request_id);
        jobs.history_order.retain(|id| id != request_id);
        jobs.active.insert(
            request_id.to_string(),
            TextAiJob {
                cancellation: Arc::clone(&cancellation),
                bound: false,
                #[cfg(unix)]
                process: None,
                #[cfg(target_os = "windows")]
                process_job: None,
            },
        );
        drop(jobs);
        Ok(NpcReplyPermit {
            request_id: request_id.to_string(),
            cancellation,
            state: self,
        })
    }
}

struct NpcReplyPermit<'a> {
    request_id: String,
    cancellation: Arc<AtomicBool>,
    state: &'a NpcReplyExecutionState,
}

impl NpcReplyPermit<'_> {
    fn cancelled(&self) -> bool {
        self.cancellation.load(Ordering::Acquire)
    }

    fn with_registration<T>(
        &self,
        register: impl FnOnce(&mut TextAiJob) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut jobs = self
            .state
            .jobs
            .lock()
            .map_err(|_| "NPC 回复取消状态不可用".to_string())?;
        let job = jobs
            .active
            .get_mut(&self.request_id)
            .filter(|job| Arc::ptr_eq(&job.cancellation, &self.cancellation))
            .ok_or_else(|| "AI 文本任务已结束".to_string())?;
        if job.cancellation.load(Ordering::Acquire) {
            return Err("AI 文本任务已取消".to_string());
        }
        register(job)
    }

    fn spawn<T>(
        &self,
        spawn: impl FnOnce() -> Result<(T, CommandChild), String>,
    ) -> Result<(T, NpcSidecarChildGuard), String> {
        // Cancellation cannot observe a spawned child before its Job Object and
        // registry entry are ready to terminate the complete process tree.
        self.with_registration(|job| {
            let (receiver, child) = spawn()?;
            let child = NpcSidecarChildGuard::new(child)?;
            #[cfg(unix)]
            {
                job.process = Some(Arc::clone(&child.process));
            }
            #[cfg(target_os = "windows")]
            {
                job.process_job = Some(Arc::clone(&child.job));
            }
            job.bound = true;
            Ok((receiver, child))
        })
    }

    #[cfg(all(test, target_os = "windows"))]
    fn bind_process_job(&self, process_job: Arc<Mutex<NpcParserJobObject>>) -> Result<(), String> {
        self.with_registration(|job| {
            job.process_job = Some(process_job);
            job.bound = true;
            Ok(())
        })
    }

    fn finish<T>(&self, result: Result<T, String>) -> Result<T, String> {
        let mut jobs = self
            .state
            .jobs
            .lock()
            .map_err(|_| "NPC 回复取消状态不可用".to_string())?;
        self.unregister(&mut jobs);
        if self.cancelled() {
            Err("AI 文本任务已取消".to_string())
        } else {
            result
        }
    }

    fn unregister(&self, jobs: &mut TextAiJobs) {
        if jobs
            .active
            .get(&self.request_id)
            .is_some_and(|job| Arc::ptr_eq(&job.cancellation, &self.cancellation))
        {
            jobs.active.remove(&self.request_id);
            // Settlement is newer than an early cancel. Keep the latest finished
            // runs in history without refreshing repeated keyed cancel requests.
            jobs.history.remove(&self.request_id);
            jobs.history_order.retain(|id| id != &self.request_id);
            jobs.record_outcome(
                &self.request_id,
                if self.cancelled() {
                    TextAiOutcome::Cancelled
                } else {
                    TextAiOutcome::Finished
                },
            );
        }
    }
}

impl Drop for NpcReplyPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.state.jobs.lock() {
            self.unregister(&mut jobs);
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NpcReplyCharacter {
    characteristics: HashMap<String, i64>,
    skills: HashMap<String, i64>,
    hit_points: Option<i64>,
    sanity: Option<i64>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NpcReplyCard {
    id: String,
    name: String,
    description: String,
    player_description: Option<String>,
    role: String,
    motivations: Vec<String>,
    traits: Vec<String>,
    character: Option<NpcReplyCharacter>,
    // The host adapter deliberately sends no source positions to a dialogue model.
    source_refs: Vec<Value>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NpcReplyPin {
    id: String,
    title: String,
    content: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NpcReplyPanelMessage {
    id: String,
    role: String,
    content: String,
    sender_label: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NpcReplyRequest {
    id: String,
    action: String,
    provider: String,
    model: String,
    npc_card: NpcReplyCard,
    pins: Vec<NpcReplyPin>,
    messages: Vec<NpcReplyPanelMessage>,
}

#[derive(Serialize)]
struct SidecarNpcReplyRequest<'a> {
    id: &'a str,
    action: &'static str,
    provider: &'a str,
    model: &'a str,
    npc_card: &'a NpcReplyCard,
    pins: &'a [NpcReplyPin],
    messages: &'a [NpcReplyPanelMessage],
    api_key: Option<&'a str>,
    codex_executable: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CharacterDraftRequest {
    id: String,
    action: String,
    provider: String,
    model: String,
    prompt: String,
    player_name: String,
    owner_seat_id: String,
    completion_scope: Option<CharacterCompletionScope>,
    locked_characteristics: Option<HashMap<String, i64>>,
    random_mode: Option<bool>,
    era_hint: Option<String>,
    room_scenario_public_context: Option<CharacterPublicContext>,
    gender: Option<String>,
    weapon_ids: Option<Vec<String>>,
    task_action: Option<String>,
    action_input: Option<CharacterAssistInput>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterCompletionScope {
    identity: bool,
    characteristics: bool,
    occupation_and_skills: bool,
    weapons_and_gear: bool,
    backstory: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterPublicContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    module_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    module_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    module_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    era: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    public_intro: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    briefing_text: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum CharacterAssistInput {
    Backstory(CharacterBackstoryInput),
    Titles(CharacterTitlesInput),
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterBackstoryInput {
    field: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    character_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    occupation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_value: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterTitlesInput {
    module_title: String,
    public_ending: String,
    public_facts: Vec<String>,
    character_name: String,
    occupation: String,
    public_highlights: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarCharacterDraftRequest<'a> {
    id: &'a str,
    action: &'static str,
    provider: &'a str,
    model: &'a str,
    prompt: &'a str,
    player_name: &'a str,
    owner_seat_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    completion_scope: Option<&'a CharacterCompletionScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    locked_characteristics: Option<&'a HashMap<String, i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    random_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    era_hint: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_scenario_public_context: Option<&'a CharacterPublicContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gender: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weapon_ids: Option<&'a Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_action: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    action_input: Option<&'a CharacterAssistInput>,
    api_key: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NpcStatsDraftRequest {
    id: String,
    action: String,
    provider: String,
    model: String,
    npc_id: String,
    name: String,
    description: String,
    guidance: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarNpcStatsDraftRequest<'a> {
    id: &'a str,
    action: &'static str,
    provider: &'a str,
    model: &'a str,
    npc_id: &'a str,
    name: &'a str,
    description: &'a str,
    guidance: &'a str,
    api_key: Option<&'a str>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TextAiCancelResult {
    status: TextAiCancelStatus,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum TextAiCancelStatus {
    Recorded,
    Cancelled,
    #[serde(rename = "not_found")]
    NotFound,
}

#[tauri::command]
pub(crate) fn cancel_npc_reply(
    execution: State<'_, NpcReplyExecutionState>,
    request_id: String,
) -> Result<TextAiCancelResult, String> {
    cancel_text_ai_job(&execution, &request_id)
}

#[tauri::command]
pub(crate) fn cancel_character_draft(
    execution: State<'_, NpcReplyExecutionState>,
    request_id: String,
) -> Result<TextAiCancelResult, String> {
    cancel_text_ai_job(&execution, &request_id)
}

#[tauri::command]
pub(crate) fn cancel_npc_stats_draft(
    execution: State<'_, NpcReplyExecutionState>,
    request_id: String,
) -> Result<TextAiCancelResult, String> {
    cancel_text_ai_job(&execution, &request_id)
}

fn cancel_text_ai_job(
    execution: &NpcReplyExecutionState,
    request_id: &str,
) -> Result<TextAiCancelResult, String> {
    validate_request_id(request_id)?;
    let mut jobs = execution
        .jobs
        .lock()
        .map_err(|_| "NPC 回复取消状态不可用".to_string())?;
    if jobs.history.get(request_id) == Some(&TextAiOutcome::Finished) {
        return Ok(TextAiCancelResult {
            status: TextAiCancelStatus::NotFound,
        });
    }
    jobs.record_outcome(request_id, TextAiOutcome::Cancelled);
    let status = if let Some(job) = jobs.active.get(request_id) {
        job.cancellation.store(true, Ordering::Release);
        #[cfg(unix)]
        if let Some(process) = &job.process {
            process.terminate();
        }
        #[cfg(target_os = "windows")]
        if let Some(process_job) = &job.process_job {
            process_job
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .terminate();
        }
        if job.bound {
            TextAiCancelStatus::Cancelled
        } else {
            TextAiCancelStatus::Recorded
        }
    } else {
        TextAiCancelStatus::Recorded
    };
    Ok(TextAiCancelResult { status })
}

#[tauri::command]
pub(crate) async fn run_npc_reply(
    app: tauri::AppHandle,
    execution: State<'_, NpcReplyExecutionState>,
    request: NpcReplyRequest,
) -> Result<Vec<Value>, String> {
    validate_request(&request)?;
    let permit = execution.acquire(&request.id)?;
    let result = async {
        let deadline = Instant::now() + NPC_REPLY_TIMEOUT;

        let sidecar = app
            .shell()
            .sidecar("module-parser")
            .map_err(|_| "无法加载 NPC 回复 sidecar".to_string())?
            .set_raw_out(true);
        let (sidecar, codex_executable) =
            crate::codex_discovery::configure_shell_sidecar(&app, sidecar)?;
        require_codex_for_provider(&request.provider, codex_executable.is_some())?;
        let codex_executable_text = codex_executable
            .as_deref()
            .map(path_to_string)
            .transpose()?;
        let api_key = if request.provider == "deepseek" {
            Some(Zeroizing::new(
                Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
                    .map_err(|_| "无法访问 Windows Credential Manager".to_string())?
                    .get_password()
                    .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
            ))
        } else {
            None
        };

        let serialized = Zeroizing::new(
            serde_json::to_string(&SidecarNpcReplyRequest {
                id: &request.id,
                action: "generate_npc_reply",
                provider: &request.provider,
                model: &request.model,
                npc_card: &request.npc_card,
                pins: &request.pins,
                messages: &request.messages,
                api_key: api_key.as_deref().map(String::as_str),
                codex_executable: codex_executable_text.as_deref(),
            })
            .map_err(|_| "无法序列化 NPC 回复请求".to_string())?,
        );
        if serialized.len() > MAX_NPC_REPLY_REQUEST_BYTES {
            return Err("NPC 回复请求超过安全上限".to_string());
        }
        if permit.cancelled() {
            return Err("NPC 回复已取消".to_string());
        }

        let (mut receiver, mut child) = permit.spawn(|| {
            #[cfg(unix)]
            return CommandChild::spawn(sidecar)
                .map_err(|_| "无法启动 NPC 回复 sidecar".to_string());
            #[cfg(not(unix))]
            sidecar
                .spawn()
                .map_err(|_| "无法启动 NPC 回复 sidecar".to_string())
        })?;
        let mut stdin_payload = Zeroizing::new(Vec::with_capacity(serialized.len() + 1));
        stdin_payload.extend_from_slice(serialized.as_bytes());
        stdin_payload.push(b'\n');
        if permit.cancelled() {
            return Err("NPC 回复已取消".to_string());
        }
        child
            .write_with_deadline(
                stdin_payload,
                deadline.min(Instant::now() + SIDECAR_STDIN_TIMEOUT),
                &permit,
            )
            .await?;
        drop(serialized);
        drop(api_key);

        let mut stdout = Vec::new();
        let mut stdout_cursor = 0;
        let mut messages = Vec::new();
        let mut stderr_bytes = 0usize;
        loop {
            if permit.cancelled() {
                return Err("NPC 回复已取消".to_string());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("NPC 回复超时，已终止执行器".to_string());
            }
            let poll_deadline = deadline.min(now + CANCEL_POLL_INTERVAL);
            let event = match timeout_at(poll_deadline, receiver.recv()).await {
                Ok(Some(event)) => event,
                Ok(None) => return Err("NPC 回复 sidecar 通信异常".to_string()),
                Err(_) => continue,
            };
            match event {
                CommandEvent::Stdout(bytes) => {
                    append_bytes_bounded(&mut stdout, &bytes, MAX_NPC_REPLY_STDOUT_BYTES)?;
                    for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, false)? {
                        validate_sidecar_message(&message, &request.id)?;
                        messages.push(message);
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    stderr_bytes = stderr_bytes
                        .checked_add(bytes.len())
                        .filter(|size| *size <= MAX_NPC_REPLY_STDERR_BYTES)
                        .ok_or_else(|| "NPC 回复 sidecar 错误输出超过安全上限".to_string())?;
                }
                CommandEvent::Error(_) => return Err("NPC 回复 sidecar 通信异常".to_string()),
                CommandEvent::Terminated(status) => {
                    child.disarm();
                    if status.code != Some(0) {
                        return Err(if stderr_bytes == 0 {
                            "NPC 回复 sidecar 异常退出"
                        } else {
                            "NPC 回复 sidecar 异常退出（stderr 已脱敏）"
                        }
                        .to_string());
                    }
                    break;
                }
                _ => return Err("NPC 回复 sidecar 返回了未知事件".to_string()),
            }
        }

        for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, true)? {
            validate_sidecar_message(&message, &request.id)?;
            messages.push(message);
        }
        if messages.len() != 1 {
            return Err("NPC 回复 sidecar 必须返回且只返回一个结果".to_string());
        }
        let message_type = messages[0].get("type").and_then(Value::as_str);
        if !matches!(message_type, Some("result" | "error")) {
            return Err("NPC 回复 sidecar 返回了非法消息类型".to_string());
        }
        Ok(messages)
    }
    .await;
    permit.finish(result)
}

#[tauri::command]
pub(crate) async fn run_character_draft(
    app: tauri::AppHandle,
    execution: State<'_, NpcReplyExecutionState>,
    request: CharacterDraftRequest,
) -> Result<Vec<Value>, String> {
    validate_character_draft_request(&request)?;
    let permit = execution.acquire(&request.id)?;
    let result = async {
        let deadline = Instant::now() + NPC_REPLY_TIMEOUT;
        // The discovered CLI is supplied through the child environment, never through
        // the webview's closed character task schema.
        let sidecar = app
            .shell()
            .sidecar("module-parser")
            .map_err(|_| "无法加载角色草稿 sidecar".to_string())?
            .set_raw_out(true);
        let (sidecar, codex_executable) =
            crate::codex_discovery::configure_shell_sidecar(&app, sidecar)?;
        require_codex_for_provider(&request.provider, codex_executable.is_some())?;
        let api_key = if request.provider == "deepseek" {
            Some(Zeroizing::new(
                Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
                    .map_err(|_| "无法访问 Windows Credential Manager".to_string())?
                    .get_password()
                    .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
            ))
        } else {
            None
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&SidecarCharacterDraftRequest {
                id: &request.id,
                action: "generate_character_draft",
                provider: &request.provider,
                model: &request.model,
                prompt: &request.prompt,
                player_name: &request.player_name,
                owner_seat_id: &request.owner_seat_id,
                completion_scope: request.completion_scope.as_ref(),
                locked_characteristics: request.locked_characteristics.as_ref(),
                random_mode: request.random_mode,
                era_hint: request.era_hint.as_deref(),
                room_scenario_public_context: request.room_scenario_public_context.as_ref(),
                gender: request.gender.as_deref(),
                weapon_ids: request.weapon_ids.as_ref(),
                task_action: request.task_action.as_deref(),
                action_input: request.action_input.as_ref(),
                api_key: api_key.as_deref().map(String::as_str),
            })
            .map_err(|_| "无法序列化角色草稿请求".to_string())?,
        );
        if serialized.len() > MAX_CHARACTER_REQUEST_BYTES {
            return Err("角色草稿请求超过安全上限".to_string());
        }
        if permit.cancelled() {
            return Err("角色草稿已取消".to_string());
        }

        let (mut receiver, mut child) = permit.spawn(|| {
            #[cfg(unix)]
            return CommandChild::spawn(sidecar)
                .map_err(|_| "无法启动角色草稿 sidecar".to_string());
            #[cfg(not(unix))]
            sidecar
                .spawn()
                .map_err(|_| "无法启动角色草稿 sidecar".to_string())
        })?;
        let mut stdin_payload = Zeroizing::new(Vec::with_capacity(serialized.len() + 1));
        stdin_payload.extend_from_slice(serialized.as_bytes());
        stdin_payload.push(b'\n');
        if permit.cancelled() {
            return Err("角色草稿已取消".to_string());
        }
        child
            .write_with_deadline(
                stdin_payload,
                deadline.min(Instant::now() + SIDECAR_STDIN_TIMEOUT),
                &permit,
            )
            .await?;
        drop(serialized);
        drop(api_key);

        let mut stdout = Vec::new();
        let mut stdout_cursor = 0;
        let mut messages = Vec::new();
        let mut stderr_bytes = 0usize;
        loop {
            if permit.cancelled() {
                return Err("角色草稿已取消".to_string());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("角色草稿超时，已终止执行器".to_string());
            }
            let poll_deadline = deadline.min(now + CANCEL_POLL_INTERVAL);
            let event = match timeout_at(poll_deadline, receiver.recv()).await {
                Ok(Some(event)) => event,
                Ok(None) => return Err("角色草稿 sidecar 通信异常".to_string()),
                Err(_) => continue,
            };
            match event {
                CommandEvent::Stdout(bytes) => {
                    append_bytes_bounded(&mut stdout, &bytes, MAX_NPC_REPLY_STDOUT_BYTES)?;
                    for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, false)? {
                        validate_sidecar_message(&message, &request.id)?;
                        messages.push(message);
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    stderr_bytes = stderr_bytes
                        .checked_add(bytes.len())
                        .filter(|size| *size <= MAX_NPC_REPLY_STDERR_BYTES)
                        .ok_or_else(|| "角色草稿 sidecar 错误输出超过安全上限".to_string())?;
                }
                CommandEvent::Error(_) => return Err("角色草稿 sidecar 通信异常".to_string()),
                CommandEvent::Terminated(status) => {
                    child.disarm();
                    if status.code != Some(0) {
                        return Err(if stderr_bytes == 0 {
                            "角色草稿 sidecar 异常退出"
                        } else {
                            "角色草稿 sidecar 异常退出（stderr 已脱敏）"
                        }
                        .to_string());
                    }
                    break;
                }
                _ => return Err("角色草稿 sidecar 返回了未知事件".to_string()),
            }
        }
        for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, true)? {
            validate_sidecar_message(&message, &request.id)?;
            messages.push(message);
        }
        if messages.len() != 1 {
            return Err("角色草稿 sidecar 必须返回且只返回一个结果".to_string());
        }
        let message_type = messages[0].get("type").and_then(Value::as_str);
        if !matches!(message_type, Some("result" | "error")) {
            return Err("角色草稿 sidecar 返回了非法消息类型".to_string());
        }
        Ok(messages)
    }
    .await;
    permit.finish(result)
}

#[tauri::command]
pub(crate) async fn run_npc_stats_draft(
    app: tauri::AppHandle,
    execution: State<'_, NpcReplyExecutionState>,
    request: NpcStatsDraftRequest,
) -> Result<Vec<Value>, String> {
    validate_npc_stats_draft_request(&request)?;
    let permit = execution.acquire(&request.id)?;
    let result = async {
        let deadline = Instant::now() + NPC_REPLY_TIMEOUT;
        let api_key = if request.provider == "deepseek" {
            Some(Zeroizing::new(
                Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
                    .map_err(|_| "无法访问 Windows Credential Manager".to_string())?
                    .get_password()
                    .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
            ))
        } else {
            None
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&SidecarNpcStatsDraftRequest {
                id: &request.id,
                action: "generate_npc_stats_draft",
                provider: &request.provider,
                model: &request.model,
                npc_id: &request.npc_id,
                name: &request.name,
                description: &request.description,
                guidance: &request.guidance,
                api_key: api_key.as_deref().map(String::as_str),
            })
            .map_err(|_| "无法序列化 NPC 属性草稿请求".to_string())?,
        );
        drop(api_key);
        run_text_preparation_sidecar(
            app,
            &request.id,
            &request.provider,
            &permit,
            serialized,
            deadline,
        )
        .await
    }
    .await;
    permit.finish(result)
}

async fn run_text_preparation_sidecar(
    app: tauri::AppHandle,
    request_id: &str,
    provider: &str,
    permit: &NpcReplyPermit<'_>,
    serialized: Zeroizing<String>,
    deadline: Instant,
) -> Result<Vec<Value>, String> {
    if serialized.len() > MAX_NPC_REPLY_REQUEST_BYTES {
        return Err("AI 文本任务请求超过安全上限".to_string());
    }
    if permit.cancelled() {
        return Err("AI 文本任务已取消".to_string());
    }

    let sidecar = app
        .shell()
        .sidecar("module-parser")
        .map_err(|_| "无法加载 AI 文本任务 sidecar".to_string())?
        .set_raw_out(true);
    let (sidecar, codex_executable) =
        crate::codex_discovery::configure_shell_sidecar(&app, sidecar)?;
    require_codex_for_provider(provider, codex_executable.is_some())?;
    let (mut receiver, mut child) = permit.spawn(|| {
        #[cfg(unix)]
        return CommandChild::spawn(sidecar)
            .map_err(|_| "无法启动 AI 文本任务 sidecar".to_string());
        #[cfg(not(unix))]
        sidecar
            .spawn()
            .map_err(|_| "无法启动 AI 文本任务 sidecar".to_string())
    })?;
    let mut stdin_payload = Zeroizing::new(Vec::with_capacity(serialized.len() + 1));
    stdin_payload.extend_from_slice(serialized.as_bytes());
    stdin_payload.push(b'\n');
    if permit.cancelled() {
        return Err("AI 文本任务已取消".to_string());
    }
    child
        .write_with_deadline(
            stdin_payload,
            deadline.min(Instant::now() + SIDECAR_STDIN_TIMEOUT),
            permit,
        )
        .await?;
    drop(serialized);

    let mut stdout = Vec::new();
    let mut stdout_cursor = 0;
    let mut messages = Vec::new();
    let mut stderr_bytes = 0usize;
    loop {
        if permit.cancelled() {
            return Err("AI 文本任务已取消".to_string());
        }
        let now = Instant::now();
        if now >= deadline {
            return Err("AI 文本任务超时，已终止执行器".to_string());
        }
        let poll_deadline = deadline.min(now + CANCEL_POLL_INTERVAL);
        let event = match timeout_at(poll_deadline, receiver.recv()).await {
            Ok(Some(event)) => event,
            Ok(None) => return Err("AI 文本任务 sidecar 通信异常".to_string()),
            Err(_) => continue,
        };
        match event {
            CommandEvent::Stdout(bytes) => {
                append_bytes_bounded(&mut stdout, &bytes, MAX_NPC_REPLY_STDOUT_BYTES)?;
                for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, false)? {
                    validate_sidecar_message(&message, request_id)?;
                    messages.push(message);
                }
            }
            CommandEvent::Stderr(bytes) => {
                stderr_bytes = stderr_bytes
                    .checked_add(bytes.len())
                    .filter(|size| *size <= MAX_NPC_REPLY_STDERR_BYTES)
                    .ok_or_else(|| "AI 文本任务 sidecar 错误输出超过安全上限".to_string())?;
            }
            CommandEvent::Error(_) => return Err("AI 文本任务 sidecar 通信异常".to_string()),
            CommandEvent::Terminated(status) => {
                child.disarm();
                if status.code != Some(0) {
                    return Err(if stderr_bytes == 0 {
                        "AI 文本任务 sidecar 异常退出"
                    } else {
                        "AI 文本任务 sidecar 异常退出（stderr 已脱敏）"
                    }
                    .to_string());
                }
                break;
            }
            _ => return Err("AI 文本任务 sidecar 返回了未知事件".to_string()),
        }
    }
    for message in parse_jsonl_messages(&stdout, &mut stdout_cursor, true)? {
        validate_sidecar_message(&message, request_id)?;
        messages.push(message);
    }
    if messages.len() != 1 {
        return Err("AI 文本任务 sidecar 必须返回且只返回一个结果".to_string());
    }
    let message_type = messages[0].get("type").and_then(Value::as_str);
    if !matches!(message_type, Some("result" | "error")) {
        return Err("AI 文本任务 sidecar 返回了非法消息类型".to_string());
    }
    Ok(messages)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct KeeperGuideRequest {
    id: String,
    provider: String,
    model: String,
    digest: String,
}

#[derive(Serialize)]
struct SidecarKeeperGuideRequest<'a> {
    id: &'a str,
    action: &'static str,
    provider: &'a str,
    model: &'a str,
    digest: &'a str,
    api_key: Option<&'a str>,
}

fn validate_keeper_guide_request(request: &KeeperGuideRequest) -> Result<(), String> {
    validate_request_id(&request.id)?;
    if !matches!(request.provider.as_str(), "codex" | "deepseek") {
        return Err("不支持的备团引导提供者".to_string());
    }
    if request.model.len() > 100
        || !request
            .model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c))
    {
        return Err("备团引导模型名称无效".to_string());
    }
    validate_text(&request.digest, 1, 300_000, "备团资料")?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn run_keeper_guide(
    app: tauri::AppHandle,
    execution: State<'_, NpcReplyExecutionState>,
    request: KeeperGuideRequest,
) -> Result<Vec<Value>, String> {
    validate_keeper_guide_request(&request)?;
    let permit = execution.acquire(&request.id)?;
    let result = async {
        let api_key = if request.provider == "deepseek" {
            Some(Zeroizing::new(
                Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
                    .map_err(|_| "无法访问 Windows Credential Manager".to_string())?
                    .get_password()
                    .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
            ))
        } else {
            None
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&SidecarKeeperGuideRequest {
                id: &request.id,
                action: "generate_keeper_guide",
                provider: &request.provider,
                model: &request.model,
                digest: &request.digest,
                api_key: api_key.as_deref().map(String::as_str),
            })
            .map_err(|_| "无法序列化备团引导请求".to_string())?,
        );
        drop(api_key);
        run_text_preparation_sidecar(
            app,
            &request.id,
            &request.provider,
            &permit,
            serialized,
            Instant::now() + NPC_REPLY_TIMEOUT,
        )
        .await
    }
    .await;
    permit.finish(result)
}

#[tauri::command]
pub(crate) fn cancel_keeper_guide(
    execution: State<'_, NpcReplyExecutionState>,
    request_id: String,
) -> Result<TextAiCancelResult, String> {
    cancel_text_ai_job(&execution, &request_id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct KeeperTurnRequest {
    id: String,
    provider: String,
    model: String,
    context: String,
}

#[derive(Serialize)]
struct SidecarKeeperTurnRequest<'a> {
    id: &'a str,
    action: &'static str,
    provider: &'a str,
    model: &'a str,
    context: &'a str,
    api_key: Option<&'a str>,
}

// Validate the serialized native request with the shared wire artifact. This
// evaluator supports only this checked schema vocabulary; unsupported assertions
// reject the contract instead of silently weakening request validation.
fn keeper_turn_contract() -> Result<&'static Value, String> {
    static CONTRACT: std::sync::OnceLock<Result<Value, String>> = std::sync::OnceLock::new();
    CONTRACT
        .get_or_init(|| {
            let schema: Value =
                serde_json::from_str(include_str!("../../src/ai/keeper-turn-contract.json"))
                    .map_err(|_| "主持回合合约不是 JSON".to_string())?;
            if !keeper_schema_supported(&schema) {
                return Err("主持回合合约含不支持的约束".to_string());
            }
            Ok(schema)
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn keeper_schema_supported(schema: &Value) -> bool {
    if schema.is_boolean() {
        return true;
    }
    let Some(object) = schema.as_object() else {
        return false;
    };
    object.iter().all(|(key, value)| match key.as_str() {
        "$schema" | "title" | "description" | "$ref" | "type" | "const" | "enum" | "required"
        | "minLength" | "maxLength" | "minimum" | "maximum" | "minItems" | "maxItems" => true,
        "format" => value.as_str() == Some("uuid"),
        "pattern" => value.as_str().is_some_and(keeper_pattern_supported),
        "$defs" | "properties" => value
            .as_object()
            .is_some_and(|map| map.values().all(keeper_schema_supported)),
        "additionalProperties" | "unevaluatedProperties" | "items" | "not" | "contentSchema" => {
            keeper_schema_supported(value)
        }
        "allOf" | "oneOf" | "anyOf" | "prefixItems" => value
            .as_array()
            .is_some_and(|list| list.iter().all(keeper_schema_supported)),
        "contentMediaType" => value.as_str() == Some("application/json"),
        _ => false,
    })
}

fn keeper_pattern_supported(pattern: &str) -> bool {
    matches!(pattern, "\\S" | "\0" | "[^a-zA-Z0-9._-]" | "^[0-9a-f]{32}$"
        | "^[0-9]{1,2}[dD][0-9]{1,3}$"
        | "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$")
}

fn keeper_pattern_matches(pattern: &str, text: &str) -> bool {
    match pattern {
        // JSON Schema patterns use ECMAScript whitespace, which differs from
        // Rust's Unicode White_Space for U+0085 and U+FEFF.
        "\\S" => text.chars().any(|c| !matches!(c,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
            | '\u{205f}' | '\u{3000}' | '\u{feff}')),
        "\0" => text.contains('\0'),
        "[^a-zA-Z0-9._-]" => text.chars().any(|c| !c.is_ascii_alphanumeric() && !"._-".contains(c)),
        "^[0-9a-f]{32}$" => text.len() == 32 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "^[0-9]{1,2}[dD][0-9]{1,3}$" => {
            let parts: Vec<_> = text.split(['d', 'D']).collect();
            parts.len() == 2 && (1..=2).contains(&parts[0].len()) && (1..=3).contains(&parts[1].len())
                && parts.iter().all(|part| part.bytes().all(|b| b.is_ascii_digit()))
        }
        "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$" => {
            validate_request_id(text).is_ok() && (b'1'..=b'8').contains(&text.as_bytes()[14])
                && b"89aAbB".contains(&text.as_bytes()[19])
        }
        _ => false,
    }
}

fn keeper_type_matches(value: &Value, kind: &str) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "integer" => value.is_i64() || value.is_u64(),
        _ => false,
    }
}

// Returns evaluated object keys so unevaluatedProperties closes operation unions
// without rejecting their shared allOf hearing fields.
fn keeper_schema_keys(root: &Value, schema: &Value, value: &Value) -> Option<Vec<String>> {
    if let Some(allowed) = schema.as_bool() {
        return allowed.then(Vec::new);
    }
    let mut evaluated = Vec::new();
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        evaluated.extend(keeper_schema_keys(
            root,
            root.pointer(reference.strip_prefix('#')?)?,
            value,
        )?);
    }
    if let Some(kind) = schema.get("type") {
        let valid = match kind {
            Value::String(kind) => keeper_type_matches(value, kind),
            Value::Array(kinds) => kinds.iter().any(|kind| {
                kind.as_str()
                    .is_some_and(|kind| keeper_type_matches(value, kind))
            }),
            _ => false,
        };
        if !valid {
            return None;
        }
    }
    if schema
        .get("const")
        .is_some_and(|constant| value != constant)
        || schema
            .get("enum")
            .and_then(Value::as_array)
            .is_some_and(|choices| !choices.contains(value))
    {
        return None;
    }
    for keyword in ["allOf", "oneOf", "anyOf"] {
        if let Some(branches) = schema.get(keyword).and_then(Value::as_array) {
            let matches: Vec<_> = branches
                .iter()
                .filter_map(|branch| keeper_schema_keys(root, branch, value))
                .collect();
            if (keyword == "allOf" && matches.len() != branches.len())
                || (keyword == "oneOf" && matches.len() != 1)
                || (keyword == "anyOf" && matches.is_empty())
            {
                return None;
            }
            evaluated.extend(matches.into_iter().flatten());
        }
    }
    if schema
        .get("not")
        .is_some_and(|forbidden| keeper_schema_keys(root, forbidden, value).is_some())
    {
        return None;
    }
    if let Some(text) = value.as_str() {
        let length = text.chars().count() as u64;
        if schema
            .get("minLength")
            .and_then(Value::as_u64)
            .is_some_and(|min| length < min)
            || schema
                .get("maxLength")
                .and_then(Value::as_u64)
                .is_some_and(|max| length > max)
            || schema
                .get("pattern")
                .and_then(Value::as_str)
                .is_some_and(|pattern| !keeper_pattern_matches(pattern, text))
            || schema
                .get("format")
                .is_some_and(|_| validate_request_id(text).is_err())
        {
            return None;
        }
        if let Some(content) = schema.get("contentSchema") {
            let parsed: Value = serde_json::from_str(text).ok()?;
            keeper_schema_keys(root, content, &parsed)?;
        }
    }
    if let Some(number) = value.as_f64() {
        if schema
            .get("minimum")
            .and_then(Value::as_f64)
            .is_some_and(|min| number < min)
            || schema
                .get("maximum")
                .and_then(Value::as_f64)
                .is_some_and(|max| number > max)
        {
            return None;
        }
    }
    if let Some(list) = value.as_array() {
        let length = list.len() as u64;
        if schema
            .get("minItems")
            .and_then(Value::as_u64)
            .is_some_and(|min| length < min)
            || schema
                .get("maxItems")
                .and_then(Value::as_u64)
                .is_some_and(|max| length > max)
        {
            return None;
        }
        let prefix = schema.get("prefixItems").and_then(Value::as_array);
        for (index, item) in list.iter().enumerate() {
            if let Some(item_schema) = prefix
                .and_then(|prefix| prefix.get(index))
                .or_else(|| schema.get("items"))
            {
                keeper_schema_keys(root, item_schema, item)?;
            }
        }
    }
    if let Some(object) = value.as_object() {
        if schema
            .get("required")
            .and_then(Value::as_array)
            .is_some_and(|keys| {
                keys.iter()
                    .any(|key| key.as_str().is_none_or(|key| !object.contains_key(key)))
            })
        {
            return None;
        }
        let properties = schema.get("properties").and_then(Value::as_object);
        for (key, item) in object {
            if let Some(property) = properties.and_then(|properties| properties.get(key)) {
                keeper_schema_keys(root, property, item)?;
                evaluated.push(key.clone());
            } else if let Some(additional) = schema.get("additionalProperties") {
                keeper_schema_keys(root, additional, item)?;
                evaluated.push(key.clone());
            }
        }
        if schema.get("unevaluatedProperties") == Some(&Value::Bool(false))
            && object.keys().any(|key| !evaluated.contains(key))
        {
            return None;
        }
    }
    Some(evaluated)
}

fn validate_keeper_turn_request(request: &KeeperTurnRequest) -> Result<(), String> {
    let schema = keeper_turn_contract()?;
    let envelope = serde_json::json!({
        "id": request.id, "provider": request.provider,
        "model": request.model, "context": request.context,
    });
    keeper_schema_keys(schema, schema, &envelope)
        .map(|_| ())
        .ok_or_else(|| "主持上下文不符合回合合约".to_string())
}

#[cfg(test)]
fn validate_keeper_hybrid_context(value: &Value) -> Result<(), String> {
    let schema = keeper_turn_contract()?;
    keeper_schema_keys(schema, &schema["$defs"]["hybridContext"], value)
        .map(|_| ())
        .ok_or_else(|| "主持混合检索资料无效".to_string())
}

#[tauri::command]
pub(crate) async fn run_keeper_turn(
    app: tauri::AppHandle,
    execution: State<'_, NpcReplyExecutionState>,
    request: KeeperTurnRequest,
) -> Result<Vec<Value>, String> {
    validate_keeper_turn_request(&request)?;
    let permit = execution.acquire(&request.id)?;
    let result = async {
        let api_key = if request.provider == "deepseek" {
            Some(Zeroizing::new(
                Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
                    .map_err(|_| "无法访问 Windows Credential Manager".to_string())?
                    .get_password()
                    .map_err(|_| "尚未保存 DeepSeek API Key".to_string())?,
            ))
        } else {
            None
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&SidecarKeeperTurnRequest {
                id: &request.id,
                action: "generate_keeper_turn",
                provider: &request.provider,
                model: &request.model,
                context: &request.context,
                api_key: api_key.as_deref().map(String::as_str),
            })
            .map_err(|_| "无法序列化AI 主持回合请求".to_string())?,
        );
        drop(api_key);
        run_text_preparation_sidecar(
            app,
            &request.id,
            &request.provider,
            &permit,
            serialized,
            Instant::now() + NPC_REPLY_TIMEOUT,
        )
        .await
    }
    .await;
    permit.finish(result)
}

#[tauri::command]
pub(crate) fn cancel_keeper_turn(
    execution: State<'_, NpcReplyExecutionState>,
    request_id: String,
) -> Result<TextAiCancelResult, String> {
    cancel_text_ai_job(&execution, &request_id)
}

fn validate_npc_stats_draft_request(request: &NpcStatsDraftRequest) -> Result<(), String> {
    validate_request_id(&request.id)?;
    if request.action != "generate_npc_stats_draft" {
        return Err("不支持的 NPC 属性草稿操作".to_string());
    }
    if !matches!(request.provider.as_str(), "codex" | "deepseek") {
        return Err("不支持的 NPC 属性草稿提供者".to_string());
    }
    if request.model.len() > 100
        || !request
            .model
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err("NPC 属性草稿模型名称无效".to_string());
    }
    validate_identifier(&request.npc_id, "NPC ID")?;
    validate_text(&request.name, 1, 300, "NPC 名称")?;
    validate_text(&request.description, 0, 30_000, "NPC 描述")?;
    validate_text(&request.guidance, 0, 8_000, "NPC 补充要求")?;
    Ok(())
}

fn validate_character_draft_request(request: &CharacterDraftRequest) -> Result<(), String> {
    validate_request_id(&request.id)?;
    if request.action != "generate_character_draft" {
        return Err("不支持的角色草稿操作".to_string());
    }
    if !matches!(request.provider.as_str(), "codex" | "deepseek") {
        return Err("不支持的角色草稿提供者".to_string());
    }
    if request.model.len() > 100
        || !request
            .model
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err("角色草稿模型名称无效".to_string());
    }
    validate_text(
        &request.prompt,
        if request.task_action.is_some() || request.random_mode == Some(true) {
            0
        } else {
            1
        },
        MAX_CHARACTER_PROMPT_CHARS,
        "角色草稿描述",
    )?;
    validate_text(&request.player_name, 1, 160, "玩家名称")?;
    validate_identifier(&request.owner_seat_id, "角色归属席位")?;
    if let Some(scores) = &request.locked_characteristics {
        let keys = [
            "str", "con", "siz", "dex", "app", "int", "pow", "edu", "luck",
        ];
        if scores.len() != keys.len()
            || keys
                .iter()
                .any(|key| !matches!(scores.get(*key), Some(0..=100)))
        {
            return Err("锁定属性无效".to_string());
        }
    }
    if let Some(era) = &request.era_hint {
        if !matches!(era.as_str(), "1920s" | "modern") {
            return Err("角色年代无效".to_string());
        }
    }
    if let Some(gender) = &request.gender {
        validate_text(gender, 0, 160, "性别")?;
    }
    if let Some(ids) = &request.weapon_ids {
        if ids.len() > 500 {
            return Err("武器条目过多".to_string());
        }
        for id in ids {
            validate_text(id, 1, 160, "武器 ID")?;
        }
    }
    if let Some(context) = &request.room_scenario_public_context {
        for (text, minimum, maximum) in [
            (&context.module_id, 1, 128),
            (&context.module_revision, 1, 128),
            (&context.module_title, 0, 240),
            (&context.era, 0, 240),
            (&context.public_intro, 0, 8_000),
            (&context.briefing_text, 0, 8_000),
        ] {
            if let Some(text) = text {
                validate_text(text, minimum, maximum, "公开模组资料")?;
            }
        }
    }
    match (request.task_action.as_deref(), &request.action_input) {
        (None, None) => {}
        (Some("backstory-field"), Some(CharacterAssistInput::Backstory(input))) => {
            if ![
                "personalDescription",
                "ideologyAndBeliefs",
                "significantPeople",
                "meaningfulLocations",
                "treasuredPossessions",
                "traits",
                "injuriesAndScars",
                "phobiasAndManias",
                "arcaneTomesSpellsAndArtifacts",
                "encountersWithStrangeEntities",
            ]
            .contains(&input.field.as_str())
            {
                return Err("背景字段无效".to_string());
            }
            for (text, maximum) in [
                (&input.character_name, 160),
                (&input.occupation, 160),
                (&input.prompt, 20_000),
                (&input.current_value, 4_000),
            ] {
                if let Some(text) = text {
                    validate_text(text, 0, maximum, "背景公开资料")?;
                }
            }
        }
        (Some("session-titles"), Some(CharacterAssistInput::Titles(input))) => {
            validate_text(&input.module_title, 1, 240, "模组名称")?;
            validate_text(&input.public_ending, 0, 8_000, "公开结局")?;
            validate_text(&input.character_name, 0, 160, "角色名称")?;
            validate_text(&input.occupation, 0, 160, "职业")?;
            for list in [&input.public_facts, &input.public_highlights] {
                if list.len() > 100 {
                    return Err("公开事实条目过多".to_string());
                }
                for text in list {
                    validate_text(text, 1, 4_000, "公开事实")?;
                    if text.trim().is_empty() {
                        return Err("公开事实不能为空".to_string());
                    }
                }
            }
            if input.module_title.trim().is_empty()
                || input.public_ending.trim().is_empty()
                || input.character_name.trim().is_empty()
            {
                return Err("称号公开资料不能为空".to_string());
            }
        }
        _ => return Err("角色辅助操作与输入不匹配".to_string()),
    }
    if request.task_action.is_some()
        && (!request.prompt.is_empty()
            || request.completion_scope.is_some()
            || request.locked_characteristics.is_some()
            || request.random_mode.is_some()
            || request.era_hint.is_some()
            || request.room_scenario_public_context.is_some()
            || request.gender.is_some()
            || request.weapon_ids.is_some())
    {
        return Err("角色辅助只接受独立公开输入".to_string());
    }
    Ok(())
}

fn validate_request(request: &NpcReplyRequest) -> Result<(), String> {
    validate_request_id(&request.id)?;
    if request.action != "generate_npc_reply" {
        return Err("不支持的 NPC 回复操作".to_string());
    }
    if !matches!(request.provider.as_str(), "codex" | "deepseek") {
        return Err("不支持的 NPC 提供者".to_string());
    }
    if request.model.len() > 100
        || !request
            .model
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err("NPC 模型名称无效".to_string());
    }
    validate_identifier(&request.npc_card.id, "NPC ID")?;
    validate_text(&request.npc_card.name, 1, 300, "NPC 名称")?;
    validate_text(&request.npc_card.description, 0, 30_000, "NPC 描述")?;
    validate_optional_text(
        request.npc_card.player_description.as_deref(),
        20_000,
        "NPC 玩家描述",
    )?;
    validate_text(&request.npc_card.role, 0, 1_000, "NPC 身份")?;
    if !request.npc_card.source_refs.is_empty() {
        return Err("NPC 对话上下文不得包含原文位置".to_string());
    }
    if request.npc_card.motivations.len() > 100 || request.npc_card.traits.len() > 100 {
        return Err("NPC 设定列表超过安全上限".to_string());
    }
    if let Some(character) = &request.npc_card.character {
        if character
            .characteristics
            .values()
            .chain(character.skills.values())
            .any(|value| !(0..=999).contains(value))
            || character
                .hit_points
                .is_some_and(|value| !(0..=999).contains(&value))
            || character
                .sanity
                .is_some_and(|value| !(0..=999).contains(&value))
        {
            return Err("NPC 数值超出允许范围".to_string());
        }
    }

    if request.pins.len() > MAX_PINS {
        return Err("NPC 上下文挂载资料数量超过上限".to_string());
    }
    let mut pin_chars = 0usize;
    for pin in &request.pins {
        validate_identifier(&pin.id, "NPC 挂载资料 ID")?;
        validate_text(&pin.title, 1, 300, "NPC 挂载资料标题")?;
        validate_text(&pin.content, 1, 100_000, "NPC 挂载资料正文")?;
        pin_chars = pin_chars
            .checked_add(pin.title.chars().count() + pin.content.chars().count())
            .ok_or_else(|| "NPC 挂载资料超过安全上限".to_string())?;
    }
    if pin_chars > MAX_PIN_CHARS {
        return Err("NPC 挂载资料超过字符上限".to_string());
    }

    if request.messages.len() > MAX_MESSAGES {
        return Err("NPC 面板上下文消息数量超过上限".to_string());
    }
    let mut message_chars = 0usize;
    for message in &request.messages {
        validate_identifier(&message.id, "NPC 面板消息 ID")?;
        if !matches!(message.role.as_str(), "human" | "npc") {
            return Err("NPC 面板上下文只接受 human 或 npc 消息".to_string());
        }
        validate_text(&message.content, 1, MAX_MESSAGE_CHARS, "NPC 面板消息")?;
        validate_optional_text(message.sender_label.as_deref(), 200, "NPC 消息发送者")?;
        message_chars = message_chars
            .checked_add(message.content.chars().count())
            .ok_or_else(|| "NPC 消息上下文超过安全上限".to_string())?;
    }
    if message_chars > MAX_MESSAGE_CHARS {
        return Err("NPC 面板上下文超过字符上限".to_string());
    }
    Ok(())
}

fn validate_request_id(value: &str) -> Result<(), String> {
    let bytes = value.as_bytes();
    if bytes.len() != 36
        || ![8usize, 13, 18, 23]
            .iter()
            .all(|index| bytes[*index] == b'-')
        || bytes.iter().enumerate().any(|(index, byte)| {
            ![8usize, 13, 18, 23].contains(&index) && !byte.is_ascii_hexdigit()
        })
    {
        return Err("NPC 回复任务 ID 必须是 UUID".to_string());
    }
    Ok(())
}

fn validate_identifier(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphanumeric() || (index > 0 && b"._:-".contains(&byte))
        })
    {
        return Err(format!("{label} 无效"));
    }
    Ok(())
}

fn validate_text(value: &str, minimum: usize, maximum: usize, label: &str) -> Result<(), String> {
    let length = value.chars().count();
    if length < minimum || length > maximum || value.chars().any(|character| character == '\0') {
        return Err(format!("{label} 长度无效"));
    }
    Ok(())
}

fn validate_optional_text(value: Option<&str>, maximum: usize, label: &str) -> Result<(), String> {
    if let Some(value) = value {
        validate_text(value, 0, maximum, label)?;
    }
    Ok(())
}

fn require_codex_for_provider(provider: &str, available: bool) -> Result<(), String> {
    if provider == "codex" && !available {
        return Err("未找到 Codex CLI；请先安装 Codex 或 OpenAI VS Code 扩展".to_string());
    }
    Ok(())
}

fn path_to_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| "Codex 可执行文件路径不是有效 UTF-8".to_string())
}

fn append_bytes_bounded(buffer: &mut Vec<u8>, bytes: &[u8], limit: usize) -> Result<(), String> {
    let new_len = buffer
        .len()
        .checked_add(bytes.len())
        .filter(|length| *length <= limit)
        .ok_or_else(|| "NPC 回复 sidecar 输出超过安全上限".to_string())?;
    buffer.reserve(new_len.saturating_sub(buffer.len()));
    buffer.extend_from_slice(bytes);
    Ok(())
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
            .map_err(|_| "NPC 回复 sidecar 返回了非 UTF-8 输出".to_string())?
            .trim_end_matches('\r')
            .trim();
        *cursor = next_cursor;
        if !line.is_empty() {
            messages.push(
                serde_json::from_str::<Value>(line)
                    .map_err(|_| "NPC 回复 sidecar 返回了非法 JSONL".to_string())?,
            );
        }
    }
    Ok(messages)
}

fn validate_sidecar_message(message: &Value, request_id: &str) -> Result<(), String> {
    if message.get("request_id").and_then(Value::as_str) != Some(request_id) {
        return Err("NPC 回复 sidecar 返回了不匹配的任务 ID".to_string());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
struct NpcParserJobObject {
    handle: Option<OwnedHandle>,
}

#[cfg(target_os = "windows")]
impl NpcParserJobObject {
    fn assign(process_id: u32) -> Result<Self, String> {
        // SAFETY: all Win32 handles are null-checked and owned/closed on every path.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("无法创建 NPC 回复进程作业".to_string());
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
                return Err("无法配置 NPC 回复进程作业".to_string());
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, process_id);
            if process.is_null() {
                CloseHandle(job);
                return Err("无法打开 NPC 回复进程".to_string());
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return Err("无法隔离 NPC 回复进程树".to_string());
            }
            Ok(Self {
                handle: Some(OwnedHandle::from_raw_handle(job)),
            })
        }
    }

    fn terminate(&mut self) {
        if let Some(handle) = self.handle.take() {
            // SAFETY: handle is a live Job Object owned by this value.
            unsafe {
                TerminateJobObject(handle.as_raw_handle(), 1);
            }
            drop(handle);
        }
    }
}

struct NpcSidecarChildGuard {
    child: Option<CommandChild>,
    #[cfg(unix)]
    process: Arc<UnixSidecarProcess>,
    #[cfg(target_os = "windows")]
    job: Arc<Mutex<NpcParserJobObject>>,
}

impl NpcSidecarChildGuard {
    fn new(child: CommandChild) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        {
            let job = match NpcParserJobObject::assign(child.pid()) {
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
        permit: &NpcReplyPermit<'_>,
    ) -> Result<(), String> {
        let child = self
            .child
            .take()
            .ok_or_else(|| "NPC 回复 sidecar 不可用".to_string())?;
        let mut writer = tokio::task::spawn_blocking(move || {
            let mut child = child;
            let result = child
                .write(payload.as_slice())
                .map_err(|_| "无法写入 NPC 回复请求".to_string());
            drop(child); // The sidecar accepts exactly one stdin request.
            result
        });
        loop {
            if permit.cancelled() {
                self.kill();
                return Err("AI 文本任务已取消".into());
            }
            match timeout_at(
                deadline.min(Instant::now() + CANCEL_POLL_INTERVAL),
                &mut writer,
            )
            .await
            {
                Ok(Ok(result)) => return result,
                Ok(Err(_)) => {
                    self.kill();
                    return Err("NPC 回复写入任务异常".into());
                }
                Err(_) if Instant::now() >= deadline => {
                    self.kill();
                    return Err("NPC 回复请求写入超时".into());
                }
                Err(_) => {}
            }
        }
    }

    fn disarm(&mut self) {
        drop(self.child.take());
    }

    fn kill(&mut self) {
        #[cfg(unix)]
        self.process.terminate();
        #[cfg(target_os = "windows")]
        self.job
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .terminate();
        if let Some(child) = self.child.take() {
            let _ = child.kill();
        }
    }
}

impl Drop for NpcSidecarChildGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cancellation_id(index: usize) -> String {
        format!("00000000-0000-0000-0000-{index:012x}")
    }

    #[test]
    fn cancellation_before_registration_is_recorded_and_blocks_spawn() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        assert_eq!(
            serde_json::to_value(cancel_text_ai_job(&execution, &id).unwrap()).unwrap(),
            serde_json::json!({"status":"recorded"})
        );
        assert!(execution.acquire(&id).is_err());
        assert!(execution.jobs.lock().unwrap().active.is_empty());
    }

    #[test]
    fn cancellation_after_acquire_before_binding_is_recorded_and_blocks_spawn() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        assert_eq!(
            cancel_text_ai_job(&execution, &id).unwrap().status,
            TextAiCancelStatus::Recorded
        );
        assert!(permit
            .with_registration(|_| -> Result<(), String> { panic!("cancelled task spawned") })
            .is_err());
        drop(permit);
        assert!(execution.acquire(&id).is_err());
        assert!(execution.jobs.lock().unwrap().active.is_empty());
    }

    #[test]
    fn cancellation_and_registration_race_never_loses_intent() {
        for index in 0..64 {
            let execution = Arc::new(NpcReplyExecutionState::default());
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let id = cancellation_id(index);
            let canceller = {
                let execution = Arc::clone(&execution);
                let barrier = Arc::clone(&barrier);
                let id = id.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    cancel_text_ai_job(&execution, &id).unwrap();
                })
            };
            barrier.wait();
            let acquired = execution.acquire(&id);
            canceller.join().unwrap();
            if let Ok(permit) = acquired {
                assert!(permit.cancelled());
                assert!(permit
                    .with_registration(|_| -> Result<(), String> {
                        panic!("cancelled task spawned")
                    })
                    .is_err());
            }
        }
    }

    #[test]
    fn cancellation_tombstones_are_bounded_and_duplicates_do_not_evict() {
        let execution = NpcReplyExecutionState::default();
        for index in 0..MAX_TEXT_AI_HISTORY_IDS {
            cancel_text_ai_job(&execution, &cancellation_id(index)).unwrap();
        }
        for _ in 0..MAX_TEXT_AI_HISTORY_IDS {
            cancel_text_ai_job(&execution, &cancellation_id(0)).unwrap();
        }
        assert!(execution.acquire(&cancellation_id(0)).is_err());
        cancel_text_ai_job(&execution, &cancellation_id(MAX_TEXT_AI_HISTORY_IDS)).unwrap();
        let jobs = execution.jobs.lock().unwrap();
        assert_eq!(jobs.history.len(), MAX_TEXT_AI_HISTORY_IDS);
        assert_eq!(jobs.history_order.len(), MAX_TEXT_AI_HISTORY_IDS);
        assert!(!jobs.history.contains_key(&cancellation_id(0)));
        drop(jobs);
        assert!(execution.acquire(&cancellation_id(0)).is_ok());
    }

    #[test]
    fn invalid_cancellation_id_cannot_change_registry() {
        let execution = NpcReplyExecutionState::default();
        assert!(cancel_text_ai_job(&execution, &"x".repeat(100_000)).is_err());
        assert!(execution.jobs.lock().unwrap().history.is_empty());
    }

    #[test]
    fn registration_holds_the_registry_lock_until_binding_is_complete() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        let (start_tx, start_rx) = std::sync::mpsc::channel();
        let (attempt_tx, attempt_rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let execution_ref = &execution;
            let id_ref = &id;
            let canceller = scope.spawn(move || {
                start_rx.recv().unwrap();
                // The complete spawn/guard/binding callback is one critical section.
                assert!(execution_ref.jobs.try_lock().is_err());
                attempt_tx.send(()).unwrap();
                cancel_text_ai_job(execution_ref, id_ref).unwrap().status
            });
            permit
                .with_registration(|job| {
                    start_tx.send(()).unwrap();
                    attempt_rx.recv().unwrap();
                    assert!(!job.cancellation.load(Ordering::Acquire));
                    job.bound = true;
                    Ok(())
                })
                .unwrap();
            assert_eq!(canceller.join().unwrap(), TextAiCancelStatus::Cancelled);
        });
        assert_eq!(permit.finish(Ok(())), Err("AI 文本任务已取消".to_string()));
    }

    #[test]
    fn cancellation_winning_completion_overrides_success_and_sidecar_errors() {
        for result in [
            Ok(()),
            Err("sidecar exited nonzero".to_string()),
            Err("stdin failed".to_string()),
        ] {
            let execution = NpcReplyExecutionState::default();
            let id = cancellation_id(1);
            let permit = execution.acquire(&id).unwrap();
            std::thread::scope(|scope| {
                let canceller = scope.spawn(|| cancel_text_ai_job(&execution, &id).unwrap());
                canceller.join().unwrap();
                assert_eq!(permit.finish(result), Err("AI 文本任务已取消".to_string()));
            });
            assert!(execution.jobs.lock().unwrap().active.is_empty());
            assert!(execution.acquire(&id).is_err());
        }
    }

    #[test]
    fn completion_winning_cancellation_unregisters_before_not_found() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        std::thread::scope(|scope| {
            let completion = scope.spawn(|| permit.finish(Ok("result")));
            assert_eq!(completion.join().unwrap(), Ok("result"));
            assert_eq!(
                serde_json::to_value(cancel_text_ai_job(&execution, &id).unwrap()).unwrap(),
                serde_json::json!({"status":"not_found"})
            );
        });
        assert!(!permit.cancelled());
        assert!(execution.jobs.lock().unwrap().active.is_empty());
    }

    #[test]
    fn active_cancellation_survives_bounded_history_eviction() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(0);
        let permit = execution.acquire(&id).unwrap();
        cancel_text_ai_job(&execution, &id).unwrap();
        for index in 1..=MAX_TEXT_AI_HISTORY_IDS * 2 {
            cancel_text_ai_job(&execution, &cancellation_id(index)).unwrap();
        }
        let jobs = execution.jobs.lock().unwrap();
        assert_eq!(jobs.history.len(), MAX_TEXT_AI_HISTORY_IDS);
        assert!(jobs.history.get(&id) == Some(&TextAiOutcome::Cancelled));
        drop(jobs);
        assert!(permit.finish(Ok(())).is_err());
        assert!(execution.acquire(&id).is_err());
    }

    #[test]
    fn stale_permit_drop_preserves_a_reused_request_id() {
        for result in [Ok(()), Err("ordinary sidecar failure".to_string())] {
            let execution = NpcReplyExecutionState::default();
            let id = cancellation_id(0);
            let old = execution.acquire(&id).unwrap();
            assert_eq!(old.finish(result.clone()), result);
            assert_eq!(
                cancel_text_ai_job(&execution, &id).unwrap().status,
                TextAiCancelStatus::NotFound
            );
            let current = execution.acquire(&id).unwrap();
            drop(old);
            let jobs = execution.jobs.lock().unwrap();
            assert!(Arc::ptr_eq(
                &jobs.active.get(&id).unwrap().cancellation,
                &current.cancellation
            ));
            assert!(!jobs.history.contains_key(&id));
            assert!(!jobs.history_order.contains(&id));
            drop(jobs);
            assert!(execution.acquire(&id).is_err());
            cancel_text_ai_job(&execution, &id).unwrap();
            assert!(current.finish(Ok(())).is_err());
        }
    }

    #[cfg(target_os = "windows")]
    fn empty_process_job() -> Arc<Mutex<NpcParserJobObject>> {
        // SAFETY: the new non-null handle is immediately placed in OwnedHandle.
        let job = unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            assert!(!handle.is_null());
            NpcParserJobObject {
                handle: Some(OwnedHandle::from_raw_handle(handle)),
            }
        };
        Arc::new(Mutex::new(job))
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cancellation_before_job_binding_never_registers_the_job() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        let job = empty_process_job();
        assert_eq!(
            cancel_text_ai_job(&execution, &id).unwrap().status,
            TextAiCancelStatus::Recorded
        );
        assert!(permit.bind_process_job(Arc::clone(&job)).is_err());
        assert!(job.lock().unwrap().handle.is_some());
        assert_eq!(
            cancel_text_ai_job(&execution, &id).unwrap().status,
            TextAiCancelStatus::Recorded
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cancellation_after_job_binding_terminates_without_waiting_for_output() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        let job = empty_process_job();
        permit.bind_process_job(Arc::clone(&job)).unwrap();
        assert_eq!(
            cancel_text_ai_job(&execution, &id).unwrap().status,
            TextAiCancelStatus::Cancelled
        );
        assert!(permit.cancelled());
        assert!(job.lock().unwrap().handle.is_none());
    }

    #[test]
    fn blocked_stdin_child_fixture() {
        if std::env::var_os("COC_ROOM_TEXT_AI_BLOCKED_STDIN_FIXTURE").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_text_ai_registered_cancellation_interrupts_blocked_stdin() {
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        let (mut receiver, mut child) = permit
            .spawn(|| {
                let mut command = std::process::Command::new(std::env::current_exe().unwrap());
                command
                    .args([
                        "--exact",
                        "npc_reply::tests::blocked_stdin_child_fixture",
                        "--nocapture",
                    ])
                    .env("COC_ROOM_TEXT_AI_BLOCKED_STDIN_FIXTURE", "1")
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                CommandChild::spawn_std(command)
            })
            .unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let started = std::time::Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(100));
                assert_eq!(
                    cancel_text_ai_job(&execution, &id).unwrap().status,
                    TextAiCancelStatus::Cancelled
                );
            });
            runtime.block_on(async {
                assert!(child
                    .write_with_deadline(
                        Zeroizing::new(vec![0; 8 * 1024 * 1024]),
                        Instant::now() + Duration::from_secs(10),
                        &permit
                    )
                    .await
                    .is_err());
                loop {
                    match tokio::time::timeout(Duration::from_secs(3), receiver.recv())
                        .await
                        .unwrap()
                        .unwrap()
                    {
                        CommandEvent::Terminated(_) => break,
                        CommandEvent::Error(error) => panic!("{error}"),
                        _ => {}
                    }
                }
            });
        });
        assert!(started.elapsed() < Duration::from_secs(4));
        assert!(permit.finish(Ok(())).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cancellation_terminates_a_text_ai_process_with_blocked_stdin() {
        use std::{io::Write, os::windows::process::CommandExt, process::Stdio};
        let mut process = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "npc_reply::tests::blocked_stdin_child_fixture",
                "--nocapture",
            ])
            .env("COC_ROOM_TEXT_AI_BLOCKED_STDIN_FIXTURE", "1")
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let job = match NpcParserJobObject::assign(process.id()) {
            Ok(job) => Arc::new(Mutex::new(job)),
            Err(error) => {
                let _ = process.kill();
                panic!("{error}");
            }
        };
        let execution = NpcReplyExecutionState::default();
        let id = cancellation_id(1);
        let permit = execution.acquire(&id).unwrap();
        permit.bind_process_job(Arc::clone(&job)).unwrap();
        let mut stdin = process.stdin.take().unwrap();
        let (finished_tx, finished_rx) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let result = stdin.write_all(&vec![b'x'; 8 * 1024 * 1024]);
            let _ = finished_tx.send(result);
        });
        assert!(matches!(
            finished_rx.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        let started = std::time::Instant::now();
        assert_eq!(
            cancel_text_ai_job(&execution, &id).unwrap().status,
            TextAiCancelStatus::Cancelled
        );
        assert!(finished_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
        writer.join().unwrap();
        assert!(!process.wait().unwrap().success());
    }

    #[test]
    fn keeper_contract_closes_catalog_entries_and_actual_compact_tables() {
        let schema = keeper_turn_contract().unwrap();
        let catalog = &schema["$defs"]["retrieval"]["properties"]["catalog"];
        let entry = serde_json::json!({"kind":"scene","id":"one","name":"Door","summary":"Locked"});
        assert!(keeper_schema_keys(schema, catalog, &serde_json::json!([entry.clone()])).is_some());
        for invalid in [
            Value::Null,
            serde_json::json!(true),
            serde_json::json!("scene"),
            serde_json::json!({"kind":"scene","id":"one"}),
            serde_json::json!({"kind":"scene","id":"one","name":null}),
            serde_json::json!({"kind":"scene","id":"one","name":"Door","summary":null}),
            serde_json::json!({"kind":"scene","id":"one","name":"Door","api_key":"secret"}),
        ] {
            assert!(keeper_schema_keys(schema, catalog, &serde_json::json!([invalid])).is_none());
        }
        for packed in [
            serde_json::json!([{"columns":["kind","id","name"],"rows":[["scene","one","Door"]]}]),
            serde_json::json!([{"columns":["kind","id","name","summary"],"rows":[["scene","one","Door",null],["scene","two","Hall","Dark"]]}]),
        ] {
            assert!(keeper_schema_keys(schema, catalog, &packed).is_some());
            let typed_catalog = &schema["$defs"]["SoloKeeperTurnRequest"]["properties"]["context"]
                ["properties"]["retrieval"]["properties"]["catalog"];
            assert!(keeper_schema_keys(schema, typed_catalog, &packed).is_none());
        }
        for invalid in [
            serde_json::json!([{"columns":["kind","id","name"],"rows":[["scene","one",null]]}]),
            serde_json::json!([{"columns":["kind","id","name"],"rows":[["scene","one","Door","extra"]]}]),
            serde_json::json!([{"columns":["kind","id","name","summary"],"rows":[["scene","one","Door"]]}]),
            serde_json::json!([{"columns":["kind","id","name","summary"],"rows":[["scene","one","Door",7]]}]),
            serde_json::json!([{"columns":["kind","id","api_key"],"rows":[["scene","one","secret"]]}]),
            serde_json::json!([{"columns":["kind","id","name"],"rows":[]}]),
            serde_json::json!([{"columns":["kind","id","name"],"rows":[["scene","one","Door"]],"command":"run"}]),
        ] {
            assert!(keeper_schema_keys(schema, catalog, &invalid).is_none());
        }
    }

    #[test]
    fn keeper_contract_validates_nonempty_previous_output_and_nested_operations() {
        let schema = keeper_turn_contract().unwrap();
        let correction = &schema["$defs"]["correction"];
        for output in [
            serde_json::json!({"narration":"Door opens.","operations":[]}),
            serde_json::json!({"narration":"","operations":[{"kind":"fact","text":"Door opens.","heardBy":["seat-one"],"hearingBasis":{"eventId":"00000000-0000-4000-8000-000000000008","quote":"Open it."}}]}),
        ] {
            let value = serde_json::json!({"reason":"Repair operation.","previousOutput":output});
            assert!(keeper_schema_keys(schema, correction, &value).is_some());
        }
        for output in [
            serde_json::json!({}),
            serde_json::json!({"narration":" \t\n","operations":[]}),
            serde_json::json!({"narration":"Door opens.","operations":[],"command":"run"}),
            serde_json::json!({"narration":"Door opens.","operations":[{"kind":"fact","text":"   "}]}),
            serde_json::json!({"narration":"Door opens.","operations":[{"kind":"fact","text":"Open.","command":"run"}]}),
            serde_json::json!({"narration":"Door opens.","operations":[{"kind":"fact","text":"Open.","hearingBasis":{"eventId":"bad","quote":"Open."}}]}),
            serde_json::json!({"narration":"Door opens.","operations":[],"next":{"kind":"seat","tableSeatId":"one","quote":"Move?","command":"run"}}),
            serde_json::json!({"narration":"Door opens.","operations":[{"kind":"check","characterId":"one","skill":"Spot Hidden","difficulty":"impossible","reason":"Look."}]}),
        ] {
            let value = serde_json::json!({"reason":"Repair operation.","previousOutput":output});
            assert!(keeper_schema_keys(schema, correction, &value).is_none());
        }
        let max = schema["$defs"]["correction"]["properties"]["previousOutput"]["properties"]
            ["operations"]["maxItems"]
            .as_u64()
            .unwrap() as usize;
        for (count, accepted) in [(max, true), (max + 1, false)] {
            let value = serde_json::json!({"reason":"Repair operation.","previousOutput":{"narration":"","operations":vec![serde_json::json!({"kind":"npcRoll","authorizationId":"roll"});count]}});
            assert_eq!(
                keeper_schema_keys(schema, correction, &value).is_some(),
                accepted
            );
        }
        assert!(!keeper_schema_supported(
            &serde_json::json!({"pattern":"unsupported"})
        ));
        assert!(!keeper_schema_supported(
            &serde_json::json!({"unsupported":true})
        ));
        assert!(!keeper_pattern_matches("\\S", "\u{feff}"));
        assert!(keeper_pattern_matches("\\S", "\u{0085}"));
    }

    #[test]
    fn keeper_contract_uses_artifact_required_fields_limits_and_unicode_lengths() {
        let schema = keeper_turn_contract().unwrap();
        let mut model = schema["$defs"]["model"].clone();
        model["maxLength"] = serde_json::json!(2);
        assert!(keeper_schema_keys(schema, &model, &serde_json::json!("ab")).is_some());
        assert!(keeper_schema_keys(schema, &model, &serde_json::json!("abc")).is_none());
        let text = serde_json::json!({"type":"string","maxLength":2});
        assert!(keeper_schema_keys(schema, &text, &serde_json::json!("🦋🦋")).is_some());
        assert!(keeper_schema_keys(schema, &text, &serde_json::json!("🦋🦋🦋")).is_none());
        let required = serde_json::json!({"type":"object","additionalProperties":false,"required":["derived"],"properties":{"derived":{"type":"string"}}});
        assert!(
            keeper_schema_keys(schema, &required, &serde_json::json!({"derived":"yes"})).is_some()
        );
        assert!(keeper_schema_keys(schema, &required, &serde_json::json!({})).is_none());
        assert!(keeper_schema_keys(
            schema,
            &required,
            &serde_json::json!({"derived":"yes","extra":1})
        )
        .is_none());
    }

    #[test]
    fn keeper_v2_turns_forward_hybrid_and_weapon_state_without_loss() {
        // Mirrors the serialized V2 builder, including subsequent/correction
        // turns. The native boundary must not reject or rebuild story fields.
        for mode in [None, Some("compact"), Some("economy")] {
            for turn in 0..3 {
                let mut context = serde_json::json!({
                    "module": {}, "world": {"lastSequence": turn,
                        "investigators": [{"id":"investigator-one", "name":"林", "occupation":"记者",
                            "skills":[{"id":"skill-fighting-brawl", "name":"斗殴", "value":65}],
                            "allowedChecks":[{"skill":"斗殴", "target":65}],
                            "carriedWeapons": [{"instanceId":"weapon-unarmed", "name":"徒手格斗", "skillKey":"fighting-brawl",
                                "skillId":"skill-fighting-brawl", "skillTarget":65, "damage":"1d3", "ammo":null, "capacity":null, "malfunction":null}]}],
                        "weaponDamageReceipts": []},
                    "recentPublicEvents": [], "trigger": {"id":"turn", "kind":"continue"},
                    "retrieval": {"version":1, "mode":"scene-retrieval", "visibility":"keeper-only", "omittedRecentEvents":0,
                        "selectedSceneIds":[], "catalog":[], "evidence":[], "warnings":[], "record":[],
                        "hybridContext": {"version":1, "blueprintKey":"0123456789abcdef0123456789abcdef",
                            "query":{"queryText":format!("第{turn}回合，门外的脚步声"), "activeSceneId":"scene-one",
                                "activeLocationRefs":["location-one"], "coLocatedNpcIds":["npc-one"], "heldItemRefs":["crowbar"]}}}
                });
                if let Some(mode) = mode {
                    context["keeperInputMode"] = serde_json::json!(mode);
                }
                if turn == 2 {
                    context["correction"] = serde_json::json!({"reason":"使用当前武器绑定", "previousOutput":{"narration":"门外传来脚步声。", "operations":[]}});
                }
                let request: KeeperTurnRequest = serde_json::from_value(serde_json::json!({
                    "id":"00000000-0000-4000-8000-000000000008", "provider":"codex", "model":"", "context":context.to_string()
                })).unwrap();
                assert!(validate_keeper_turn_request(&request).is_ok());
                let forwarded = serde_json::to_value(SidecarKeeperTurnRequest {
                    id: &request.id,
                    action: "generate_keeper_turn",
                    provider: &request.provider,
                    model: &request.model,
                    context: &request.context,
                    api_key: None,
                })
                .unwrap();
                assert_eq!(forwarded["context"], request.context);
                assert_eq!(
                    serde_json::from_str::<Value>(forwarded["context"].as_str().unwrap()).unwrap(),
                    context
                );
            }
        }
    }

    #[test]
    fn hybrid_retrieval_rejects_unknown_fields_and_invalid_values() {
        let valid = serde_json::json!({"version":1,"blueprintKey":"0123456789abcdef0123456789abcdef","query":{"queryText":""}});
        assert!(validate_keeper_hybrid_context(&valid).is_ok());
        for (field, value) in [
            ("version", serde_json::json!(true)),
            ("version", serde_json::json!(1.0)),
            (
                "blueprintKey",
                serde_json::json!("ABCDEF0123456789abcdef0123456789ab"),
            ),
            ("blueprintKey", Value::Null),
            ("query", Value::Null),
            ("tools", serde_json::json!([])),
        ] {
            let mut candidate = valid.clone();
            candidate[field] = value;
            assert!(
                validate_keeper_hybrid_context(&candidate).is_err(),
                "{field}"
            );
        }
        for (field, value) in [
            ("queryText", Value::Null),
            ("queryText", serde_json::json!("x".repeat(120_001))),
            ("activeSceneId", Value::Null),
            ("activeSceneId", serde_json::json!("")),
            ("activeLocationRefs", serde_json::json!([""])),
            ("coLocatedNpcIds", serde_json::json!("npc-one")),
            ("heldItemRefs", serde_json::json!(vec!["item"; 1_001])),
            ("blueprint", serde_json::json!({})),
            ("api_key", serde_json::json!("forbidden")),
        ] {
            let mut candidate = valid.clone();
            candidate["query"][field] = value;
            assert!(
                validate_keeper_hybrid_context(&candidate).is_err(),
                "{field}"
            );
        }
        let mut missing = valid;
        missing["query"]
            .as_object_mut()
            .unwrap()
            .remove("queryText");
        assert!(validate_keeper_hybrid_context(&missing).is_err());
    }

    #[test]
    fn investigator_npc_pins_forward_persona_weapons_and_corrections_verbatim() {
        let mut request = request();
        request.npc_card.id = "table-investigator".to_string();
        let context = serde_json::json!({"actor": {"name":"林", "personality":{"traits":"急躁、嘴硬", "personalMotive":"寻找弟弟"},
            "carriedWeapons":[{"instanceId":"crowbar", "skillId":"fighting-brawl", "damage":"1d8+1d4"}]},
            "replyCorrection":{"reason":"只描述本席尝试"}});
        request.pins.push(NpcReplyPin {
            id: "known-table".to_string(),
            title: "本席人物、携带物与实际可见现场".to_string(),
            content: context.to_string(),
        });
        request.npc_card.role = "角".repeat(1_000);
        assert!(validate_request(&request).is_ok());
        let forwarded = serde_json::to_value(SidecarNpcReplyRequest {
            id: &request.id,
            action: "generate_npc_reply",
            provider: &request.provider,
            model: &request.model,
            npc_card: &request.npc_card,
            pins: &request.pins,
            messages: &request.messages,
            api_key: None,
            codex_executable: None,
        })
        .unwrap();
        assert_eq!(forwarded["pins"][0]["content"], context.to_string());
        request.npc_card.role.push('角');
        assert!(validate_request(&request).is_err());
        let mut unknown = forwarded;
        unknown.as_object_mut().unwrap().remove("api_key");
        unknown.as_object_mut().unwrap().remove("codex_executable");
        unknown["npc_card"]["provider_options"] = serde_json::json!({});
        assert!(serde_json::from_value::<NpcReplyRequest>(unknown).is_err());
    }

    #[test]
    fn keeper_turn_accepts_supported_input_modes_inside_context() {
        let context = serde_json::json!({"module":{},"world":{},"recentPublicEvents":[],"trigger":{"kind":"start"}});
        let request_json = serde_json::json!({"id":"00000000-0000-4000-8000-000000000008", "provider":"codex", "model":"", "context":context.to_string()});
        let mut request: KeeperTurnRequest = serde_json::from_value(request_json.clone()).unwrap();
        assert!(validate_keeper_turn_request(&request).is_ok());
        let mut compact = context.clone();
        for mode in ["compact", "economy"] {
            compact["keeperInputMode"] = serde_json::json!(mode);
            request.context = compact.to_string();
            assert!(validate_keeper_turn_request(&request).is_ok());
        }
        for invalid in [
            Value::Null,
            serde_json::json!(""),
            serde_json::json!("standard"),
            serde_json::json!("Compact"),
            serde_json::json!("compact "),
            serde_json::json!(1),
            serde_json::json!(true),
            serde_json::json!(["compact"]),
            serde_json::json!({}),
        ] {
            let mut candidate = context.clone();
            candidate["keeperInputMode"] = invalid;
            request.context = candidate.to_string();
            assert!(validate_keeper_turn_request(&request).is_err());
        }
        let mut misplaced = request_json;
        misplaced["keeperInputMode"] = serde_json::json!("compact");
        assert!(serde_json::from_value::<KeeperTurnRequest>(misplaced).is_err());
        compact["tools"] = serde_json::json!([]);
        request.context = compact.to_string();
        assert!(validate_keeper_turn_request(&request).is_err());
    }

    #[test]
    fn keeper_turn_accepts_closed_story_context_but_never_host_controls() {
        let valid = serde_json::json!({"id":"00000000-0000-4000-8000-000000000008", "provider":"codex", "model":"", "context":"{\"module\":{},\"world\":{},\"recentPublicEvents\":[],\"trigger\":{\"kind\":\"start\"}}"});
        let request: KeeperTurnRequest = serde_json::from_value(valid.clone()).unwrap();
        assert!(validate_keeper_turn_request(&request).is_ok());
        let mut multiplayer: KeeperTurnRequest = serde_json::from_value(valid.clone()).unwrap();
        multiplayer.context = serde_json::json!({"module":{},"world":{},"recentPublicEvents":[],"trigger":{"kind":"start"},"tableRole":{"seatId":"ai:keeper","displayName":"AI KP","mode":"multiplayer"}}).to_string();
        assert!(validate_keeper_turn_request(&multiplayer).is_ok());
        let mut scene: Value = serde_json::from_str(&multiplayer.context).unwrap();
        for field in ["roomId", "tableSeatId", "assignmentId", "agentId"] {
            scene["tableRole"][field] = serde_json::json!("sample");
        }
        multiplayer.context = scene.to_string();
        assert!(validate_keeper_turn_request(&multiplayer).is_ok());
        let mut invalid = scene.clone();
        invalid["tableRole"]["agentId"] = Value::Null;
        multiplayer.context = invalid.to_string();
        assert!(validate_keeper_turn_request(&multiplayer).is_err());
        scene["retrieval"] = serde_json::json!({"version":1,"mode":"scene-retrieval","visibility":"keeper-only","omittedRecentEvents":0,
            "selectedSceneIds":[],"catalog":[],"evidence":[],"warnings":[],"record":[]});
        multiplayer.context = scene.to_string();
        assert!(validate_keeper_turn_request(&multiplayer).is_ok());
        for (field, invalid) in [
            ("visibility", serde_json::json!("room")),
            ("tools", serde_json::json!([])),
            ("evidence", Value::Null),
            ("version", serde_json::json!(true)),
            ("version", serde_json::json!(1.0)),
            ("omittedRecentEvents", serde_json::json!(-1)),
            ("omittedRecentEvents", serde_json::json!(true)),
            ("omittedRecentEvents", serde_json::json!(0.5)),
            (
                "omittedRecentEvents",
                serde_json::json!(9_007_199_254_740_992u64),
            ),
            ("hybridContext", Value::Null),
        ] {
            let mut test = scene.clone();
            test["retrieval"][field] = invalid;
            multiplayer.context = test.to_string();
            assert!(validate_keeper_turn_request(&multiplayer).is_err());
        }
        multiplayer.context = scene.to_string();
        multiplayer.context = multiplayer.context.replace("multiplayer", "investigator");
        assert!(validate_keeper_turn_request(&multiplayer).is_err());
        for field in [
            "command",
            "source_path",
            "api_key",
            "tools",
            "action",
            "base_url",
        ] {
            let mut candidate = valid.clone();
            candidate[field] = serde_json::json!("forbidden");
            assert!(serde_json::from_value::<KeeperTurnRequest>(candidate).is_err());
        }
        let mut invalid_context = request;
        invalid_context.context = "{\"command\":\"cmd\"}".to_string();
        assert!(validate_keeper_turn_request(&invalid_context).is_err());
    }

    #[test]
    fn keeper_guide_accepts_only_bounded_text_and_fixed_provider_fields() {
        let valid = serde_json::json!({"id":"00000000-0000-4000-8000-000000000004", "provider":"codex", "model":"", "digest":"{\"sources\":[]}"});
        let request: KeeperGuideRequest = serde_json::from_value(valid.clone()).unwrap();
        assert!(validate_keeper_guide_request(&request).is_ok());
        for field in ["command", "source_path", "api_key", "tools", "action"] {
            let mut candidate = valid.clone();
            candidate[field] = serde_json::json!("not-allowed");
            assert!(serde_json::from_value::<KeeperGuideRequest>(candidate).is_err());
        }
        let mut oversized = request;
        // 前端全书分批后，每次原生调用仍遵守同一个字符预算，不能整体放开守卫。
        oversized.digest = "原".repeat(300_000);
        assert!(validate_keeper_guide_request(&oversized).is_ok());
        oversized.digest = "x".repeat(300_001);
        assert!(validate_keeper_guide_request(&oversized).is_err());
        let mut invalid_id: KeeperGuideRequest = serde_json::from_value(valid).unwrap();
        invalid_id.id = "guide-request-1".to_string();
        assert!(validate_keeper_guide_request(&invalid_id).is_err());
    }

    fn request() -> NpcReplyRequest {
        NpcReplyRequest {
            id: "00000000-0000-4000-8000-000000000001".to_string(),
            action: "generate_npc_reply".to_string(),
            provider: "codex".to_string(),
            model: String::new(),
            npc_card: NpcReplyCard {
                id: "npc-one".to_string(),
                name: "Keeper".to_string(),
                description: "Quiet".to_string(),
                player_description: None,
                role: String::new(),
                motivations: Vec::new(),
                traits: Vec::new(),
                character: None,
                source_refs: Vec::new(),
            },
            pins: Vec::new(),
            messages: vec![NpcReplyPanelMessage {
                id: "message-one".to_string(),
                role: "human".to_string(),
                content: "Hello".to_string(),
                sender_label: None,
            }],
        }
    }

    #[test]
    fn validates_the_narrow_request_shape() {
        assert!(validate_request(&request()).is_ok());
        let mut candidate = request();
        candidate.messages.push(NpcReplyPanelMessage {
            id: "message-secret".to_string(),
            role: "system".to_string(),
            content: "room context".to_string(),
            sender_label: None,
        });
        assert!(validate_request(&candidate).is_err());
    }

    #[test]
    fn rejects_messages_over_the_context_character_budget() {
        let mut candidate = request();
        candidate.messages[0].content = "🦋".repeat(MAX_MESSAGE_CHARS + 1);
        assert!(validate_request(&candidate).is_err());
    }

    #[test]
    fn rejects_source_locations_from_dialogue_context() {
        let mut candidate = request();
        candidate.npc_card.source_refs.push(serde_json::json!({
            "chunk_id": "secret",
            "start": 1,
            "end": 2,
        }));
        assert!(validate_request(&candidate).is_err());
    }

    #[test]
    fn character_draft_accepts_only_the_five_story_and_provider_fields() {
        let mut candidate = CharacterDraftRequest {
            id: "00000000-0000-4000-8000-000000000002".to_string(),
            action: "generate_character_draft".to_string(),
            provider: "codex".to_string(),
            model: String::new(),
            prompt: "A cautious antiquarian".to_string(),
            player_name: "Investigator".to_string(),
            owner_seat_id: "seat-one".to_string(),
            completion_scope: None,
            locked_characteristics: None,
            random_mode: None,
            era_hint: None,
            room_scenario_public_context: None,
            gender: None,
            weapon_ids: None,
            task_action: None,
            action_input: None,
        };
        assert!(validate_character_draft_request(&candidate).is_ok());

        // Public module background and house rules share the web/Python limit.
        // Count Unicode characters, not UTF-8 bytes or UTF-16 code units.
        candidate.prompt = "🦋".repeat(MAX_CHARACTER_PROMPT_CHARS);
        assert!(validate_character_draft_request(&candidate).is_ok());
        candidate.prompt.push('蝶');
        assert!(validate_character_draft_request(&candidate).is_err());

        let unsafe_payload = serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000002",
            "action": "generate_character_draft",
            "provider": "codex",
            "model": "",
            "prompt": "A cautious antiquarian",
            "playerName": "Investigator",
            "ownerSeatId": "seat-one",
            "path": "C:/keeper/secrets",
        });
        assert!(serde_json::from_value::<CharacterDraftRequest>(unsafe_payload).is_err());
    }

    #[test]
    fn character_assist_strictly_bounds_public_action_input() {
        let payload = serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000002", "action": "generate_character_draft",
            "provider": "codex", "model": "", "prompt": "", "playerName": "Investigator", "ownerSeatId": "seat-one",
            "taskAction": "session-titles", "actionInput": {
                "moduleTitle": "示例模组", "publicEnding": "成功离开", "publicFacts": ["救出朋友"],
                "characterName": "调查员", "occupation": "记者", "publicHighlights": ["保护同伴"]
            }
        });
        let request: CharacterDraftRequest = serde_json::from_value(payload.clone()).unwrap();
        assert!(validate_character_draft_request(&request).is_ok());
        let mut unknown = payload.clone();
        unknown["actionInput"]["privateNotes"] = serde_json::json!("secret");
        assert!(serde_json::from_value::<CharacterDraftRequest>(unknown).is_err());
        let mut wrong_type = payload.clone();
        wrong_type["randomMode"] = serde_json::json!("true");
        assert!(serde_json::from_value::<CharacterDraftRequest>(wrong_type).is_err());
        let mut invalid = payload.clone();
        invalid["actionInput"]["publicEnding"] = serde_json::json!(" ");
        assert!(
            validate_character_draft_request(&serde_json::from_value(invalid).unwrap()).is_err()
        );
        let mut scoped_action = payload;
        scoped_action["roomScenarioPublicContext"] =
            serde_json::json!({ "publicIntro": "公开简介" });
        assert!(
            validate_character_draft_request(&serde_json::from_value(scoped_action).unwrap())
                .is_err()
        );
    }

    #[test]
    fn npc_stats_draft_accepts_only_the_fixed_local_fields() {
        let candidate = NpcStatsDraftRequest {
            id: "00000000-0000-4000-8000-000000000003".to_string(),
            action: "generate_npc_stats_draft".to_string(),
            provider: "codex".to_string(),
            model: String::new(),
            npc_id: "npc-watchman".to_string(),
            name: "Watchman".to_string(),
            description: "A museum guard".to_string(),
            guidance: "Former soldier".to_string(),
        };
        assert!(validate_npc_stats_draft_request(&candidate).is_ok());

        let unsafe_payload = serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000003",
            "action": "generate_npc_stats_draft",
            "provider": "codex",
            "model": "",
            "npcId": "npc-watchman",
            "name": "Watchman",
            "description": "A museum guard",
            "guidance": "Former soldier",
            "roomContext": { "keeperNotes": "secret" },
        });
        assert!(serde_json::from_value::<NpcStatsDraftRequest>(unsafe_payload).is_err());
    }
}
