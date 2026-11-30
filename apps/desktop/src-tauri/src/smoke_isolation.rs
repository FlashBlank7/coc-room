//! Fail-closed native diagnostics. Validation happens before any plugin or WebView starts.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

const LIMIT: usize = 32 * 1024;
static ISOLATION: OnceLock<Isolation> = OnceLock::new();
static APP_SEAT_SERVICE: OnceLock<String> = OnceLock::new();
static PROGRESS: Mutex<(u64, u64, u8)> = Mutex::new((0, 0, 0));

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Isolation {
    pub run_id: String,
    pub role: String,
    pub identifier: String,
    pub generation: u8,
    pub run_root: PathBuf,
    pub roaming: PathBuf,
    pub local: PathBuf,
}

pub(crate) fn current() -> Option<&'static Isolation> {
    ISOLATION.get()
}
pub(crate) fn enabled() -> bool {
    current().is_some()
}
pub(crate) fn seat_service() -> &'static str {
    select_seat_service(
        current().map(|qa| qa.identifier.as_str()),
        APP_SEAT_SERVICE.get().map(String::as_str).unwrap_or("org.coc-room.desktop"),
    )
}

pub(crate) fn initialize_app_seat_service(identifier: &str) {
    let _ = APP_SEAT_SERVICE.set(identifier.to_owned());
}

fn select_seat_service<'a>(smoke_identifier: Option<&'a str>, app_identifier: &'a str) -> &'a str {
    smoke_identifier.unwrap_or(app_identifier)
}

#[cfg(test)]
mod seat_service_tests {
    use super::select_seat_service;

    #[test]
    fn ordinary_credentials_keep_the_exact_product_namespace() {
        assert_eq!(select_seat_service(None, "org.coc-room.desktop"), "org.coc-room.desktop");
    }

    #[test]
    fn custom_app_identity_and_smoke_credentials_stay_separate() {
        assert_eq!(select_seat_service(None, "org.coc-room.desktop.qa-custom"), "org.coc-room.desktop.qa-custom");
        assert_eq!(select_seat_service(Some("org.coc-room.desktop.qa-smoke"), "org.coc-room.desktop.qa-custom"), "org.coc-room.desktop.qa-smoke");
    }
}

fn required(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is required for isolated smoke"))
}

pub(crate) fn identifier(run_id: &str, role: &str) -> Result<String, String> {
    if !(16..=64).contains(&run_id.len())
        || !run_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || !matches!(role, "host" | "player" | "storage" | "single")
    {
        return Err(
            "isolated smoke run ID/role is invalid (lowercase ASCII, digits and hyphens only)"
                .into(),
        );
    }
    Ok(format!("org.coc-room.desktop.qa-{run_id}-{role}"))
}

fn exact_real(path: &Path, expected: &Path) -> Result<PathBuf, String> {
    let actual = path
        .canonicalize()
        .map_err(|e| format!("cannot resolve isolated smoke path: {e}"))?;
    let expected = expected
        .canonicalize()
        .map_err(|e| format!("cannot resolve expected QA path: {e}"))?;
    if actual != expected {
        return Err(
            "isolated smoke path resolves outside its designated run/role directory".into(),
        );
    }
    Ok(actual)
}

pub(crate) fn initialize() -> Result<Option<&'static Isolation>, String> {
    let supplied = std::env::vars_os()
        .any(|(name, _)| name.to_string_lossy().starts_with("COC_ROOM_NETWORK_SMOKE"));
    if !supplied {
        return Ok(None);
    }
    if required("COC_ROOM_NETWORK_SMOKE")? != "1" {
        return Err(
            "incomplete or disabled smoke configuration cannot launch the ordinary app".into(),
        );
    }
    let config = super::raw_network_smoke_config()?.ok_or("smoke configuration is missing")?;
    let run_id = required("COC_ROOM_NETWORK_SMOKE_RUN_ID")?;
    let role = required("COC_ROOM_NETWORK_SMOKE_ROLE")?;
    let identifier = identifier(&run_id, &role)?;
    let generation: u8 = required("COC_ROOM_NETWORK_SMOKE_GENERATION")?
        .parse()
        .map_err(|_| "invalid smoke generation")?;
    if !(1..=9).contains(&generation) {
        return Err("invalid smoke generation".into());
    }
    if (config.mode == "storage" && role != "storage")
        || (config.mode != "storage" && !matches!(role.as_str(), "host" | "player" | "single"))
    {
        return Err("smoke role does not match its mode".into());
    }
    let configured_root = PathBuf::from(required("COC_ROOM_NETWORK_SMOKE_ROOT")?);
    if !configured_root.is_absolute() {
        return Err("QA runtime root must be absolute".into());
    }
    let base = configured_root
        .canonicalize()
        .map_err(|_| "QA runtime root does not exist")?;
    let run_root = base
        .join(&run_id)
        .canonicalize()
        .map_err(|_| "QA run directory does not exist")?;
    if run_root != base.join(&run_id) {
        return Err("QA run directory escapes its root".into());
    }
    let marker_file = fs::File::open(run_root.join("native-qa-run.json"))
        .map_err(|_| "QA run marker is missing")?;
    let mut marker_bytes = Vec::new();
    marker_file
        .take(4097)
        .read_to_end(&mut marker_bytes)
        .map_err(|_| "QA run marker is unreadable")?;
    if marker_bytes.len() > 4096
        || serde_json::from_slice::<Value>(&marker_bytes)
            .map_err(|_| "QA run marker JSON is invalid")?
            != json!({"schemaVersion":1,"runId":run_id})
    {
        return Err("QA run marker does not match this run".into());
    }
    let role_root = run_root.join(&role);
    let roaming = exact_real(
        &role_root.join("roaming"),
        &run_root.join(&role).join("roaming"),
    )?;
    let local = exact_real(
        &role_root.join("local"),
        &run_root.join(&role).join("local"),
    )?;
    if roaming != role_root.join("roaming") || local != role_root.join("local") || roaming == local
    {
        return Err("QA storage directories are not separate designated run paths".into());
    }
    exact_real(
        &dirs::data_dir()
            .ok_or("Windows roaming KnownFolder is unavailable")?
            .join(&identifier),
        &roaming,
    )?;
    exact_real(
        &dirs::data_local_dir()
            .ok_or("Windows local KnownFolder is unavailable")?
            .join(&identifier),
        &local,
    )?;
    let coordination = super::validate_absolute_file_parent(
        Path::new(&required("COC_ROOM_NETWORK_SMOKE_COORDINATION")?),
        "QA coordination",
    )?;
    if coordination != run_root.join("rendezvous.json") {
        return Err("QA coordination must be this run's fixed rendezvous.json".into());
    }
    let result = super::validate_absolute_file_parent(
        Path::new(&required("COC_ROOM_NETWORK_SMOKE_RESULT")?),
        "QA result",
    )?;
    if result != run_root.join(format!("{role}.result-g{generation}.json")) || result.exists() {
        return Err("QA result must be a new file for this role/generation".into());
    }
    if config.mode == "storage" {
        let expected_exports = role_root.join("exports");
        let exports = exact_real(
            Path::new(&required("COC_ROOM_NETWORK_SMOKE_EXPORT_DIR")?),
            &expected_exports,
        )?;
        if exports != expected_exports {
            return Err("storage QA exports escape this role/run directory".into());
        }
    }
    let qa = Isolation {
        run_id,
        role,
        identifier,
        generation,
        run_root,
        roaming,
        local,
    };
    let mut maximum = 0;
    for entry in fs::read_dir(&qa.run_root).map_err(|e| e.to_string())? {
        let name = entry
            .map_err(|e| e.to_string())?
            .file_name()
            .to_string_lossy()
            .into_owned();
        if let Some(number) = name
            .strip_prefix(&format!("{}.phase-", qa.role))
            .and_then(|v| v.strip_suffix(".json"))
            .and_then(|v| v.parse::<u64>().ok())
        {
            maximum = maximum.max(number);
        }
    }
    PROGRESS.lock().map_err(|_| "QA phase lock failed")?.0 = maximum;
    atomic_new(
        &qa.run_root
            .join(format!("{}.startup-g{generation}.json", qa.role)),
        &json!({"schemaVersion":1,"isolation":qa,"pid":std::process::id(),"timeUnixMs":now_ms()?,"database":"sqlite:coc-room.db","credentialService":qa.identifier,"credentialStorage":"Windows Credential Manager (OS managed)","realAiDisabled":true}),
    )?;
    ISOLATION
        .set(qa)
        .map_err(|_| "smoke isolation initialized twice")?;
    Ok(current())
}

fn now_ms() -> Result<u128, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "invalid QA clock")?
        .as_millis())
}

fn atomic_new(target: &Path, value: &Value) -> Result<(), String> {
    atomic_publish(target, value, LIMIT)
}
pub(crate) fn atomic_result(target: &Path, value: &Value) -> Result<(), String> {
    atomic_publish(target, value, super::MAX_NETWORK_SMOKE_REPORT_BYTES)
}
fn atomic_publish(target: &Path, value: &Value, limit: usize) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err("QA progress payload exceeds size limit".into());
    }
    let staging = target.with_extension(format!("{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|e| e.to_string())?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    let published = written.and_then(|_| fs::hard_link(&staging, target));
    let _ = fs::remove_file(staging);
    published.map_err(|e| format!("cannot atomically publish QA progress: {e}"))
}

fn phase_rank(phase: &str) -> Option<u8> {
    match phase {
        "startup-ready" => Some(1),
        "direct-ready" => Some(2),
        "relay-down-observed" => Some(3),
        "offline-transfer-ok" => Some(4),
        "relay-restored-observed" => Some(5),
        "ready-for-player-restart" => Some(6),
        "player-offline-event" => Some(7),
        "player-restart-ok" => Some(8),
        "player-restart-observed" => Some(9),
        "ready-for-host-restart" => Some(10),
        "host-disconnected" => Some(11),
        "host-restart-ok" => Some(12),
        "native-v2-complete" | "complete" => Some(13),
        "failed" => Some(255),
        _ => None,
    }
}

#[tauri::command]
pub(crate) fn publish_network_smoke_phase(
    phase: String,
    details: Option<Value>,
) -> Result<Value, String> {
    let qa = current().ok_or("isolated smoke is not enabled")?;
    let rank = phase_rank(&phase).ok_or("invalid QA phase")?;
    let mut progress = PROGRESS.lock().map_err(|_| "QA phase lock failed")?;
    if rank < progress.2 {
        return Err("QA phase cannot go backwards within one process generation".into());
    }
    let sequence = progress.0.checked_add(1).ok_or("QA sequence overflow")?;
    let value = json!({"schemaVersion":1,"runId":qa.run_id,"role":qa.role,"pid":std::process::id(),"generation":qa.generation,"timeUnixMs":now_ms()?,"sequence":sequence,"phase":phase,"details":details});
    atomic_new(
        &qa.run_root
            .join(format!("{}.phase-{sequence}.json", qa.role)),
        &value,
    )?;
    progress.0 = sequence;
    progress.2 = rank;
    Ok(value)
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Control {
    schema_version: u8,
    run_id: String,
    sequence: u64,
    phase: String,
    details: Option<Value>,
}
static LAST_CONTROL: Mutex<Option<Control>> = Mutex::new(None);
fn control_rank(phase: &str) -> u8 {
    match phase {
        "relay-down" => 1,
        "relay-restored" => 2,
        "restart-player" => 3,
        "restart-host" => 4,
        _ => 0,
    }
}
fn validate_control_transition(value: &Control, prior: Option<&Control>) -> Result<(), String> {
    if let Some(last) = prior {
        if (value.sequence == last.sequence && value != last)
            || control_rank(&value.phase) < control_rank(&last.phase)
        {
            return Err(
                "QA control phase is stale or changed without advancing its sequence".into(),
            );
        }
    }
    Ok(())
}
fn validate_control(value: &Control, run_id: &str, previous: u64) -> Result<(), String> {
    if value.schema_version != 1
        || value.run_id != run_id
        || value.sequence == 0
        || value.sequence < previous
        || !matches!(
            value.phase.as_str(),
            "relay-down" | "relay-restored" | "restart-player" | "restart-host"
        )
    {
        return Err("QA control is invalid, stale, or belongs to another run".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn read_network_smoke_control() -> Result<Option<Control>, String> {
    let qa = current().ok_or("isolated smoke is not enabled")?;
    let file = match fs::File::open(qa.run_root.join("control.json")) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut bytes = Vec::new();
    file.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > LIMIT {
        return Err("QA control exceeds size limit".into());
    }
    let value: Control =
        serde_json::from_slice(&bytes).map_err(|_| "QA control JSON is invalid")?;
    let mut progress = PROGRESS.lock().map_err(|_| "QA phase lock failed")?;
    validate_control(&value, &qa.run_id, progress.1)?;
    let mut last = LAST_CONTROL.lock().map_err(|_| "QA control lock failed")?;
    validate_control_transition(&value, last.as_ref())?;
    *last = Some(value.clone());
    progress.1 = value.sequence;
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifiers_cannot_alias_product_or_escape_paths() {
        assert_eq!(
            identifier("qa-20261107-123456", "host").unwrap(),
            "org.coc-room.desktop.qa-qa-20261107-123456-host"
        );
        for id in ["../bad", "QA-20261107-123456", "qa_20261107_123456"] {
            assert!(identifier(id, "host").is_err());
        }
        assert!(identifier("qa-20261107-123456", "desktop").is_err());
    }
    #[test]
    fn control_is_run_bound_and_monotonic() {
        let mut c = Control {
            schema_version: 1,
            run_id: "one".into(),
            sequence: 2,
            phase: "relay-down".into(),
            details: None,
        };
        assert!(validate_control(&c, "one", 2).is_ok());
        assert!(validate_control(&c, "two", 0).is_err());
        assert!(validate_control(&c, "one", 3).is_err());
        c.phase = "execute".into();
        assert!(validate_control(&c, "one", 0).is_err());
    }
    #[test]
    fn control_cannot_change_at_same_sequence_or_regress_phase() {
        let prior = Control {
            schema_version: 1,
            run_id: "one".into(),
            sequence: 2,
            phase: "relay-restored".into(),
            details: None,
        };
        assert!(validate_control_transition(&prior, Some(&prior)).is_ok());
        let mut next = prior.clone();
        next.phase = "restart-player".into();
        assert!(validate_control_transition(&next, Some(&prior)).is_err());
        next.sequence = 3;
        assert!(validate_control_transition(&next, Some(&prior)).is_ok());
        next.phase = "relay-down".into();
        assert!(validate_control_transition(&next, Some(&prior)).is_err());
    }
    #[test]
    fn canonical_path_validation_rejects_other_directory() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        assert!(exact_real(a.path(), a.path()).is_ok());
        assert!(exact_real(a.path(), b.path()).is_err());
    }
}
