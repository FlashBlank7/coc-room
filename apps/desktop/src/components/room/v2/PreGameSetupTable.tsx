import { useId, useState, type ReactNode } from "react";
import type { RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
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
        throw new Error("本机找不到刚保存的版本，请先恢复模组。");
      }
      // 远端 KP 先等房主确认收妥，再复查桌上旧版与 KP 身份，避免覆盖期间发生的换本。
      if (!ownsTask() || !matches()) return;
      if (!session.isHost) await session.provideKeeperModule(stored);
      if (!ownsTask() || !matches()) return;
      await session.switchModule(selection, baseRevision);
    } catch (cause) {
      if (ownsTask() && matches()) state.setRoomModuleUpgrade({ ...upgrade, error: String(cause) });
    } finally {
      if (ownsTask()) state.setRoomModuleUpgrade(undefined);
    }
  };

  return <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 rounded-md bg-brass/10 px-3 py-1 text-xs text-brass">
    <Button type="button" className="h-auto whitespace-normal py-2 text-sm"
      disabled={disabled || upgrade.applying} onClick={() => void apply()}>
      🔄 刚保存了第 {selection.revision} 版 · 一键应用到当前房间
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
  const [unmounting, setUnmounting] = useState(false);
  const [error, setError] = useState<string>();
  const canManageModule = session.isHost || sessionCanKeep(session);
  const unmount = async () => {
    if (disabled || unmounting) return;
    setUnmounting(true);
    setError(undefined);
    try { await session.switchModule(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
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
          <div><p className="text-xs tracking-widest text-brass">隙间观测圆桌</p><h2 className="font-serif text-2xl text-ink">开团整备</h2></div>
          {backgroundControl}
        </div>}
        {activeModule ? <section aria-label="目标时空" className="grid gap-2 rounded-xl border border-brass/25 bg-brass/5 p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs tracking-widest text-brass">🌌 目标时空</p>
              <h3 className="break-words font-serif text-xl text-ink">{activeModule.title}{activeModule.era && <span className="ml-2 font-sans text-xs text-zinc-400">{activeModule.era}</span>}</h3>
              <p className="text-xs text-zinc-400">本桌正在使用第 {activeModule.revision} 版</p>
            </div>
            {canManageModule && <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" className="h-8 text-xs" disabled={disabled || unmounting} onClick={onPickModule}>更换模组</Button>
              <Button type="button" variant="ghost" className="h-8 text-xs" disabled={disabled || unmounting} onClick={() => void unmount()}>{unmounting ? "正在卸下…" : "卸下模组"}</Button>
            </div>}
          </div>
          {activeModule.publicIntro?.trim() && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6 text-zinc-300">{activeModule.publicIntro}</p>}
        </section> : canManageModule
          ? <Button type="button" variant="secondary" className="w-fit text-xs" disabled={disabled} onClick={onPickModule}>＋ 挂载模组剧本（可选）</Button>
          : <p className="text-xs text-zinc-400">守秘人尚未选定模组，可随时入座闲聊或预备车卡</p>}
        {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
        {!activePlay && background}
      </div>
      {seats}
      {!activePlay && notice}
      {!activePlay && <div className="mx-auto max-w-6xl px-3 pb-4 pt-2 sm:px-5">{opening}</div>}
    </section>
    {activePlay && notice}
  </div>;
}
