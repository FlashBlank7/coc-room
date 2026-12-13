import { useMemo, useRef, useState } from "react";
import { isPregenSecretNoticeV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { validatePregenCharacterStats } from "../../../lib/rules/template-characters";
import { sessionCanKeep } from "./table-authority-ui";

type PublicPregen = NonNullable<NonNullable<RoomWorldStateV2["activeModule"]>["pregenDirectory"]>[number];
const statNames: Readonly<Record<string, string>> = { STR: "力量", CON: "体质", SIZ: "体型", DEX: "敏捷", APP: "外貌", INT: "智力", POW: "意志", EDU: "教育", LUCK: "幸运" };

export function PregenClaimDeck({ session, disabled }: { session: RoomSessionV2; disabled?: boolean }) {
  const module = session.world.activeModule;
  if (!module?.pregenDirectory?.length) return null;
  // 换模组或修订时丢弃未提交的定制，避免把上一张卡的姓名带到新卡。
  return <PregenDeck key={`${module.moduleId}:${module.revision}`} session={session} disabled={disabled} cards={module.pregenDirectory} />;
}

function PregenDeck({ session, disabled, cards }: { session: RoomSessionV2; disabled?: boolean; cards: readonly PublicPregen[] }) {
  const world = session.world;
  const localId = session.localSeat.seatId;
  const localChair = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === localId);
  const canClaim = world.sessionPhase === "pre_game" && session.gameRole === "investigator"
    && localChair?.occupantKind !== "ai" && !!localChair && !world.claimedPregenIdsBySeat.has(localId);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const selected = world.activeModule;
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(id); setError(undefined);
    try { await action(); }
    catch (cause) {
      const reason = cause instanceof Error ? cause.message : "";
      setError(/已被其他调查员领取|已被认领/.test(reason) ? "这张预设卡已被其他调查员领取，请选择另一张。"
        : /已变更|不符/.test(reason) ? "本桌模组或座位已变更，请重新核对。"
        : /核心属性|属性重复/.test(reason) ? "原卡属性不完整或重复，请 KP 核对后再认领。"
        : /技能数值冲突/.test(reason) ? "卡上同一项技能有不同数值，请让 KP 核对这张卡。"
        : "暂时无法确认认领状态，请先核对座位和角色卡。");
    }
    finally { inFlight.current = false; setBusy(undefined); }
  };
  return <section aria-label="模组预设角色" className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div><h2 className="font-serif text-xl text-amber-100">选择你的调查员</h2><p className="mt-1 text-sm text-zinc-400">翻开人物卡，找到你想扮演的那个人。</p></div>
      <span className="text-xs text-amber-200/60">{cards.length} 位预设角色</span>
    </div>
    {world.sessionPhase !== "pre_game" ? <p className="text-sm text-zinc-400">调查已经开始，预设角色认领已封存。</p>
      : world.claimedPregenIdsBySeat.has(localId) ? <p className="text-sm text-amber-200/80">你已认领角色。如需更换，请另一位 KP 解除认领。</p>
      : !canClaim && <p className="text-sm text-zinc-400">选择调查员分工后即可认领。</p>}
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {cards.map((card, index) => {
        const claimant = [...world.claimedPregenIdsBySeat].find(([, pregenId]) => pregenId === card.id)?.[0];
        const claimantName = claimant === localId ? session.localSeat.displayName : claimant ? world.members.get(claimant)?.displayName ?? "调查员" : undefined;
        const canRelease = !!claimant && claimant !== localId && sessionCanKeep(session) && world.sessionPhase === "pre_game";
        return <PregenCard key={card.id} card={card} index={index} claimantName={claimantName}
          blocked={!!disabled || !!busy || !canClaim || !!claimant} busy={busy === card.id} canRelease={canRelease}
          releaseBlocked={!!disabled || !!busy}
          onClaim={(overrides) => run(card.id, async () => {
            // 点击时重新读本桌，页面刚收到他人认领或换模组时不发送旧卡请求。
            const current = session.world;
            if (!current.activeModule || current.activeModule.moduleId !== selected?.moduleId || current.activeModule.revision !== selected?.revision
              || current.sessionPhase !== "pre_game" || current.claimedPregenIdsBySeat.has(localId)
              || [...current.claimedPregenIdsBySeat.values()].includes(card.id)) throw new Error("本桌角色安排已变更，请重新选择。");
            const chair = [...current.tableSeats.values()].find(seat => seat.occupantSeatId === localId);
            if (session.gameRole !== "investigator" || !chair || chair.occupantKind === "ai") throw new Error("请先选择调查员分工。");
            // 已带入的个人角色不能被误点覆盖；确认后仍须复核席位与角色版本。
            if (chair.characterId && !window.confirm("你的座位已有角色卡。认领预设角色将替换当前角色卡，是否继续？")) return;
            const latest = session.world;
            const latestChair = latest.tableSeats.get(chair.tableSeatId);
            if (latest.activeModule?.moduleId !== current.activeModule.moduleId || latest.activeModule.revision !== current.activeModule.revision
              || latest.sessionPhase !== "pre_game" || session.gameRole !== "investigator"
              || latest.claimedPregenIdsBySeat.has(localId) || [...latest.claimedPregenIdsBySeat.values()].includes(card.id)
              || latestChair?.occupantSeatId !== localId || latestChair.characterId !== chair.characterId
              || latest.seatEpochs.get(chair.tableSeatId) !== current.seatEpochs.get(chair.tableSeatId)
              || (chair.characterId && latest.characterRevisions.get(chair.characterId) !== current.characterRevisions.get(chair.characterId))) {
              throw new Error("座位或角色卡已变更，请重新确认。");
            }
            await session.claimPregenCharacter(card.id, overrides);
          })}
          onRelease={() => run(card.id, async () => {
            const current = session.world;
            if (!claimant || claimant === localId || !sessionCanKeep(session) || current.sessionPhase !== "pre_game"
              || current.activeModule?.moduleId !== selected?.moduleId || current.activeModule?.revision !== selected?.revision
              || current.claimedPregenIdsBySeat.get(claimant) !== card.id
              || current.pregenClaimEventIdsBySeat.get(claimant) !== world.pregenClaimEventIdsBySeat.get(claimant)) {
              throw new Error("认领状态已变更，请核对后重试。");
            }
            await session.releasePregenClaim(claimant);
          })} />;
      })}
    </div>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </section>;
}

function pregenClaimBlockReason(card: PublicPregen): string | undefined {
  const stats = card.characteristics ?? {};
  const supplied = new Set(Object.keys(stats).map(key =>
    key.normalize("NFKC").trim().toUpperCase().replace("體質", "体质").replace("體型", "体型")));
  const missing = Object.entries(statNames).filter(([key, label]) =>
    key !== "LUCK" && !supplied.has(key) && !supplied.has(label)).map(([, label]) => label);
  const review = "请 KP 核对原卡属性后再认领。";
  // 原卡必带 anchors，公开目录会剥离它。旧目录可能只展示部分属性，不能据此判定原卡缺项。
  if (missing.length) {
    if (!("anchors" in card) && card.claimable !== false) return;
    return supplied.size ? "缺少" + missing.join("、") + "，请 KP 补齐后再认领。" : review;
  }
  try { validatePregenCharacterStats(card); }
  catch { return "属性数值有误或重复，请 KP 核对后再认领。"; }
  if (card.claimable === false) return review;
}

function PregenCard({ card, index, claimantName, blocked, busy, canRelease, releaseBlocked, onClaim, onRelease }: {
  card: PublicPregen; index: number; claimantName?: string; blocked: boolean; busy: boolean; canRelease: boolean; releaseBlocked: boolean;
  onClaim(overrides: { name?: string; gender?: string }): Promise<void>; onRelease(): Promise<void>;
}) {
  const [flipped, setFlipped] = useState(false);
  const [name, setName] = useState("");
  const [gender, setGender] = useState("");
  const skills = Object.entries(card.skills).filter(([, value]) => value >= 40).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const stats = Object.entries(card.characteristics ?? {});
  const reason = pregenClaimBlockReason(card);
  const claim = <>
    {reason && <p className="text-xs text-amber-200">
      <strong className="mr-2 rounded bg-amber-900/50 px-1.5 py-1">待 KP 补齐属性</strong>{reason}
    </p>}
    <Button disabled={blocked || !!reason} title={reason} className="w-full bg-amber-200 text-zinc-950 hover:bg-amber-100"
      onClick={() => void onClaim({ ...(name.trim() && { name: name.trim() }), ...(gender.trim() && { gender: gender.trim() }) })}>
      {busy ? claimantName ? "正在解除…" : "正在认领…" : claimantName ? `已被 ${claimantName} 认领` : "认领并入座"}
    </Button>
  </>;
  const release = canRelease && <Button variant="ghost" disabled={releaseBlocked} className="w-full text-xs text-amber-200/70" onClick={() => void onRelease()}>解除认领</Button>;
  return <article aria-label={card.name} style={{ perspective: "1200px" }} className="min-w-0">
    <div className="relative rounded-2xl transition-transform duration-500 motion-reduce:transition-none"
      style={{ transformStyle: "preserve-3d", transform: flipped ? "rotateY(180deg)" : "rotateY(0deg)" }}>
      <div aria-hidden={flipped} className="flex min-h-[29rem] flex-col rounded-2xl border border-amber-200/25 bg-gradient-to-br from-zinc-800 via-zinc-900 to-zinc-950 p-5 shadow-xl shadow-black/25"
        style={{ backfaceVisibility: "hidden" }}>
        <div className="flex items-center justify-between text-xs tracking-widest text-amber-200/60"><span>调查员档案</span><span>{String(index + 1).padStart(2, "0")}</span></div>
        <h3 className="mt-5 break-words font-serif text-2xl text-amber-100">{card.name}</h3>
        <p className="mt-1 text-sm text-amber-200/75">{card.occupation}</p>
        {!!stats.length && <dl className="mt-5 grid grid-cols-3 gap-x-3 gap-y-2 border-y border-amber-200/10 py-4 text-xs">
          {stats.map(([key, value]) => <div key={key} className="flex justify-between gap-1"><dt className="text-zinc-400">{statNames[key.toUpperCase()] ?? key}</dt><dd className="font-mono text-zinc-200">{value}</dd></div>)}
        </dl>}
        {skills.length > 0 && <><p className="mt-4 text-xs text-amber-200/60">拿手本领</p>
        <ul className="mt-2 space-y-2 text-sm">{skills.map(([label, value]) => <li key={label} className="flex justify-between gap-2"><span className="text-zinc-300">{label}</span><span className="font-mono text-amber-100">{value}%</span></li>)}</ul></>}
        <div className="mt-auto space-y-2 pt-5">
          <Button variant="ghost" className="w-full text-amber-200/80" tabIndex={flipped ? -1 : 0} onClick={() => setFlipped(true)} aria-label={card.publicBackstory ? `翻开${card.name}的人物背景` : `填写${card.name}的姓名与性别`}>{card.publicBackstory ? "翻开人物背景" : "填写姓名与性别"} ↻</Button>
          {!flipped && <>{claim}{release}</>}
        </div>
      </div>
      <div aria-hidden={!flipped} className="absolute inset-0 flex flex-col overflow-y-auto rounded-2xl border border-amber-200/35 bg-gradient-to-bl from-stone-800 to-zinc-950 p-5 shadow-xl"
        style={{ backfaceVisibility: "hidden", transform: "rotateY(180deg)" }}>
        <div className="flex items-start justify-between gap-2"><p className="font-serif text-lg text-amber-100">{card.name} · {card.publicBackstory ? "人物背景" : "个人资料"}</p><button type="button" tabIndex={flipped ? 0 : -1} className="shrink-0 text-xs text-amber-200/70 hover:text-amber-100" onClick={() => setFlipped(false)} aria-label={`合上${card.name}的人物背景`}>合上 ↶</button></div>
        {card.publicBackstory && <p className="mt-4 whitespace-pre-wrap break-words text-sm leading-7 text-zinc-300">{card.publicBackstory}</p>}
        {flipped && <div className="mt-auto space-y-3 pt-5">
          <details open={!card.publicBackstory} className="rounded-lg border border-amber-200/15 px-3 py-2 text-xs text-zinc-400"><summary className="cursor-pointer text-amber-200/75">微调姓名与性别（可选）</summary>
            <label className="mt-3 block">姓名<Input aria-label={`${card.name}的姓名`} className="mt-1 h-9" maxLength={160} placeholder={card.name} value={name} disabled={blocked} onChange={event => setName(event.target.value)} /></label>
            <label className="mt-3 block">性别<Input aria-label={`${card.name}的性别`} className="mt-1 h-9" maxLength={160} placeholder="自由填写" value={gender} disabled={blocked} onChange={event => setGender(event.target.value)} /></label>
          </details>
          {claim}{release}
        </div>}
      </div>
    </div>
  </article>;
}

export function PregenSecretCard({ session }: { session: RoomSessionV2 }) {
  const localId = session.localSeat.seatId;
  const world = session.world;
  const claimId = world.pregenClaimEventIdsBySeat.get(localId);
  const pregenId = world.claimedPregenIdsBySeat.get(localId);
  // 仅新事件或认领上下文变化时重建逐席视图，输入框等本地更新不重复回放全桌。
  const projection = useMemo(() => claimId && pregenId && world.activeModule && session.projectForSeat
    ? session.projectForSeat(localId) : undefined,
  [session, localId, claimId, pregenId, world.activeModule?.moduleId, world.activeModule?.revision, session.lastContiguousSequence]);
  if (!claimId || !pregenId || !world.activeModule || !projection) return null;
  const projectedWorld = projection.world;
  // 旧通知不能凭相同角色名重新出现：认领、模组、席位及实际绑卡必须同时匹配。
  if (projectedWorld.roomId !== world.roomId || projectedWorld.pregenClaimEventIdsBySeat.get(localId) !== claimId
    || projectedWorld.claimedPregenIdsBySeat.get(localId) !== pregenId
    || projectedWorld.activeModule?.moduleId !== world.activeModule.moduleId
    || projectedWorld.activeModule.revision !== world.activeModule.revision) return null;
  const chair = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === localId);
  const projectedChair = [...projectedWorld.tableSeats.values()].find(seat => seat.occupantSeatId === localId);
  const characterId = `pregen:${claimId}`;
  if (chair?.characterId !== characterId || projectedChair?.characterId !== characterId
    || world.latestCharacters.get(characterId)?.ownerPeerId !== localId
    || projectedWorld.latestCharacters.get(characterId)?.ownerPeerId !== localId) return null;
  const claim = projection.views.find(view => view.view === "full" && view.event.eventId === claimId);
  if (claim?.view !== "full" || claim.event.type !== "chat.message" || claim.event.sender.seatId !== localId
    || claim.event.roomId !== world.roomId || claim.event.audience.kind !== "room"
    || claim.event.payload.pregenClaim?.pregenId !== pregenId
    || claim.event.payload.pregenClaim.moduleId !== world.activeModule.moduleId) return null;
  // 同模组升级保留原认领事件。按投影顺序倒查该事件的最后一次有效交付。
  const secret = [...projection.views].reverse().find(view => {
    if (view.view !== "full") return false;
    const event = view.event;
    if (event.type !== "system.notice" || !event.payload.message.trim() || !isPregenSecretNoticeV2(event) || event.sender.role !== "host"
      || event.roomId !== world.roomId || event.sequence <= claim.event.sequence
      || event.audience.kind !== "seats" || event.audience.seatIds.length !== 1 || event.audience.seatIds[0] !== localId) return false;
    const receipt = event.payload.pregenSecret;
    return receipt ? receipt.kind === "claimer_only" && receipt.claimantSeatId === localId && receipt.claimEventId === claimId
      : event.causedByCommandId === claimId;
  });
  if (secret?.view !== "full" || secret.event.type !== "system.notice" || !secret.event.payload.message.trim()) return null;
  return <aside aria-label="仅你可见的专属秘密与入场动机" className="relative overflow-hidden rounded-xl border border-amber-400/40 bg-gradient-to-br from-amber-950/60 to-zinc-950 p-5 shadow-lg shadow-amber-950/20">
    <div aria-hidden="true" className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full border-2 border-amber-500/40 bg-amber-900/70 text-lg shadow-inner">✦</div>
    <h3 className="pr-12 font-serif text-base text-amber-200">🔒 仅你可见的专属秘密与入场动机</h3>
    <p className="mt-4 whitespace-pre-wrap break-words text-sm leading-7 text-amber-50/90">{secret.event.payload.message}</p>
  </aside>;
}
