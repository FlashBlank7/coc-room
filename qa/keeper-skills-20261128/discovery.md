# Existing CoC Keeper skills: discovery and frozen artifacts

Observed 2026-11-28, for the CoC Room Keeper study. This is discovery/static review, **not a claim that any candidate plays well or follows every CoC7 rule**. Actual same-model tests belong to the study runner and results. No third-party script was executed and no skill was installed globally.

## Reproducible primary candidates

| Candidate | Exact upstream revision | Entry SHA-256 | Selection |
| --- | --- | --- | --- |
| [anamaxlec/COC-TRPG-Skill](https://github.com/anamaxlec/COC-TRPG-Skill) | `a18037b5e67f2a2caf08b3d97a37dd4cd575bba3` | `f5f7b8156c82b2bf036086cacfaf197f39d9a55d015754a6eba71283c792004c` | Primary: Chinese CoC7 Keeper protocol plus focused checks/SAN references; compact root and actual author-owned conversation evaluation fixtures. |
| [SumanasJ/coc-kp-host](https://github.com/SumanasJ/coc-kp-host) | `9fedf60613b5f4c599a4128f6ce1d5da5bfebaaf` | `e9cbf22a49b790bdceb10abaddfcf3cb76266eff4c53d1b1e2abfac72dc5645b` | Primary: Chinese Keeper pacing, scenario canon checks, player agency, NPC knowledge separation and split-party play; actual Codex/Claude skill. |

All paths below are rooted in `F:/CodeField/coc-room/`:

- Candidate A: `.tmp/keeper-skill-study/thirdparty/COC-TRPG-Skill/`.
- Candidate B: `.tmp/keeper-skill-study/thirdparty/coc-kp-host/`.
- Additional house-rule comparator (measured separately from the standard-rule candidates): `.tmp/keeper-skill-study/thirdparty/sablea-coc-keeper-skill/`.

`.tmp/keeper-skill-study/thirdparty/COC-TRPG-Skill/SKILL.md` is confirmed ignored by git. The other candidates share that ignored directory. Third-party text remains there; this QA report contains only descriptions/provenance.

### A: COC-TRPG-Skill

Verified original files: [entry](https://github.com/anamaxlec/COC-TRPG-Skill/blob/a18037b5e67f2a2caf08b3d97a37dd4cd575bba3/SKILL.md), [checks/SAN reference](https://github.com/anamaxlec/COC-TRPG-Skill/blob/a18037b5e67f2a2caf08b3d97a37dd4cd575bba3/references/checks_and_san.md), [Keeper style](https://github.com/anamaxlec/COC-TRPG-Skill/blob/a18037b5e67f2a2caf08b3d97a37dd4cd575bba3/references/keeper_style.md), [license](https://github.com/anamaxlec/COC-TRPG-Skill/blob/a18037b5e67f2a2caf08b3d97a37dd4cd575bba3/LICENSE).

The root is 9,813 bytes. A genuine `SKILL.md` has frontmatter, natural-language triggers, scoped reference loading, tool protocols, player/public vs Keeper/private memory, and explicit rule uncertainty. It supports both interactive hosting and rules questions. It says not to invent random results and asks the player to roll when tools are unavailable. `checks_and_san.md` explicitly distinguishes day-start SAN, cumulative loss, single-loss INT checks, normal opposed rolls and melee exceptions. This makes it a strong candidate for fixed supplied dice and abstract tabletop adjudication.

Author installation: clone/copy the repository to `~/.agents/skills/coc-trpg-skill`, or project `.agents/skills/coc-trpg-skill`; the README includes Windows PowerShell instructions. Invocation is `克总发糖` or a natural-language request to be Keeper. Python 3.8+ is requested for scripts. We did **not** perform the installation, run its tools, or activate GitHub memory sync. A text-only test cannot establish that those tools work.

License: repository-owned code/docs are MIT. **Not all assets are MIT**: `assets/scenarios/ancient-city/` is separately documented as CC BY-NC-SA 4.0. Its `NOTICE.md` is retained in the ignored study snapshot. Do not use those scenarios as commercially reusable MIT fixtures. They are unnecessary to this abstract Keeper test and should not be loaded.

Author tests: `tests/keeper_evals/README.md` and `cases.json` are present. They cover NPC questions, private hooks, failures, future-event changes and resuming state. The author describes separate fresh model calls and independent judging, with missing results not counted as passes. This study has only read the fixtures; no author test was run, and their expected answers should not be added to the evaluated prompt.

### B: coc-kp-host

Verified original files: [entry](https://github.com/SumanasJ/coc-kp-host/blob/9fedf60613b5f4c599a4128f6ce1d5da5bfebaaf/SKILL.md), [rules reference](https://github.com/SumanasJ/coc-kp-host/blob/9fedf60613b5f4c599a4128f6ce1d5da5bfebaaf/references/rules_reference.md), [gameplay style](https://github.com/SumanasJ/coc-kp-host/blob/9fedf60613b5f4c599a4128f6ce1d5da5bfebaaf/references/gameplay_style.md), [license](https://github.com/SumanasJ/coc-kp-host/blob/9fedf60613b5f4c599a4128f6ce1d5da5bfebaaf/LICENSE).

The root is 42,483 bytes. This is a real installable skill, not merely a game-system repository or a roleplay prompt webpage: root frontmatter, `agents/openai.yaml` listed upstream, references and dice/music scripts. The core favors a single short beat, stops at player reactions, separates PC/NPC knowledge and supports party splitting. `rules_reference.md` covers opposed/combined checks, bonus/penalty dice, pushing and SAN/madness.

Static concerns to test rather than silently fix: its indefinite-insanity wording uses a fifth of **current SAN** within a game day, whereas candidate A explicitly uses day-start SAN. Its large root can consume more context; no token/cost claim is inferred from byte length. Music/browser control and workspace persistence are core upstream features, so disabling scripts/side effects for a shared text harness is an explicit adaptation, not full native-skill validation.

Author installation: copy `coc-kp-host` to `~/.codex/skills/coc-kp-host` or `~/.claude/skills/coc-kp-host`, then restart host. Invocation: `/coc-kp-host`, or request that it privately prepare an uploaded module. Music control is mainly macOS and degrades elsewhere. License is MIT. README claims end-to-end scenario validation; that is an author claim, not independent evidence from this study.

## Search scope and exclusions

Local read-only search: `rg -l -i 'call of cthulhu|克苏鲁|守秘人|coc7|coc 7' F:/CodexData/.codex/skills F:/CodexData/.codex/plugins/cache -g SKILL.md -g '*.md'` returned no matches. This establishes no match in those installed directories at search time, not that the whole machine has no relevant artifact.

Public searches included `"SKILL.md" "Call of Cthulhu"`, `"SKILL.md" 守秘人`, `"守秘人" "SKILL.md" github`, `site:skills.sh cthulhu`, `site:skills.sh "coc-keeper"`, and exact candidate names. No directly relevant skills.sh indexed hit was found; this is a search limitation, not proof of absence. Search engines surfaced the following real alternatives and false positives:

| Source | Actual category | Why not one of the two main candidates |
| --- | --- | --- |
| [sablea/coc-keeper-skill](https://github.com/sablea/coc-keeper-skill) | Actual Hermes Agent skill, MIT root LICENSE plus separate NOTICE | Fixed **house rule 3**: critical 01–05, fumble 96–100 regardless of skill; refuses rule changes; all clues require checks; 800–2000 Chinese characters and five options per turn. Explicitly unsuitable as unmodified standard-CoC7 correctness candidate. Frozen at `3857d019ba003469e5c25dffccd03fa0012291ac`; entry SHA-256 `87858dd35117b587237a7f7e9ef693f248dee8c44a0f05d30b83447d030f66ee`. Can serve as house-rule contrast if labeled. NOTICE describes non-commercial intended use; do not erase that qualification by quoting MIT alone. |
| [ycqaq233/coc-keeper on ClawHub](https://clawhub.ai/ycqaq233/skills/coc-keeper) and [360 page](https://skillhub.360.com/skills/coc-keeper) | Actual skill listing/body: CoC7, rules directory, dice, prep/session state | Relevant third candidate, but artifact version/provenance not frozen. ClawHub displayed v1.0.0/MIT-0, while 360 displayed metadata 0.2.0. Direct GitHub `ycqaq233/coc-keeper` and guessed `openclaw/skills/...` raw paths returned 404. Do not call these versions identical or install unseen scripts. Author command shown: `openclaw skills install @ycqaq233/coc-keeper`. |
| [coc-helper on 360](https://skillhub.360.com/skills/coc-helper) | Actual skill listing for a command-line rules/dice assistant | Strong rules-tool lead (seed/json, SAN, investigator state), but less directly a natural-language Keeper; exact upstream artifact/license not frozen. Search noise also included unrelated Clash of Clans `coc-helper` projects. |
| [lzj124/hermes-coc-game-manager](https://github.com/lzj124/hermes-coc-game-manager) | Actual Hermes skill with structured scenario/state engine | Relevant, but heavily requires Python `game.py resume/node/found` state machine. A script-free prompt comparison would omit its main mechanism. Keep for tool-harness follow-up rather than equating with text-only main candidates. |
| [wusaki0723/coc-tabletop](https://github.com/wusaki0723/coc-tabletop) | MCP/Cloudflare Worker infrastructure **plus** actual `skills/coc-kp/SKILL.md` and player skill | Not merely a plugin, but KP skill says it derives from SumanasJ/coc-kp-host; prefer original primary candidate and avoid deploying worker/GitHub Issues side effects for this test. |
| [day-day-white/trpg-designer-skill](https://github.com/day-day-white/trpg-designer-skill) | Actual multi-system scenario-design skill | Assists module writing rather than running a CoC7 Keeper turn; wrong evaluation target. |
| [RuichiXu/coc-keeper](https://github.com/RuichiXu/coc-keeper) | DeepSeek Harness plugin/standalone application | Functional AI KP application and injected prompts, not itself an existing standalone Keeper SKILL candidate; host/tooling confounds a same-model skill comparison. |
| [LLLin000/coc-keeper-runtime](https://github.com/LLLin000/coc-keeper-runtime) | Discord-native AI Keeper runtime | Application/runtime, not a frozen standalone `SKILL.md` candidate. |
| [rpgprompts Call of Cthulhu](https://www.rpgprompts.com/post/call-of-cthulhu-chatgpt-prompt) | Hosted roleplay prompt referenced by sablea | Prompt is not an installable skill package. It may explain stylistic ancestry, not an independently verified skill candidate here. |
| [Sigrix spooky-one-shot](https://sigrix.io/skill/spooky-one-shot) | Advertised portable `SKILL.md`, preview-only body | Multi-system horror adventure authoring, body not accessible in preview, license not stated; not primary Keeper/rules evidence. |
| [apoapostolov/Call-of-Cthulhu-Character-Creator](https://github.com/apoapostolov/Call-of-Cthulhu-Character-Creator) | Character-sheet app/development instructions | Third-party search results called AGENTS.md a skill; this is not evidence for a Keeper skill and was not adopted. |

These exclusions are about applicability/provenance for this study, not judgments that the projects are unsafe or poor products.

## Frozen snapshot and byte verification

For each downloaded candidate folder, `tree.json` is the GitHub recursive tree at the exact commit; `checksums.json` lists original path, bytes, SHA-256, expected Git blob, actual `git hash-object --no-filters` value and equality. Final verification: A 30 files / 0 mismatches; B 9 / 0; sablea 17 / 0 including NOTICE. A portable combined metadata-only manifest is saved alongside this report as `thirdparty-checksums.json`. Only markdown, LICENSE, the JSON evaluation fixtures, and NOTICE were fetched; **scripts were not fetched or executed**. No credentials, user module text, email or third-party model endpoints were used for discovery.

To reproduce the snapshot, GET these public APIs (no authentication required when quota is available):

1. `https://api.github.com/repos/<owner>/<repo>/git/trees/<full-commit>?recursive=1`.
2. For a `type: blob` entry matching the selected markdown/LICENSE/NOTICE/test-JSON policy, GET `https://raw.githubusercontent.com/<owner>/<repo>/<full-commit>/<path>` and save bytes directly.
3. Run `git hash-object --no-filters -- <saved-file>` and compare to the tree entry's `sha`; compute SHA-256 independently with `Get-FileHash`.

The available GitHub connector was tried first and returned reauthentication required. Read-only unauthenticated public REST/raw endpoints worked, so no account reconnection was needed and no installation command was run. All shell processes set `TEMP`, `TMP`, `TMPDIR` to `F:/CodexData/tmp`; downloaded files are within the project's F-drive junction-backed worktree.

## Evaluation boundary

Use the same model, reasoning setting, scene/state, fixed dice, tools and response constraint for baseline and skill conditions. Record the full actual loaded file list and hashes. To preserve upstream behavior, keep the original skill text intact; make the harness boundary explicit: third-party scripts disabled, fixed dice supplied externally, no external effects, campaign state provided by the test. This tests the **instruction/reference contribution**; it does not test a native installation, script correctness, live random rolls, save/resume implementation, music or images.

Do not use author evaluation expected answers inside generation context, and do not treat their existing tests/README validation claims as independent results. Keep model outputs anonymous before judging; report individual rule/agency/privacy failures with evidence. A positive prompt-only result supports considering an integration, not automatically installing or publishing third-party content.

Discovery role: delegated read-only research; no further subagents, application changes, commits or global configuration changes. Model/service billing evidence unavailable here; no cost claim made. Memory quick pass only oriented the repository and prior unfinished model-study boundary, not candidate selection or current factual verification.
