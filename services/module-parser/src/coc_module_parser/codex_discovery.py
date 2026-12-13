"""Host-only Codex discovery, importable without parser dependencies."""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Iterable


def _executable(value: str | os.PathLike[str] | None) -> Path | None:
    """Validate host paths without interpreting a command name through PATH."""
    if not value:
        return None
    path = Path(value)
    try:
        if not path.is_absolute() or not path.is_file():
            return None
        if sys.platform == "win32":
            if path.suffix.casefold() != ".exe":
                return None
        elif path.stat().st_mode & 0o111 == 0:
            return None
        return path.resolve(strict=True)
    except (OSError, ValueError):
        return None


def _newest_binary(roots: Iterable[Path]) -> Path | None:
    candidates: list[tuple[int, tuple[int, ...], str, Path]] = []
    for root in roots:
        # Do not follow installation symlinks or junction cycles. The root
        # itself may be a compatibility junction to an F-drive installation.
        for directory, names, files in os.walk(root, followlinks=False):
            names[:] = [name for name in names if not (
                (Path(directory) / name).is_symlink()
                or (Path(directory) / name).is_junction()
            )]
            for name in files:
                if name != ("codex.exe" if sys.platform == "win32" else "codex"):
                    continue
                path = Path(directory) / name
                try:
                    executable = _executable(path)
                    if executable is not None:
                        # 同时间戳安装按目录中的数值版本比较，避免 0.9 排在 0.100 之后。
                        versions = re.findall(r"\d+(?:\.\d+)+", str(path.parent))
                        version = tuple(int(part) for part in versions[-1].split(".")) if versions else ()
                        candidates.append((executable.stat().st_mtime_ns, version, str(executable), executable))
                except OSError:
                    continue
    return max(candidates)[3].resolve() if candidates else None


def _runtime_roots() -> list[Path]:
    local_app_data = os.environ.get("LOCALAPPDATA")
    roots = [Path("F:/CodexData/desktop-runtime/Codex/bin")]
    if local_app_data:
        roots.extend((
            Path(local_app_data) / "OpenAI" / "Codex" / "bin",
            Path(local_app_data) / "Programs" / "Codex",
        ))
    return roots


def _extension_roots() -> list[Path]:
    profile = os.environ.get("USERPROFILE") if sys.platform == "win32" else os.environ.get("HOME")
    extension_roots: list[Path] = []
    if profile:
        for editor in (".vscode", ".vscode-insiders", ".cursor", ".antigravity"):
            root = Path(profile) / editor / "extensions"
            extension_roots.extend(
                path / "bin"
                for path in root.glob("openai.chatgpt-*") if path.is_dir()
            )
    return extension_roots


def find_windows_codex_executable() -> Path | None:
    return _newest_binary(_runtime_roots()) or _newest_binary(_extension_roots())


def _path_executable() -> Path | None:
    binary = "codex.exe" if sys.platform == "win32" else "codex"
    # Do not inherit shutil.which's Windows CWD/PATHEXT expansion. Rust joins
    # only this binary to each PATH directory and validates absolute files.
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if sys.platform == "win32":
            directory = directory.strip('"')
        candidate = _executable(Path(directory) / binary)
        if candidate is not None:
            return candidate
    return None


def find_codex_executable(explicit: str | os.PathLike[str] | None = None) -> Path | None:
    """Resolve explicit host overrides, then desktop runtimes and fallback installs.

    Invalid explicit/environment values are skipped, never used as PATH names.
    Only the platform Codex binary is searched on PATH.
    """
    for value in (explicit, os.environ.get("CODEX_CLI_PATH"), os.environ.get("COC_ROOM_CODEX_EXECUTABLE")):
        candidate = _executable(value)
        if candidate is not None:
            return candidate
    # 桌面运行时先于 PATH 和编辑器 alpha，避免启动旧 CLI。
    if sys.platform == "win32":
        runtime = _newest_binary(_runtime_roots())
        if runtime is not None:
            return runtime
    direct = _path_executable()
    if direct is not None:
        return direct
    return _newest_binary(_extension_roots())
