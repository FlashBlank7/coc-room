# Shared seat media: protocol and session verification

Verified on the current uncommitted worktree on 2026-11-28. The project entry `F:/CodeField/coc-room` resolves to `F:/code/coc-room`. Development commands explicitly used `TEMP`, `TMP`, and `TMPDIR=F:/CodexData/tmp`, `npm_config_cache=F:/CodexData/package-cache`, and `XDG_CACHE_HOME=F:/CodexData/user-cache`; the observed .NET temporary directory was `F:/CodexData/tmp/`.

## Implemented contract

- `TableSeatV2.avatar`, `.cover`, and `.portrait` are optional image-only `AssetDescriptorV1` values. Existing events and saved cards without these fields still parse.
- `table.seat.image.updated` is a strictly validated public event with `{ tableSeatId, occupantSeatId, slot: 'avatar' | 'cover', asset: AssetDescriptorV1 | null, aiAssignmentId?: string }`. Only the human occupant may update their own human seat. Human room creators and keepers may manage AI images; the current AI assignment ID is mandatory. Empty seats and stale occupants/assignments are rejected.
- `table.seat.character.assigned.payload.portrait` is optional and nullable. Omitting it while editing the same character retains the current portrait. Replacing or removing the character clears an omitted old portrait. Explicit `null` clears it. Release and occupant changes clear all seat media.
- Remote image and portrait commands use existing scoped asset upload leases. The authority preflights ownership before upload and revalidates immediately before sequencing. MIME signatures are checked against the descriptor before publication; managed stores retain complete hash/decode verification.
- The same descriptor discovery feeds projected-member asset grants and authorization checks. New event references render as public status references. Transcript collection and HTML/Markdown export include image and portrait resources and descriptor metadata.

## Checks and observed results

- `pnpm --filter @coc-room/protocol build`: passed; distribution files rebuilt after final export changes.
- `pnpm --filter @coc-room/protocol exec vitest run test/event-log-v2.test.ts test/export-v2.test.ts`: 54 passed.
- `pnpm --filter @coc-room/desktop exec vitest run src/lib/transcript-assets-v2.test.ts src/network/RoomSessionV2.test.ts`: 26 passed.
- `pnpm --filter @coc-room/desktop check`: passed.

Focused new cases cover human ownership (including denial to a keeper editing another human), public visibility and strict payloads, non-image descriptors, AI generation changes and AI self-management denial, portrait retention/replacement/removal/release, replay, a real PNG byte upload through the in-memory transport, a separate portrait byte upload, reused-image caching, a peer's granted download, forged image MIME rejection without sequencing/grants, stale upload rejection after release, and exported/reference presentation from exact projected history.

Repository TypeScript implementations share `roomEventV2Schema`; no separate repository event allowlist required changes. Native authority storage validates generic event metadata, and relay application frames are opaque; no native/relay event allowlist required changes.

## Evidence limits

These are protocol and in-memory transport tests plus TypeScript/build checks. They do not establish browser usability, native packaged operation, actual WebRTC paths, or cross-machine availability. The root task owns browser/native integration acceptance and project knowledge-index updates. No commit or deployment was performed by this implementation subtask.
