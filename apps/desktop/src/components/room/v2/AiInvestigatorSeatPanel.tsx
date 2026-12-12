import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { Coc7Character, RoomWorldStateV2, TableSeatV2 } from "@coc-room/protocol";
import { resolveVintagePortraitForSeat } from "../../../assets/seat-portraits";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { evaluateCharacterReadiness } from "../../../lib/character-creation-guidance";
import { codexImageExecutor } from "../../../lib/codex-image-executor";
import { assertTableSeatUnchanged, characterAssignmentConditions, libraryCardForTable, prepareGeneratedCharacter } from "../../../lib/table-seating";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { CharacterAiRequestsContext } from "../../characters/HostCharacterRequests";
import { createWorkbenchCharacter, prepareWorkbenchCharacter, roomScenarioForWorkbench, workbenchScenarioLines,
  type WorkbenchSeatBaseline } from "../../characters/wizard/useCharacterWorkbench";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { sessionCanKeep } from "./table-authority-ui";

export interface AiInvestigatorSeatPanelProps {
  roomSession: RoomSessionV2;
  tableSeat: TableSeatV2;
  seatedInvestigators: Array<{
    displayName: string;
    occupation?: string;
    topSkills?: string[];
  }>;
  onPickFromLibrary: () => void;
  onClose: () => void;
  onSeated?: (characterId: string) => void;
}

const niches = [
  { concept: "法医", coverage: "医疗与伤势判断", match: /医|急救|护士|护理|medicine|first aid|physician|doctor|surgeon/i },
  { concept: "报社记者", coverage: "线索走访与访问", match: /记者|侦探|警察|侦查|说服|话术|reporter|journal|detective|spot hidden|persuade/i },
  { concept: "古籍学者", coverage: "文献与学术考证", match: /学者|教授|古籍|历史|考古|图书馆|scholar|professor|history|library use|archaeology/i },
  { concept: "民俗研究者", coverage: "民俗与神秘学", match: /民俗|神秘学|人类学|folk|occult|anthropology/i },
] as const;

export function summarizeInvestigatorParty(investigators: AiInvestigatorSeatPanelProps["seatedInvestigators"]) {
  const coverage = investigators.flatMap(person => [person.occupation ?? "", ...(person.topSkills ?? [])]);
  const missing = niches.filter(niche => !coverage.some(value => niche.match.test(value))).slice(0, 3);
  return {
    concepts: missing.map(niche => niche.concept),
    summary: missing.length
      ? `现有职业和主力技能尚未明确覆盖${missing.map(niche => niche.coverage).join("、")}。`
      : "现有职业和主力技能已覆盖这些方向，可以按想玩的角色构想补位。",
  };
}

type Flight = { controller: AbortController; startedAt: number; phase: "generating" | "seating" };
type Candidate = { character: Coc7Character; baseline: WorkbenchSeatBaseline; scenarioKey: string };
const allFields = { identity: true, characteristics: true, occupationAndSkills: true, weaponsAndGear: true, backstory: true };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const scenarioKey = (world: RoomWorldStateV2) => JSON.stringify(roomScenarioForWorkbench(world));

export function AiInvestigatorSeatPanel({
  roomSession, tableSeat, seatedInvestigators, onPickFromLibrary, onClose, onSeated,
}: AiInvestigatorSeatPanelProps): JSX.Element {
  const ai = useContext(CharacterAiRequestsContext);
  const world = roomSession.world;
  const { context } = roomScenarioForWorkbench(world);
  const party = summarizeInvestigatorParty(seatedInvestigators);
  const seated = tableSeat.characterId ? world.latestCharacters.get(tableSeat.characterId) : undefined;
  const [concept, setConcept] = useState("");
  const [candidate, setCandidate] = useState<Candidate>();
  const [flight, setFlight] = useState<Flight>();
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [portraitBusy, setPortraitBusy] = useState(false);
  const [imageAvailable, setImageAvailable] = useState(false);
  const active = useRef<Flight>();
  const imageActive = useRef<AbortController>();
  const tableSeatId = tableSeat.tableSeatId;
  const canManage = roomSession.isHost || sessionCanKeep(roomSession);
  const eligible = !tableSeat.occupantSeatId || (tableSeat.occupantKind === "ai" && tableSeat.gameRole === "investigator");
  const authorization = { roomId: roomSession.room.id, seatId: roomSession.localSeat.seatId };

  useLayoutEffect(() => {
    setCandidate(undefined);
    setFlight(undefined);
    setPortraitBusy(false);
    setConcept("");
    setError("");
    return () => {
      active.current?.controller.abort();
      active.current = undefined;
      imageActive.current?.abort();
      imageActive.current = undefined;
    };
  }, [roomSession, tableSeatId]);
  useEffect(() => {
    if (!flight) return;
    const tick = () => setElapsed(Math.floor((Date.now() - flight.startedAt) / 1000));
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [flight]);
  useEffect(() => {
    let alive = true;
    setImageAvailable(false);
    if (seated && canManage) {
      void codexImageExecutor.capabilities(authorization).then(value => {
        if (alive) setImageAvailable(value.installed && value.compatible && value.authenticated && value.imageGeneration);
      }).catch(() => { /* Text generation and the bundled portrait remain available. */ });
    }
    return () => { alive = false; };
  }, [authorization.roomId, authorization.seatId, seated?.id, canManage]);

  const liveWorld = (job: Flight, expectedScenario: string) => {
    if (active.current !== job || job.controller.signal.aborted || !roomSession.isAuthenticated) throw new Error("生成已取消或房间已断开。");
    const latest = roomSession.world;
    if (scenarioKey(latest) !== expectedScenario) throw new Error("本桌公开背景已更新，请按新背景重新生成。");
    return latest;
  };
  const start = (phase: Flight["phase"]) => {
    const job = { controller: new AbortController(), startedAt: Date.now(), phase };
    active.current = job;
    setFlight(job);
    setElapsed(0);
    setError("");
    return job;
  };
  const finish = (job: Flight) => {
    if (active.current !== job) return;
    active.current = undefined;
    setFlight(undefined);
  };
  const stop = () => {
    const job = active.current;
    if (job?.phase !== "generating") return;
    job.controller.abort();
    finish(job);
  };

  const applyCandidate = async (draft: Candidate, job: Flight) => {
    if (draft.baseline.seat.tableSeatId !== tableSeatId) throw new Error("席位已切换，请重新生成。");
    let latest = liveWorld(job, draft.scenarioKey);
    let seat = assertTableSeatUnchanged(draft.baseline.seat, latest, draft.baseline.conditions);
    const repository = await getRepository();
    latest = liveWorld(job, draft.scenarioKey);
    seat = assertTableSeatUnchanged(draft.baseline.seat, latest, draft.baseline.conditions);
    const timestamp = new Date().toISOString();
    const record: PersonalCharacterV2 = { characterId: draft.character.id, revision: 1,
      character: draft.character, privateNotes: "", createdAt: timestamp, updatedAt: timestamp };
    await repository.savePersonalCharacterV2(record);
    latest = liveWorld(job, draft.scenarioKey);
    seat = assertTableSeatUnchanged(draft.baseline.seat, latest, draft.baseline.conditions);
    if (!seat.occupantSeatId) {
      const commandId = crypto.randomUUID();
      await roomSession.submitConfirmed({ type: "table.seat.ai.assigned", audience: { kind: "room" }, payload: {
        tableSeatId, gameRole: "investigator", displayName: draft.character.name.slice(0, 80),
      } }, commandId);
      // Only the AI installed by this command may receive the generated card.
      let confirmed: TableSeatV2 | undefined;
      for (let attempt = 0; !confirmed && attempt < 30; attempt++) {
        liveWorld(job, draft.scenarioKey);
        const projection = roomSession.projectForSeat(roomSession.localSeat.seatId);
        const event = projection.views.find(view => view.view === "full" && view.event.type === "table.seat.ai.assigned"
          && view.event.causedByCommandId === commandId);
        if (event?.view === "full") {
          const current = projection.world.tableSeats.get(tableSeatId);
          if (!current || current.aiAssignmentId !== event.event.eventId
            || projection.world.seatEpochs.get(tableSeatId) !== event.event.sequence) {
            throw new Error("AI 席位已变动，生成的角色仍保留在个人库。");
          }
          latest = projection.world;
          confirmed = current;
        } else await new Promise(resolve => window.setTimeout(resolve, 100));
      }
      if (!confirmed) throw new Error("尚未收到 AI 席位确认，生成的角色仍保留在个人库。");
      seat = confirmed;
    }
    const character = libraryCardForTable(record, seat, latest);
    await roomSession.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: {
      tableSeatId, character, ...characterAssignmentConditions(latest, seat, character.id),
      ...(seat.characterId && { expectedCharacterId: seat.characterId }),
    } });
    if (active.current === job) {
      setCandidate(undefined);
      onSeated?.(character.id);
    }
  };

  const generate = async () => {
    if (active.current || imageActive.current || !ai || !canManage || !eligible || !roomSession.isAuthenticated) return;
    const job = start("generating");
    setCandidate(undefined);
    try {
      const latest = roomSession.world;
      const conditions = characterAssignmentConditions(latest, tableSeat);
      const seat = assertTableSeatUnchanged(tableSeat, latest, conditions);
      const expectedScenario = scenarioKey(latest);
      const { context, briefing } = roomScenarioForWorkbench(latest);
      const base = createWorkbenchCharacter(seat.occupantSeatId ?? seat.keeperSeatId, "AI 调查员");
      const request = {
        draftId: base.id, baselineRevision: 0, mask: allFields, randomMode: !concept.trim(),
        prompt: [
          "塑造一位可以立即入座的 CoC 7 调查员。按公开时代和背景构思，优先补足同桌调查员的技能缺口。",
          ...workbenchScenarioLines(context),
          ...seatedInvestigators.map(person => [person.displayName, person.occupation, person.topSkills?.join("、")].filter(Boolean).join(" · ")),
          party.summary,
          concept.trim() ? `想要的构想：${concept.trim()}` : `自行选择构想${party.concepts.length ? `，可参考 ${party.concepts.join(" / ")}` : ""}。`,
          seated ? `请提出与现有「${seated.name} · ${seated.occupation}」明显不同的构想。` : "",
        ].filter(Boolean).join("\n").slice(0, 20_000),
        roomScenarioPublicContext: context,
      };
      const result = await ai.complete(request, base, () => active.current === job && !job.controller.signal.aborted ? request : undefined,
        { signal: job.controller.signal, draftId: base.id, baselineRevision: 0 });
      assertTableSeatUnchanged(seat, liveWorld(job, expectedScenario), conditions);
      const prepared = prepareGeneratedCharacter(result.character, briefing);
      const readiness = evaluateCharacterReadiness(prepared, briefing);
      if (!readiness.ready) throw new Error(readiness.errors[0]);
      const next = { character: prepareWorkbenchCharacter({ ...prepared, id: base.id }, base.ownerPeerId),
        baseline: { seat, conditions }, scenarioKey: expectedScenario };
      if (seat.characterId) setCandidate(next);
      else {
        job.phase = "seating";
        setFlight({ ...job });
        await applyCandidate(next, job);
      }
    } catch (cause) { if (active.current === job) setError(message(cause)); }
    finally { finish(job); }
  };

  const confirmReplacement = async () => {
    if (!candidate || active.current || imageActive.current || !canManage || !eligible) return;
    const job = start("seating");
    try { await applyCandidate(candidate, job); }
    catch (cause) { if (active.current === job) { setCandidate(undefined); setError(message(cause)); } }
    finally { finish(job); }
  };

  const generatePortrait = async () => {
    if (!seated || !imageAvailable || active.current || imageActive.current || !tableSeat.occupantSeatId) return;
    const controller = new AbortController();
    imageActive.current = controller;
    setPortraitBusy(true);
    setError("");
    try {
      const conditions = characterAssignmentConditions(roomSession.world, tableSeat);
      assertTableSeatUnchanged(tableSeat, roomSession.world, conditions);
      const result = await codexImageExecutor.generateDraft({
        kind: "character", aspectRatio: "portrait", style: "1920s sepia portrait, art deco brass accents, textured noir illustration",
        description: [seated.name, seated.occupation, seated.background.personalDescription].filter(Boolean).join(" · ").slice(0, 4_000),
      }, authorization);
      if (controller.signal.aborted) return;
      const current = assertTableSeatUnchanged(tableSeat, roomSession.world, conditions);
      await roomSession.submitConfirmed({ type: "table.seat.image.updated", audience: { kind: "room" }, payload: {
        tableSeatId, occupantSeatId: current.occupantSeatId!, aiAssignmentId: current.aiAssignmentId, slot: "avatar", asset: result.asset,
      } });
    } catch (cause) { if (!controller.signal.aborted) setError(message(cause)); }
    finally {
      if (imageActive.current === controller) { imageActive.current = undefined; setPortraitBusy(false); }
    }
  };

  const shown = candidate?.character ?? seated;
  const vintage = resolveVintagePortraitForSeat({ occupation: shown?.occupation, occupantKind: "ai", seed: tableSeatId });
  const busy = Boolean(flight) || portraitBusy;
  const publicLines = workbenchScenarioLines(context);
  return <section aria-label="AI 队友一键塑造" className="grid gap-4 rounded-xl border border-brass/30 bg-zinc-950/55 p-4">
    <div className="flex gap-4">
      <img src={vintage.dataUri} alt={`${vintage.label} · 年代肖像`} className="size-24 shrink-0 rounded-lg border border-brass/35 object-cover" />
      <div className="min-w-0 space-y-1">
        <h3 className="font-serif text-lg text-brass">{shown?.name || "为本桌塑造一位 AI 队友"}</h3>
        {shown && <p className="text-sm text-zinc-300">{shown.occupation}{candidate ? " · 待确认的新构想" : " · 已入座"}</p>}
        {shown?.background.personalDescription && <p className="line-clamp-3 text-sm text-zinc-400">{shown.background.personalDescription}</p>}
        {publicLines.length > 0 && <details className="text-sm text-zinc-400"><summary className="cursor-pointer text-brass">本团公开时空</summary>
          {publicLines.map((line, index) => <p className="whitespace-pre-wrap" key={index}>{line}</p>)}
        </details>}
      </div>
    </div>
    <div className="space-y-2">
      <p className="text-sm text-zinc-300">{party.summary}</p>
      <div className="flex flex-wrap gap-2">{party.concepts.map(item => <Button type="button" variant="secondary" key={item} disabled={busy}
        onClick={() => setConcept(item)}>{item}</Button>)}</div>
    </div>
    <label className="grid gap-1 text-sm">想要的构想（可选）
      <Input maxLength={240} value={concept} disabled={busy} onChange={event => setConcept(event.target.value)} placeholder="例如：落魄但医术高超的老军医" />
    </label>
    {flight && <div role="status" className="flex items-center gap-2 text-sm text-brass">
      <Loader2 aria-hidden="true" size={16} className="animate-spin" />{flight.phase === "generating" ? "正在塑造 AI 调查员" : "正在确认入座"} · 已用 {elapsed} 秒
    </div>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    {candidate && <p className="text-xs text-zinc-400">当前席位的角色仍在桌上，确认后才会换卡。</p>}
    <div className="flex flex-wrap gap-2">
      {flight?.phase === "generating" ? <Button type="button" variant="secondary" onClick={stop}>停止生成</Button>
        : <Button type="button" disabled={busy || !ai || !canManage || !eligible || !roomSession.isAuthenticated} onClick={() => void generate()}>
          {seated ? "🎲 换一个构想" : "✨ 结合本团背景生成并入座"}
        </Button>}
      {candidate && <Button type="button" disabled={busy} onClick={() => void confirmReplacement()}>确认换卡并入座</Button>}
      {seated && <Button type="button" variant="secondary" disabled={busy || !imageAvailable}
        onClick={() => void generatePortrait()}>{portraitBusy ? "正在绘制…" : "🎨 一键绘制专属头像"}</Button>}
      <Button type="button" variant="secondary" disabled={busy} onClick={onPickFromLibrary}>📁 从已有角色库指派</Button>
      <Button type="button" variant="ghost" disabled={busy && flight?.phase !== "generating"} onClick={() => { stop(); onClose(); }}>返回席位</Button>
    </div>
    {!ai && <p className="text-xs text-zinc-400">当前没有 AI 车卡连接，仍可从已有角色库指派。</p>}
    {seated && !imageAvailable && <p className="text-xs text-zinc-400">本机生图当前不可用，座位仍可使用内置年代肖像。</p>}
  </section>;
}
