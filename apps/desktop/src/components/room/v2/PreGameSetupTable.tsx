import { isValidElement, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ModulePackageV1, RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { SessionZeroBriefCard } from "./SessionZeroBriefCard";
import { PregenClaimDeck, PregenSecretCard } from "./PregenClaimDeck";
import { presentModuleSceneV2 } from "./investigation-workspace-helpers";
import { publicStageTitle } from "./room-publication-copy";
import { Input, Textarea } from "../../ui/Field";
import { Button } from "../../ui/Button";
import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { getRepository } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";

// 两个入口共用一次升级任务。只保存版本身份，私密蓝图和原文在明确应用时才从本机读取。
export function RoomModuleUpgradeBanner({ session, disabled }: { session: RoomSessionV2; disabled?: boolean }) {
  const upgrade = useAppStore(state => state.roomModuleUpgrade);
  const live = useAppStore(state => state.connectionPhase === "live" && state.currentRoom?.id === upgrade?.roomId);
  if (!upgrade || !live || !sessionCanUseHumanKeeperWorkbench(session)) return null;
  const { selection, baseRevision, roomId } = upgrade;
  const matches = () => {
    const current = useAppStore.getState();
    const active = session.world.activeModule;
    return current.connectionPhase === "live" && current.currentRoom?.id === roomId
      && sessionCanUseHumanKeeperWorkbench(session) && active?.moduleId === selection.moduleId
      && active.revision === baseRevision && selection.revision > baseRevision;
  };
  if (!matches()) return null;

  const apply = async () => {
    const state = useAppStore.getState();
    if (disabled || upgrade.applying || state.roomModuleUpgrade !== upgrade || !matches()) return;
    const task = { roomId, selection, baseRevision, applying: true };
    state.setRoomModuleUpgrade(task);
    const ownsTask = () => useAppStore.getState().roomModuleUpgrade === task;
    try {
      const stored = await (await getRepository()).getModule(selection.moduleId, selection.revision);
      if (!stored || stored.package.moduleId !== selection.moduleId || stored.package.revision !== selection.revision) {
        throw new Error("本机缺少刚保存的版本，请重新导入后再选择。");
      }
      // 远端 KP 先等房主确认收妥，再复查桌上旧版与 KP 身份，避免覆盖期间发生的换本。
      if (!ownsTask() || !matches()) return;
      if (!session.isHost) await session.provideKeeperModule(stored);
      if (!ownsTask() || !matches()) return;
      await session.switchModule(selection, baseRevision);
    } catch {
      if (ownsTask() && matches()) state.setRoomModuleUpgrade({ ...upgrade, error: "还没确认是否换到新版，请先核对本桌模组。" });
    } finally {
      if (ownsTask()) state.setRoomModuleUpgrade(undefined);
    }
  };

  return <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 rounded-md bg-brass/10 px-3 py-1 text-xs text-brass">
    <Button type="button" className="h-auto whitespace-normal py-2 text-sm"
      disabled={disabled || upgrade.applying} onClick={() => void apply()}>
      本桌改用第 {selection.revision} 版
    </Button>
    {upgrade.error && <span role="alert" className="text-red-300">{upgrade.error}</span>}
  </div>;
}

export function PreGameSetupTable({ session, activeModule, activePlay, expanded, onToggle, onPickModule, disabled, seats, opening, backgroundControl, background, notice }: {
  session: RoomSessionV2;
  activeModule: RoomWorldStateV2["activeModule"];
  activePlay: boolean;
  expanded: boolean;
  onToggle(): void;
  onPickModule(): void;
  disabled?: boolean;
  seats: ReactNode;
  opening?: ReactNode;
  backgroundControl?: ReactNode;
  background?: ReactNode;
  notice?: ReactNode;
}) {
  const panelId = useId();
  const canRead = !activePlay && sessionCanUseHumanKeeperWorkbench(session);
  const moduleId = activeModule?.moduleId;
  const revision = activeModule?.revision;
  // 现场的背景面板已经按席位取得了本桌修订，复用它，避免远端 KP 再收一次整本模组。
  const hasSource = isValidElement<{ modulePackage?: ModulePackageV1 }>(background)
    && "modulePackage" in background.props;
  const [loaded, setLoaded] = useState<{ session: RoomSessionV2; pkg: ModulePackageV1 }>();
  useEffect(() => {
    setLoaded(undefined);
    if (!canRead || hasSource || !moduleId || !session.getKeeperModule) return;
    let live = true;
    void session.getKeeperModule().then(stored => {
      if (live && stored && sessionCanUseHumanKeeperWorkbench(session)) setLoaded({ session, pkg: stored.package });
    }).catch(() => { /* 缺少原件时保留手写开场。 */ });
    return () => { live = false; };
  }, [session, canRead, hasSource, moduleId, revision]);
  const pkg = hasSource ? background.props.modulePackage : loaded?.session === session ? loaded.pkg : undefined;
  const keeperPkg = canRead && pkg && pkg.moduleId === moduleId && pkg.revision === revision ? pkg : undefined;
  const brief = activeModule?.sessionZeroBrief;
  const catalogSize = activeModule?.pregenDirectory?.length ?? 0;
  const [unmounting, setUnmounting] = useState(false);
  const [error, setError] = useState<string>();
  const canManageModule = session.isHost || sessionCanKeep(session);
  const unmount = async () => {
    if (disabled || unmounting) return;
    setUnmounting(true);
    setError(undefined);
    try { await session.switchModule(null); }
    catch { setError("还没确认是否取消使用模组，请先查看本桌模组。"); }
    finally { setUnmounting(false); }
  };

  return <div className={activePlay ? "shrink-0 border-b border-zinc-800" : "max-h-[65dvh] min-h-0 shrink-0 overflow-y-auto overscroll-contain border-b border-brass/30"}>
    {activePlay && <div className="px-3 py-1.5 sm:px-5">
      <Button type="button" variant="ghost" className="h-7 rounded-full border border-brass/25 px-3 text-xs" aria-expanded={expanded} aria-controls={panelId} onClick={onToggle}>🪑 席位与整备</Button>
    </div>}
    <section id={panelId} aria-label="开团整备桌" hidden={activePlay && !expanded}
      className="bg-gradient-to-b from-brass/10 via-zinc-950 to-zinc-950">
      <div className="mx-auto grid max-w-6xl gap-3 px-3 pb-3 pt-4 sm:px-5">
        {!activePlay && <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-serif text-2xl text-ink">开团准备</h2>
          {backgroundControl}
        </div>}
        {activeModule ? <section aria-label="本桌模组" className="grid gap-2 rounded-xl border border-brass/25 bg-brass/5 p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs tracking-widest text-brass">本桌模组</p>
              <h3 className="break-words font-serif text-xl text-ink">{activeModule.title}{activeModule.era && !brief?.eraSetting && <span className="ml-2 font-sans text-xs text-zinc-400">{activeModule.era}</span>}</h3>
              <p className="text-xs text-zinc-400">本桌正在使用第 {activeModule.revision} 版</p>
            </div>
            {canManageModule && <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" className="h-8 text-xs" disabled={disabled || unmounting} onClick={onPickModule}>更换模组</Button>
              <Button type="button" variant="ghost" className="h-8 text-xs" disabled={disabled || unmounting} onClick={() => void unmount()}>{unmounting ? "正在取消…" : "取消使用模组"}</Button>
            </div>}
          </div>
          {activeModule.publicIntro?.trim() && !brief?.publicPitch && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6 text-zinc-300">{activeModule.publicIntro}</p>}
        </section> : canManageModule
          ? <Button type="button" variant="secondary" className="w-fit text-xs" disabled={disabled} onClick={onPickModule}>＋ 选择本桌模组（可选）</Button>
          : <p className="text-xs text-zinc-400">本桌还没选择模组。可以先聊天、准备角色，或直接即兴开场。</p>}
        {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
        {!activePlay && activeModule && <SessionZeroBriefCard session={session} brief={brief} keeperPkg={keeperPkg} />}
        {!activePlay && catalogSize > 0 && <details key={JSON.stringify([moduleId, revision])} className="rounded-lg border border-brass/30 bg-brass/5 p-3">
          <summary className="cursor-pointer font-serif text-brass">认领本团预设角色 · {catalogSize} 张</summary>
          <PregenClaimDeck session={session} disabled={disabled} />
        </details>}
        {activeModule && session.world?.pregenClaimEventIdsBySeat?.has(session.localSeat.seatId) && <PregenSecretCard session={session} />}
        {!activePlay && background}
      </div>
      {seats}
      {!activePlay && notice}
      {!activePlay && <div className="mx-auto max-w-6xl px-3 pb-4 pt-2 sm:px-5">
        {keeperPkg?.scenes[0] ? <>
          <CurtainUp key={JSON.stringify([moduleId, revision])} session={session} pkg={keeperPkg} disabled={disabled} />
          {opening && <details className="mt-2 text-xs text-zinc-400">
            <summary className="cursor-pointer">另选场景或手写开场</summary>
            {opening}
          </details>}
        </> : opening}
      </div>}
    </section>
    {activePlay && notice}
  </div>;
}

// 第一幕严格按模组场景顺序。名称和正文都会公开，缺玩家稿时由 KP 手写。
function CurtainUp({ session, pkg, disabled }: { session: RoomSessionV2; pkg: ModulePackageV1; disabled?: boolean }) {
  const scene = pkg.scenes[0]!;
  const [title, setTitle] = useState(() => publicStageTitle(pkg, scene.name));
  const [text, setText] = useState(scene.playerDescription?.trim() ?? "");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const flight = useRef(false);
  const present = async () => {
    if (flight.current || disabled || !title.trim() || title.trim().length > 240 || !text.trim()) return;
    const live = session.world;
    if (!sessionCanUseHumanKeeperWorkbench(session, live) || live.activeModule?.moduleId !== pkg.moduleId
      || live.activeModule.revision !== pkg.revision || live.sessionPhase !== "pre_game") {
      setError("座位、模组或场景已变化，请重新核对开场。");
      return;
    }
    flight.current = true;
    setSending(true);
    setError(undefined);
    try { await presentModuleSceneV2(session, pkg, { ...scene, name: title.trim() }, text); }
    catch { setError("还没确认开场是否完成，请先查看桌上的场景。"); }
    finally { flight.current = false; setSending(false); }
  };
  return <section aria-label="第一幕开场" className="grid gap-2 rounded-xl border border-brass/25 bg-zinc-900/50 p-4">
    <label className="grid gap-1 text-xs text-zinc-400">公开幕名
      <Input aria-label="第一幕公开幕名" className="font-serif text-lg text-ink" maxLength={240} value={title}
        disabled={disabled || sending} onChange={event => setTitle(event.target.value)} />
    </label>
    <p className="text-xs text-zinc-400">场景名称和下方描述将向全桌公开。</p>
    <Textarea aria-label="第一幕公开描述" rows={3} maxLength={8000} value={text} disabled={disabled || sending}
      placeholder="写下调查员眼前的情景…" onChange={event => setText(event.target.value)} />
    {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
    <Button className="justify-self-end" type="button" disabled={disabled || sending || !title.trim() || title.trim().length > 240 || !text.trim() || text.length > 8000}
      onClick={() => void present()}>{sending ? "正在开场…" : "🕯️ 推开第一幕 · 潜入时空"}</Button>
  </section>;
}
