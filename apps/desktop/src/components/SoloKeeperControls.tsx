import { useEffect, useState } from "react";
import { Pause, RotateCcw, Square } from "lucide-react";
import type { SoloKeeperEngine, SoloKeeperSnapshot } from "../ai/solo-keeper-engine";
import { formatRoomBannerError } from "../lib/action-error";
import { Button } from "./ui/Button";

const labels: Record<SoloKeeperSnapshot["status"], string> = {
  idle: "等待调查员行动", thinking: "正在准备回应…", applying: "正在更新现场…", paused: "已暂停", error: "本回合未完成", completed: "本次调查已结束",
};

type TurnController = Pick<SoloKeeperEngine, "snapshot" | "subscribe" | "continue" | "pause" | "resume" | "cancel">;

export function SoloKeeperControls({ engine, shared = false }: { engine: TurnController; shared?: boolean }) {
  const [snapshot, setSnapshot] = useState(() => engine.snapshot);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const update = () => setSnapshot(engine.snapshot);
    const unsubscribe = engine.subscribe(update);
    update();
    return unsubscribe;
  }, [engine]);

  async function run(action: () => Promise<void>) {
    try { setFailure(""); await action(); }
    catch (e) { setFailure(formatRoomBannerError(e)); }
  }
  const { status, error } = snapshot;
  const canStop = status === "thinking" || status === "applying" || status === "error" || snapshot.pendingCount > 0 || Boolean(failure || error);
  return <section aria-label={shared ? "AI 席位控制" : "AI KP 主持控制"} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-brass/25 bg-zinc-950 px-4 py-2 text-sm">
    <strong className="text-brass">{shared ? "AI 席位" : "AI KP"}</strong>
    <span role="status" className="mr-auto text-zinc-300">{shared && status === "idle" ? "等待桌上行动" : labels[status]}</span>
    {status === "error" && <Button variant="secondary" onClick={() => void run(() => engine.continue())}><RotateCcw size={14} className="mr-1" />重试本回合</Button>}
    {status === "paused" && <Button variant="secondary" onClick={() => void run(() => engine.resume())}><RotateCcw size={14} className="mr-1" />恢复主持</Button>}
    {status === "idle" && <Button variant="ghost" onClick={() => void run(() => engine.continue())}>{shared ? "请 AI 行动" : "请 KP 继续"}</Button>}
    {status === "completed" && <Button variant="ghost" onClick={() => void run(() => engine.continue())}>继续尾声</Button>}
    {status !== "paused" && status !== "completed" && <Button variant="ghost" onClick={() => void run(() => engine.pause())}><Pause size={14} className="mr-1" />暂停主持</Button>}
    {canStop && <Button variant="ghost" onClick={() => void run(() => engine.cancel())}><Square size={14} className="mr-1" />停止并清空队列</Button>}
    {(failure || error) && <p role="alert" className="min-w-0 basis-full break-words text-xs text-red-300">{failure || formatRoomBannerError(error)}</p>}
  </section>;
}
