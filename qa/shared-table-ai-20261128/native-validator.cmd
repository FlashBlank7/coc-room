@echo off
call "F:/CodeField/coc-room/scripts/windows-native-toolchain-env.cmd"
"F:/CodexData/package-cache/cargo/bin/cargo.exe" test --target x86_64-pc-windows-msvc --lib keeper_turn_accepts_closed_story_context_but_never_host_controls -- --nocapture
