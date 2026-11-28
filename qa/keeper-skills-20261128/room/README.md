# Actual shared-room Keeper verification

2026-11-28, `gpt-6.2-sol` through the running `http://127.0.0.1:19803` development bridge. The updated two skill entry files and `references/rules.md` existed before the first model request; their actual SHA-256 values are recorded in `result.json`.

**Result: passed.** Three actual model requests, 19 authoritative room events, 49.65 seconds inside the test. Vitest: one test passed. `pnpm --filter @coc-room/desktop check` also exited 0. The model was not mocked; the dice were neither seeded nor overridden.

The original micro-module 《雨夜寄存柜》 was created for this QA. It contains no user module or third-party scenario text. It uses one human-controlled investigator seat and one AI Keeper in an isolated `MemoryRepository` authority. The test runs production `TableAiEngine`, `RoomSessionV2`, provider output validation/planning and `rollDiceConfirmed`; its `runKeeper` dependency forwards requests through the actual development bridge and only records the raw response. A no-op transport keeps this temporary room local. This verifies the live model/authority integration, not browser layout, relay, WebRTC, another computer or an installed desktop package.

Observed sequence:

1. The investigator says they stand at the waiting-room door and look. KP publishes the red umbrella and locked cabinets through a public `showScene`/`entity.upserted` event. No check is requested for this obvious fact. Opening narration and scene are both player-facing outputs, and both are included in assertions.
2. The investigator chooses to inspect the inner gap of cabinet 7 and explicitly waits to roll. KP emits a regular 侦查 check, target 60, with a failed-search/time consequence. A real `check.requested` and `check.authorized` are committed. Before the human action there are **zero `dice.result` events**, and the hidden note/identity/object have not been revealed.
3. The human seat calls the ordinary room `rollDiceConfirmed`. The authority rolls **42 vs 60**, regular success. There is exactly **one** dice result from `seat-host` with `gameRole: investigator`. KP then emits `checkOutcome` for that request and reveals only the note permitted by success. It does not reveal the deeper identity 顾远 or blue glass bead.

The raw final response says the investigator sees the note and stops; it does not decide that the player follows the instruction, leaves, spends Luck, pushes, or closes the story. The note is published in a separate `fact` operation rather than being duplicated in narration. No further model call is triggered merely to obtain a more literary rendering.

Evidence:

- `result.json`: complete original QA module, skill hashes, original model envelopes and context, three returned turn objects, snapshots and all authority events. Local bridge token is not stored.
- `first-opening-assertion.json`: preserved first actual opening attempt. Its model output already publicly showed the red umbrella in `showScene`, but the first harness incorrectly checked only `chat.message`, causing a false failure. The harness was corrected to inspect all AI public event payloads. This is a QA assertion error, not a model/product defect.
- Test: `apps/desktop/src/ai/keeper-skills-room.live.test.ts`.

Two setup attempts before the first model request corrected the reference path and reused the room's automatically occupied human seat. They made no model request. Total real requests for this QA were **four**: the preserved opening plus the final three-turn flow. The final run alone does not cover failed rolls or all CoC rules.

Reproduce explicitly (invokes the configured real model connection):

```powershell
$env:TEMP='F:/CodexData/tmp'
$env:TMP='F:/CodexData/tmp'
$env:TMPDIR='F:/CodexData/tmp'
$env:npm_config_cache='F:/CodexData/package-cache/npm'
$env:XDG_CACHE_HOME='F:/CodexData/user-cache'
$env:COC_KEEPER_SKILLS_ROOM_LIVE='1'
pnpm --filter @coc-room/desktop exec vitest run src/ai/keeper-skills-room.live.test.ts --reporter=verbose
```

The test is opt-in and skipped in routine runs. A new execution overwrites `result.json`; preserve a copy when comparing revisions. No production file was changed by this verification agent.
