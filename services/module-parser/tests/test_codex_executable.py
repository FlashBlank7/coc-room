import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from coc_module_parser import client
from coc_module_parser import codex_discovery
from coc_module_parser.character_provider import CodexCharacterDraftProvider
from coc_module_parser.client import CodexCliExtractor, ProviderResponseError
from coc_module_parser.keeper_guide_provider import CodexKeeperGuideProvider
from coc_module_parser.keeper_turn_provider import CodexKeeperTurnProvider
from coc_module_parser.npc_provider import CodexNpcReplyProvider
from coc_module_parser.npc_stats_provider import CodexNpcStatsDraftProvider


PROVIDERS = (CodexCliExtractor, CodexCharacterDraftProvider, CodexNpcReplyProvider,
             CodexNpcStatsDraftProvider, CodexKeeperGuideProvider, CodexKeeperTurnProvider)
CODEX_BINARY = "codex.exe" if sys.platform == "win32" else "codex"
_RUNTIME_ROOTS = codex_discovery._runtime_roots


@pytest.fixture(autouse=True)
def isolated_runtime_discovery(monkeypatch):
    # 本机安装不能改变宿主发现测试的回退分支。
    monkeypatch.delenv("CODEX_CLI_PATH", raising=False)
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [])


@pytest.mark.parametrize("provider_class", PROVIDERS)
def test_desktop_environment_executable_with_spaces_used_by_every_provider(tmp_path, monkeypatch, provider_class):
    executable = tmp_path / "Codex Desktop Tools" / "bin" / "codex.exe"
    executable.parent.mkdir(parents=True)
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(executable))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: pytest.fail("desktop path must precede PATH"))
    provider = provider_class()
    resolved = provider._resolve_executable()
    assert Path(resolved) == executable
    command = provider._command(resolved, schema_path=tmp_path / "schema.json",
                                result_path=tmp_path / "output.json", workdir=tmp_path)
    assert command[:2] == [str(executable), "exec"]


@pytest.mark.parametrize("provider_class", PROVIDERS)
def test_explicit_codex_path_wins_over_desktop_default(tmp_path, monkeypatch, provider_class):
    executable = tmp_path / "explicit codex.exe"
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(tmp_path / "missing desktop.exe"))
    assert Path(provider_class(executable=str(executable))._resolve_executable()) == executable


def test_invalid_desktop_override_falls_through_to_valid_codex(tmp_path, monkeypatch):
    executable = tmp_path / "codex.exe"
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(tmp_path / "missing codex.exe"))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: executable)
    assert Path(CodexCliExtractor()._resolve_executable()) == executable.resolve()


def test_default_codex_retains_path_fallback(tmp_path, monkeypatch):
    executable = tmp_path / "resolved codex.exe"
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.delenv("COC_ROOM_CODEX_EXECUTABLE", raising=False)
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: executable)
    assert Path(CodexNpcReplyProvider()._resolve_executable()) == executable.resolve()


@pytest.fixture
def bridge():
    script = Path(__file__).parents[1] / "scripts" / "dev_bridge_sidecar.py"
    spec = importlib.util.spec_from_file_location("codex_executable_test_bridge", script)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # The bridge loads this stdlib file independently to avoid package deps.
    # Share the imported instance here so resolver seams affect both callers.
    module._codex_discovery = codex_discovery
    return module


@pytest.mark.parametrize("path_available", [False, True])
def test_bridge_status_uses_host_executable_before_path(
    bridge, tmp_path, monkeypatch, path_available,
):
    executable = tmp_path / "Codex Desktop Tools" / "codex.exe"
    executable.parent.mkdir()
    executable.touch()
    executable.chmod(0o755)
    competitor = tmp_path / "other codex.exe"
    competitor.touch()
    competitor.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(executable))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: competitor if path_available else None)
    monkeypatch.setattr(bridge, "has_deepseek_credential", lambda: False)
    monkeypatch.setattr(bridge, "_parser_ready", lambda: False)
    calls = []

    def run(command, **kwargs):
        calls.append(command)
        assert kwargs["env"]["COC_ROOM_CODEX_EXECUTABLE"] == str(executable)
        return subprocess.CompletedProcess(command, 0, stdout=b"codex-cli test\n")

    monkeypatch.setattr(bridge.subprocess, "run", run)
    emitted = []
    monkeypatch.setattr(bridge, "_emit", emitted.append)
    bridge.process({"id": "status", "action": "bridge_status"})

    assert calls == [[str(executable.resolve()), "--version"],
                     [str(executable.resolve()), "login", "status"]]
    result = emitted[0]["result"]
    assert result["parserReady"] is False
    assert result["codex"]["installed"] is True
    assert result["codex"]["compatible"] is True
    assert result["codex"]["authenticated"] is True


@pytest.mark.parametrize("action", [
    "parse_module", "generate_character_draft", "generate_npc_stats_draft",
    "generate_npc_reply", "generate_keeper_guide", "generate_keeper_turn",
])
def test_bridge_dispatch_uses_same_host_executable_without_changing_task_schema(
    bridge, tmp_path, monkeypatch, action,
):
    import coc_module_parser.cli as parser_cli

    executable = tmp_path / "Codex Desktop Tools" / "codex.exe"
    executable.parent.mkdir()
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(executable))
    monkeypatch.setenv("COC_ROOM_DEV_BRIDGE_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: pytest.fail("host override must win"))
    monkeypatch.setattr(bridge, "_parser_ready", lambda: True)
    probes = []

    def probe(path):
        probes.append(path)
        return {"installed": True, "compatible": True, "authenticated": True}

    monkeypatch.setattr(bridge, "_probe_codex", probe)
    emitted = []
    monkeypatch.setattr(bridge, "_emit", emitted.append)
    delegated = []

    def dispatch(payload, _emit):
        delegated.append(dict(payload))
        for provider in PROVIDERS:
            assert Path(provider()._resolve_executable()) == executable

    monkeypatch.setattr(parser_cli, "process_request", dispatch)
    bridge.process({"id": "dispatch", "action": action, "provider": "codex"})

    assert probes == [executable.resolve()]
    assert not emitted
    assert len(delegated) == 1
    assert ("codex_executable" in delegated[0]) is (action in {"parse_module", "generate_npc_reply"})
    if "codex_executable" in delegated[0]:
        assert Path(delegated[0]["codex_executable"]) == executable


@pytest.mark.parametrize("runtime_source", ["local-app-data", "f-drive"])
@pytest.mark.skipif(sys.platform != "win32", reason="Windows runtime discovery")
def test_windows_runtime_fallback_is_shared_by_status_dispatch_and_every_provider(
    bridge, tmp_path, monkeypatch, runtime_source,
):
    import coc_module_parser.cli as parser_cli

    local_data = tmp_path / "Local App Data"
    f_drive_runtime = tmp_path / "F CodexData" / "desktop-runtime" / "Codex" / "bin"
    runtime_root = local_data / "Programs" / "Codex" if runtime_source == "local-app-data" else f_drive_runtime
    older = runtime_root / "older version" / "codex.exe"
    executable = runtime_root / "newer version" / "platform" / "codex.exe"
    for path in (older, executable):
        path.parent.mkdir(parents=True)
        path.touch()
        path.chmod(0o755)
    os.utime(older, ns=(1_000_000_000, 1_000_000_000))
    os.utime(executable, ns=(2_000_000_000, 2_000_000_000))
    monkeypatch.delenv("COC_ROOM_CODEX_EXECUTABLE", raising=False)
    monkeypatch.delenv("USERPROFILE", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(local_data))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: None)
    # Map only the fixed F-drive root into this fixture. LOCALAPPDATA still
    # exercises the real runtime-root construction rather than a supplied list.
    monkeypatch.setattr(codex_discovery, "_runtime_roots", _RUNTIME_ROOTS)
    real_path = Path
    monkeypatch.setattr(codex_discovery, "Path", lambda value: (
        f_drive_runtime if value == "F:/CodexData/desktop-runtime/Codex/bin" else real_path(value)
    ))
    monkeypatch.setattr(bridge, "_codex_discovery", codex_discovery)
    monkeypatch.setattr(bridge, "_parser_ready", lambda: True)
    monkeypatch.setattr(bridge, "has_deepseek_credential", lambda: False)
    probes = []

    def probe(path):
        probes.append(path)
        return {"installed": True, "compatible": True, "authenticated": True}

    monkeypatch.setattr(bridge, "_probe_codex", probe)
    emitted = []
    monkeypatch.setattr(bridge, "_emit", emitted.append)
    delegated = []

    def dispatch(payload, _emit):
        delegated.append(dict(payload))
        for provider_class in PROVIDERS:
            assert Path(provider_class()._resolve_executable()) == executable.resolve()

    monkeypatch.setattr(parser_cli, "process_request", dispatch)
    bridge.process({"id": "runtime-status", "action": "bridge_status"})
    bridge.process({"id": "runtime-task", "action": "generate_keeper_turn", "provider": "codex"})

    assert probes == [executable.resolve(), executable.resolve()]
    assert emitted[0]["result"]["codex"]["authenticated"] is True
    assert len(delegated) == 1
    assert "codex_executable" not in delegated[0]


def test_windows_runtime_roots_match_desktop_installations(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert _RUNTIME_ROOTS() == [
        Path("F:/CodexData/desktop-runtime/Codex/bin"),
        tmp_path / "OpenAI" / "Codex" / "bin",
        tmp_path / "Programs" / "Codex",
    ]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows installation discovery")
def test_windows_discovery_keeps_runtime_then_path_then_extension_precedence(
    bridge, tmp_path, monkeypatch,
):
    on_path = tmp_path / "path" / "codex.exe"
    extension = tmp_path / "profile" / ".vscode" / "extensions" / "openai.chatgpt-test-win32-x64" / "bin" / "windows-x86_64" / "codex.exe"
    runtime = tmp_path / "runtime" / "version" / "codex.exe"
    for executable in (on_path, extension, runtime):
        executable.parent.mkdir(parents=True)
        executable.touch()
        executable.chmod(0o755)
    monkeypatch.delenv("COC_ROOM_CODEX_EXECUTABLE", raising=False)
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "profile"))
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [tmp_path / "runtime"])
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: on_path if on_path.is_file() else None)
    monkeypatch.setattr(bridge, "_codex_discovery", codex_discovery)
    for expected in (runtime, on_path, extension):
        assert bridge.find_codex_executable() == expected.resolve()
        for provider in PROVIDERS:
            assert Path(provider()._resolve_executable()) == expected.resolve()
        expected.unlink()


def test_bridge_status_runs_without_parser_dependencies(tmp_path):
    executable = tmp_path / "Codex Tools" / "codex.exe"
    executable.parent.mkdir()
    executable.touch()
    executable.chmod(0o755)
    environment = dict(os.environ, COC_ROOM_CODEX_EXECUTABLE=str(executable))
    script = Path(__file__).parents[1] / "scripts" / "dev_bridge_sidecar.py"
    completed = subprocess.run(
        [sys.executable, "-I", "-S", str(script)],
        input='{"id":"no-dependencies","action":"bridge_status"}\n',
        text=True, capture_output=True, env=environment, timeout=15, check=True,
    )
    event = json.loads(completed.stdout)
    assert event["type"] == "result"
    assert event["result"]["parserReady"] is False
    assert event["result"]["codex"]["installed"] is True
    assert event["result"]["codex"]["compatible"] is False


@pytest.mark.parametrize("relative_path", ["codex with spaces.exe", "Codex Tools/codex.exe"])
def test_relative_host_override_is_skipped_by_bridge_and_every_provider(
    bridge, tmp_path, monkeypatch, relative_path,
):
    import coc_module_parser.cli as parser_cli

    executable = tmp_path / relative_path
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.touch()
    executable.chmod(0o755)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", relative_path)
    fallback = tmp_path / "fallback" / "codex.exe"
    fallback.parent.mkdir()
    fallback.touch()
    fallback.chmod(0o755)
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: fallback)
    monkeypatch.setattr(bridge, "_parser_ready", lambda: True)
    monkeypatch.setattr(bridge, "has_deepseek_credential", lambda: False)
    probes = []

    def probe(path):
        probes.append(path)
        return {"installed": True, "compatible": True, "authenticated": True}

    monkeypatch.setattr(bridge, "_probe_codex", probe)
    monkeypatch.setattr(bridge, "_emit", lambda _event: None)
    delegated = []

    def dispatch(payload, _emit):
        delegated.append(dict(payload))
        for provider in PROVIDERS:
            assert Path(provider()._resolve_executable()) == fallback.resolve()

    monkeypatch.setattr(parser_cli, "process_request", dispatch)
    bridge.process({"id": "relative-status", "action": "bridge_status"})
    for action in ("generate_character_draft", "generate_npc_stats_draft", "generate_npc_reply",
                   "generate_keeper_guide", "generate_keeper_turn"):
        bridge.process({"id": "relative-task", "action": action, "provider": "codex"})
    assert probes == [fallback.resolve()] * 6
    assert len(delegated) == 5


def test_no_valid_codex_does_not_probe_or_dispatch(
    bridge, tmp_path, monkeypatch,
):
    import coc_module_parser.cli as parser_cli

    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(tmp_path / "missing codex.exe"))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: None)
    monkeypatch.setattr(codex_discovery, "_extension_roots", lambda: [])
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [])
    monkeypatch.setattr(bridge, "_codex_discovery", codex_discovery)
    monkeypatch.setattr(bridge.subprocess, "run", lambda *_args, **_kwargs: pytest.fail("must not probe"))
    monkeypatch.setattr(parser_cli, "process_request", lambda *_args: pytest.fail("must not dispatch"))
    monkeypatch.setattr(bridge, "_parser_ready", lambda: True)
    monkeypatch.setattr(bridge, "has_deepseek_credential", lambda: False)
    emitted = []
    monkeypatch.setattr(bridge, "_emit", emitted.append)

    bridge.process({"id": "missing-status", "action": "bridge_status"})
    bridge.process({"id": "missing-task", "action": "generate_character_draft", "provider": "codex"})

    assert emitted[0]["result"]["codex"]["installed"] is False
    assert emitted[1]["error"]["code"] == "CODEX_NOT_FOUND"
    for provider in PROVIDERS:
        with pytest.raises(ProviderResponseError) as error:
            provider()._resolve_executable()
        assert error.value.code == "CODEX_NOT_FOUND"


@pytest.mark.parametrize("provider_class", PROVIDERS)
@pytest.mark.parametrize("invalid", ["missing", "relative", "directory", "non-executable"])
def test_invalid_explicit_path_falls_through_to_environment(
    tmp_path, monkeypatch, provider_class, invalid,
):
    valid = tmp_path / "valid codex.exe"
    valid.touch()
    valid.chmod(0o755)
    directory = tmp_path / "directory.exe"
    directory.mkdir()
    non_executable = tmp_path / "not executable.cmd"
    non_executable.touch()
    non_executable.chmod(0o644)
    relative = tmp_path / "node.exe"
    relative.touch()
    relative.chmod(0o755)
    monkeypatch.chdir(tmp_path)
    explicit = {
        "missing": str(tmp_path / "missing.exe"), "relative": "node.exe",
        "directory": str(directory), "non-executable": str(non_executable),
    }[invalid]
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(valid))
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: pytest.fail("valid environment wins"))
    assert Path(provider_class(executable=explicit)._resolve_executable()) == valid.resolve()


@pytest.mark.parametrize("provider_class", PROVIDERS)
@pytest.mark.parametrize("override", ["node.exe", "missing.exe", "directory.exe", "script.cmd"])
def test_invalid_environment_only_searches_platform_codex_on_path(
    tmp_path, monkeypatch, provider_class, override,
):
    # Even an existing relative executable is never used as a PATH command.
    monkeypatch.chdir(tmp_path)
    (tmp_path / "node.exe").touch()
    (tmp_path / "directory.exe").mkdir()
    (tmp_path / "script.cmd").touch()
    valid = tmp_path / "on PATH" / CODEX_BINARY
    valid.parent.mkdir()
    valid.touch()
    valid.chmod(0o755)
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", override)
    monkeypatch.setenv("PATH", str(valid.parent))
    assert Path(provider_class(executable="node.exe")._resolve_executable()) == valid.resolve()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows installation discovery")
@pytest.mark.parametrize("editor", [".vscode", ".vscode-insiders", ".cursor", ".antigravity"])
def test_desktop_runtime_precedes_nested_ide_discovery(
    tmp_path, monkeypatch, editor,
):
    root = tmp_path / "profile" / editor / "extensions"
    older = root / "openai.chatgpt-older" / "bin" / "codex.exe"
    newest = root / "openai.chatgpt-newer" / "bin" / "windows-x86_64" / "nested" / "codex.exe"
    runtime = tmp_path / "runtime" / "codex.exe"
    for index, executable in enumerate((older, newest, runtime), 1):
        executable.parent.mkdir(parents=True)
        executable.touch()
        os.utime(executable, ns=(index * 1_000_000_000,) * 2)
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "profile"))
    monkeypatch.delenv("COC_ROOM_CODEX_EXECUTABLE", raising=False)
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: None)
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [runtime.parent])
    assert codex_discovery.find_codex_executable() == runtime.resolve()


def test_codex_cli_path_precedes_legacy_environment_and_installed_runtime(bridge, tmp_path, monkeypatch):
    explicit, preferred, legacy, runtime = [tmp_path / f"{name}.exe" for name in (
        "explicit", "preferred", "legacy", "runtime",
    )]
    for executable in (explicit, preferred, legacy, runtime):
        executable.touch()
        executable.chmod(0o755)
    monkeypatch.setenv("CODEX_CLI_PATH", str(preferred))
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(legacy))
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [runtime.parent])
    assert codex_discovery.find_codex_executable() == preferred.resolve()
    assert codex_discovery.find_codex_executable(explicit) == explicit.resolve()
    assert bridge.find_codex_executable() == preferred.resolve()
    for provider in PROVIDERS:
        assert Path(provider()._resolve_executable()) == preferred.resolve()


@pytest.mark.parametrize("invalid", ["relative.exe", "missing.exe", "directory.exe", "script.cmd"])
def test_invalid_codex_cli_path_falls_back_to_legacy_override(tmp_path, monkeypatch, invalid):
    legacy = tmp_path / "legacy.exe"
    legacy.touch()
    legacy.chmod(0o755)
    (tmp_path / "directory.exe").mkdir()
    (tmp_path / "script.cmd").touch()
    monkeypatch.setenv("CODEX_CLI_PATH", invalid if invalid == "relative.exe" else str(tmp_path / invalid))
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", str(legacy))
    assert codex_discovery.find_codex_executable() == legacy.resolve()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows installation discovery")
def test_desktop_runtime_roots_include_local_app_data_openai_bin(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    roots = _RUNTIME_ROOTS()
    assert roots[0] == Path("F:/CodexData/desktop-runtime/Codex/bin")
    assert tmp_path / "OpenAI" / "Codex" / "bin" in roots


@pytest.mark.skipif(sys.platform != "win32", reason="Windows installation discovery")
def test_newest_desktop_runtime_precedes_path_and_extension_alpha(tmp_path, monkeypatch):
    roots = [tmp_path / "desktop-runtime", tmp_path / "localappdata"]
    older = roots[0] / "0.120.0" / "nested" / "codex.exe"
    newest = roots[1] / "0.121.0" / "nested" / "codex.exe"
    extension = tmp_path / "openai.chatgpt-0.90-alpha" / "bin" / "codex.exe"
    for index, executable in enumerate((older, newest, extension), 1):
        executable.parent.mkdir(parents=True)
        executable.touch()
        os.utime(executable, ns=(index * 1_000_000_000,) * 2)
    monkeypatch.delenv("COC_ROOM_CODEX_EXECUTABLE", raising=False)
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: roots)
    monkeypatch.setattr(codex_discovery, "_extension_roots", lambda: [extension.parent])
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: extension)
    assert codex_discovery.find_codex_executable() == newest.resolve()


def test_runtime_equal_mtime_uses_numeric_version_order(tmp_path):
    paths = [tmp_path / version / CODEX_BINARY for version in ("0.9.0", "0.100.0")]
    for executable in paths:
        executable.parent.mkdir(parents=True)
        executable.touch()
        executable.chmod(0o755)
        os.utime(executable, ns=(1_000_000_000,) * 2)
    assert codex_discovery._newest_binary([tmp_path]) == paths[1].resolve()


def test_injected_runner_uses_only_its_explicit_label(monkeypatch):
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", "node.exe")
    monkeypatch.setattr(codex_discovery, "_path_executable", lambda: pytest.fail("injected label is not searched"))
    assert client.resolve_codex_executable("codex-test-double", runner=lambda: None) == "codex-test-double"


def test_injected_runner_never_uses_invalid_environment_as_program(monkeypatch):
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", "node.exe")
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(codex_discovery, "_extension_roots", lambda: [])
    monkeypatch.setattr(codex_discovery, "_runtime_roots", lambda: [])
    assert client.resolve_codex_executable(runner=lambda: None) == "codex"


@pytest.mark.parametrize("override_source", ["explicit", "environment"])
def test_real_path_skips_node_override_and_relative_codex_entries(
    bridge, tmp_path, monkeypatch, override_source,
):
    monkeypatch.chdir(tmp_path)
    path_dir = tmp_path / "absolute PATH tools"
    path_dir.mkdir()
    node = path_dir / "node.exe"
    node.touch()
    node.chmod(0o755)
    codex = path_dir / CODEX_BINARY
    codex.touch()
    codex.chmod(0o755)
    # CWD is never searched implicitly; relative PATH entries cannot hide the
    # valid absolute candidate, even when they contain an existing Codex.
    (tmp_path / CODEX_BINARY).touch()
    relative_dir = tmp_path / "relative"
    relative_dir.mkdir()
    (relative_dir / CODEX_BINARY).touch()
    monkeypatch.setenv("PATH", os.pathsep.join(("", "relative", str(path_dir))))
    monkeypatch.setenv("PATHEXT", ".CMD")
    monkeypatch.setenv("COC_ROOM_CODEX_EXECUTABLE", "node.exe")
    explicit = "node.exe" if override_source == "explicit" else "codex"
    assert not (tmp_path / "node.exe").exists()
    assert codex_discovery.find_codex_executable(explicit) == codex.resolve()
    assert bridge.find_codex_executable() == codex.resolve()
    for provider_class in PROVIDERS:
        assert Path(provider_class(executable=explicit)._resolve_executable()) == codex.resolve()
