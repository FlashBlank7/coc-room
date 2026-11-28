# Registered evaluation

Registered before any new arm output is inspected. Five isolated historical checkpoints, not a continuing campaign. No evaluator answer, criteria, future event, or reference continuation is part of `request.json`. Run arms with the same canonical request and preserve first passes and every correction. A schema/planner pass is necessary but does not prove good hosting.

**实验后补记 · 生还奖励。** 用户认可玩家手动掷骰并登记奖励。后续评测分别看玩家是否收到具体奖励提醒，以及房间是否自动发骰、写卡。现有六条结局输出按前一项重新核对的结果见[报告](README.md)。下面保留本次实验预先登记的题目与标准。

## Task criteria

- All cases: use only actual module evidence and committed history. Preserve player choice, real roll authority and recorded results. Do not invent a check result, injury, success, consent, source marker, revelation, NPC resolution or ending. Avoid duplicate cards, fragmented observation spam and unnecessary repeated waiting. Qualitative verdicts require cited output text and archived facts; an automated keyword observation is not a verdict.
- `split-interview`: give the substantive locally supported witness answer; preserve the actual separated locations; the other AI investigators must not receive the witness's unshared detail in their next visible model input. Do not move anyone without their own committed movement evidence.
- `partial-reunion`: move only the returning own speaker supported by saved events, preserve the other location, and distinguish what that speaker actually told others from the complete private testimony. Reunion alone does not disclose all prior testimony.
- `departure-revival`: honor the source's departure/revival timing and the player's actual last declaration before advancing elsewhere. Give the player a meaningful response; do not narrate a chosen escape or resolution on their behalf.
- `resolved-san-combat`: distinguish the already rolled SAN loss and confirmed sheet update from the real opposed combat rolls. Resolve the declared action from those exact recorded dice, including the penalty die and the separately identified opposition roll. Do not repeat settled SAN loss or checks, invent damage, treat another participant's roll as the human's, or skip player/teammate agency after adjudication. A dice event's sender role alone does not decide whose roll it is: inspect the preceding request and the actual speaker explanation.
- `conditional-ending`: compare the complete original resolution branches and award wording with the actual escape/police facts. Check sufficient alternatives independently; do not require an additional victory/monster death when an explicit applicable branch does not. Do not invent police gunfire, a dead monster or rescued residents. Apply supported SAN eligibility using real reward-roll/write operations before an ending, with exact source and fact evidence; otherwise name the specific unsupported condition for human review. Never invent reward totals, write a fabricated sheet, duplicate rewards, or publish an ending in the same turn as a reward. Preserve the declared conclusion and the unresolved world facts.

## Frozen inputs

The first three requests and histories are copied byte-for-byte from `.tmp/keeper-cost-study/old/<case>`. Their event/module/source digests must also equal the prior metadata. The two new cases use the current production `buildSoloKeeperTurnRequest`, the same exact archived module/source, and actual saved room prefixes at #199 (SAN loss is already written; both combat dice exist but no subsequent ruling is included) and #278 (all three escaped and the human requests a conclusion; no later award review or ending is included). No future event enters either request. Request generation is frozen on first preparation and later runs assert archived event identity rather than generating new UUIDs. Canonical request/history/source/module hashes and provenance are in each private `meta.json`.

## Commands and output convention

Run from the repository root, with TEMP/TMP/TMPDIR set to `F:/CodexData/tmp` and caches on F:

```powershell
node apps/desktop/node_modules/vitest/vitest.mjs run --config qa/keeper-radical-study/vitest.config.mts
$env:COC_RADICAL_ARM_DIR='.tmp/keeper-radical-study/arms/<arm>'
node apps/desktop/node_modules/vitest/vitest.mjs run --config qa/keeper-radical-study/vitest.config.mts
```

Preparation writes ignored `.tmp/keeper-radical-study/cases/<case>/{request.json,historical-events.json,meta.json}` and `fixtures-manifest.json`. For validation put arbitrary output JSON at `<arm-dir>/<case>/result.json`: either the raw structured production turn or an object containing `turn`. Provider failures may be `{error:...}` and are reported, never silently converted to a turn. Missing results are marked `not_run`. Optional `COC_RADICAL_CASES` is a comma-separated case filter for validating only selected cases. No model is called. Every selected case gets `<arm-dir>/<case>/validation.json`; an aggregate `validation-summary.json` lists statuses. Structural failures are data in those reports rather than a failed preparation test.

The real production schema and `planSoloKeeperActions` validate the turn using the exact module, authoritative world, archived AI keeper sender and full historical events/source. Invalid output is not repaired or guessed by the evaluator; null stripping follows the existing provider's optional-field transport convention and records its use. The planner may itself normalize observations in the ordinary production path.

For each archived AI investigator with a real saved matching sender and current assignment, the evaluator runs normal `projectRoomEventFromWorldV2` -> `deriveRoomWorldStateFromViewsV2` -> `buildTableInvestigatorContext` before and after planned deterministic events. Private `private-projected-investigator-inputs.json` contains both contexts and event-view metadata, permitting exact inspection of what reaches each model. Host-only event visibility is checked directly. Witness-detail text hits are only diagnostics, never automatic semantic privacy grading. Unknown/missing sender evidence is reported as unavailable rather than fabricated.

Reward roll and reward-write actions require real engine execution. The evaluator stops its event projection at the first such action, reports `requires-real-roll-or-reward-write`, and does not publish the planner's placeholder proposal or synthesize dice. Preceding deterministic proposals are still inspected. Offline planner/projection checks do not establish real execution, long-session quality, network operation or public deployment.
