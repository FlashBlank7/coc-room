use serde::{Deserialize, Serialize};
use std::{
    ffi::{OsStr, OsString},
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::Command as ShellCommand;
use tokio::{io::AsyncReadExt, process::Command as TokioCommand, time::timeout};

const EXECUTABLE_ENV: &str = "COC_ROOM_CODEX_EXECUTABLE";
const PROBE_LIMIT: u64 = 4096;
const CONFIG_FILE: &str = "codex-executable.json";
const BINARY: &str = if cfg!(windows) { "codex.exe" } else { "codex" };

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    codex_executable_override: Option<PathBuf>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutableConfig {
    override_path: Option<PathBuf>,
    discovered_path: Option<PathBuf>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexStatus {
    installed: bool,
    pub(crate) compatible: bool,
    pub(crate) authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(flatten)]
    config: ExecutableConfig,
}

fn executable(path: &Path) -> Option<PathBuf> {
    let metadata = path.metadata().ok()?;
    if !metadata.is_file() || !path.is_absolute() {
        return None;
    }
    #[cfg(windows)]
    if !path.extension()?.eq_ignore_ascii_case("exe") {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    path.canonicalize().ok()
}

// Bundled binaries can be nested below a platform or a runtime version.
// Do not traverse links inside installations (including junction cycles).
fn newest_binary(roots: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let mut directories: Vec<_> = roots.into_iter().collect();
    let mut candidates = Vec::new();
    while let Some(directory) = directories.pop() {
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() && !kind.is_symlink() {
                directories.push(entry.path());
            } else if entry.file_name() == BINARY {
                if let Some(path) = executable(&entry.path()) {
                    candidates.push((path.metadata().ok().and_then(|m| m.modified().ok()), path));
                }
            }
        }
    }
    candidates.into_iter().max().map(|(_, path)| path)
}

fn discover(
    configured: Option<&Path>,
    environment: Option<&OsStr>,
    search_path: Option<&OsStr>,
    home: Option<&Path>,
    runtime_roots: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(path) = configured
        .and_then(executable)
        .or_else(|| environment.and_then(|value| executable(Path::new(value))))
    {
        return Some(path);
    }
    if let Some(path) = search_path.and_then(|value| {
        std::env::split_paths(value).find_map(|dir| executable(&dir.join(BINARY)))
    }) {
        return Some(path);
    }
    if let Some(home) = home {
        let mut extensions = Vec::new();
        for editor in [".vscode", ".vscode-insiders", ".cursor", ".antigravity"] {
            if let Ok(entries) = fs::read_dir(home.join(editor).join("extensions")) {
                extensions.extend(
                    entries
                        .flatten()
                        .filter(|e| {
                            e.file_name()
                                .to_string_lossy()
                                .starts_with("openai.chatgpt-")
                        })
                        .map(|e| e.path().join("bin")),
                );
            }
        }
        if let Some(path) = newest_binary(extensions) {
            return Some(path);
        }
    }
    newest_binary(runtime_roots.iter().cloned())
}

fn runtime_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .into_iter()
            .map(|dir| dir.join("Programs/Codex"))
            .chain(std::iter::once(PathBuf::from(
                "F:/CodexData/desktop-runtime/Codex/bin",
            )))
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

fn read_settings(dir: &Path) -> Result<Settings, String> {
    match fs::File::open(dir.join(CONFIG_FILE)) {
        Ok(file) => serde_json::from_reader(file).map_err(|e| format!("无法读取 Codex 设置: {e}")),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Settings::default()),
        Err(e) => Err(format!("无法打开 Codex 设置: {e}")),
    }
}

fn write_settings(dir: &Path, path: Option<String>) -> Result<(), String> {
    let path = path
        .filter(|s| !s.trim().is_empty())
        .map(|s| {
            executable(Path::new(&s)).ok_or_else(|| "请选择现有的 Codex 可执行文件".to_string())
        })
        .transpose()?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(
        &mut temp,
        &Settings {
            codex_executable_override: path,
        },
    )
    .map_err(|e| e.to_string())?;
    temp.flush()
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    temp.persist(dir.join(CONFIG_FILE))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn config(app: &AppHandle) -> Result<ExecutableConfig, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let override_path = read_settings(&dir)?.codex_executable_override;
    let discovered_path = discover(
        override_path.as_deref(),
        std::env::var_os(EXECUTABLE_ENV).as_deref(),
        std::env::var_os("PATH").as_deref(),
        dirs::home_dir().as_deref(),
        &runtime_roots(),
    );
    Ok(ExecutableConfig {
        override_path,
        discovered_path,
    })
}

pub(crate) fn configure_shell_sidecar(
    app: &AppHandle,
    command: ShellCommand,
) -> Result<(ShellCommand, Option<PathBuf>), String> {
    let path = config(app)?.discovered_path;
    let value = path.as_ref().map(OsString::from).unwrap_or_default();
    Ok((command.env(EXECUTABLE_ENV, value), path))
}

#[tauri::command]
pub(crate) fn get_codex_executable_config(app: AppHandle) -> Result<ExecutableConfig, String> {
    config(&app)
}

#[tauri::command]
pub(crate) fn set_codex_executable_override(
    app: AppHandle,
    path: Option<String>,
) -> Result<ExecutableConfig, String> {
    write_settings(&app.path().app_data_dir().map_err(|e| e.to_string())?, path)?;
    config(&app)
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
    command.creation_flags(0x08000000);
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let outcome = timeout(Duration::from_secs(8), async {
        let mut output = Vec::new();
        stdout
            .take(PROBE_LIMIT + 1)
            .read_to_end(&mut output)
            .await?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status.success(), output))
    })
    .await;
    match outcome {
        Ok(Ok((success, output))) if output.len() as u64 <= PROBE_LIMIT => Some((success, output)),
        _ => {
            let _ = child.kill().await;
            None
        }
    }
}

pub(crate) async fn inspect_codex_executable(executable: &Path) -> CodexStatus {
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
        config: ExecutableConfig::default(),
        installed: true,
        compatible,
        authenticated,
        version,
    }
}

#[tauri::command]
pub(crate) async fn check_codex_cli_status(app: AppHandle) -> Result<CodexStatus, String> {
    let config = config(&app)?;
    let mut status = match &config.discovered_path {
        Some(path) => inspect_codex_executable(path).await,
        None => CodexStatus::default(),
    };
    status.config = config;
    Ok(status)
}

#[tauri::command]
pub(crate) async fn codex_status(app: AppHandle) -> Result<CodexStatus, String> {
    check_codex_cli_status(app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(dir: &Path) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        let path = dir.join(BINARY);
        fs::write(&path, b"fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        path.canonicalize().unwrap()
    }

    #[test]
    fn selects_first_available_source_in_precedence_order() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let user = fixture(&root.join("user choice"));
        let env = fixture(&root.join("environment"));
        let on_path = fixture(&root.join("path"));
        let extension = fixture(&root.join(".cursor/extensions/openai.chatgpt-test/bin/platform"));
        let runtime = fixture(&root.join("runtime/bin/version"));
        let runtimes = [root.join("runtime")];
        for expected in [&user, &env, &on_path, &extension, &runtime] {
            let found = discover(
                Some(&user),
                Some(env.as_os_str()),
                Some(on_path.parent().unwrap().as_os_str()),
                Some(root),
                &runtimes,
            );
            assert_eq!(found.as_ref(), Some(expected));
            fs::remove_file(expected).unwrap();
        }
        assert_eq!(discover(None, None, None, None, &runtimes), None);
    }

    #[test]
    fn settings_round_trip_rejects_invalid_update_and_can_be_cleared() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let exe = fixture(&dir.join("space in name"));
        let invalid = dir.join("readme.txt");
        fs::write(&invalid, b"text").unwrap();
        write_settings(dir, Some(exe.to_str().unwrap().into())).unwrap();
        assert!(write_settings(dir, Some(invalid.to_str().unwrap().into())).is_err());
        assert_eq!(
            read_settings(dir).unwrap().codex_executable_override,
            Some(exe)
        );
        write_settings(dir, None).unwrap();
        assert_eq!(read_settings(dir).unwrap().codex_executable_override, None);
    }
}
