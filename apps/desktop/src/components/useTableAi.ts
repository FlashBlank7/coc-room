import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RoomWorldStateV2 } from "@coc-room/protocol";
import type { TableAiEngine } from "../ai/table-ai-engine";
import { getRepository } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";

const subscribeIdle = () => () => {};

export function useTableAi(session: RoomSessionV2 | undefined, world: RoomWorldStateV2) {
  const provider = useAppStore(state => state.parserProvider);
  const model = useAppStore(state => provider === "codex" ? state.codexModel : state.deepseekModel);
  const [engine, setEngine] = useState<TableAiEngine>();
  const turnStatus = useSyncExternalStore(engine?.subscribe ?? subscribeIdle, () => engine?.snapshot?.status ?? "idle");
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  const current = useRef<TableAiEngine>();
  const table = session?.isHost && world.sharedTable ? session.authorityWorld : undefined;
  const ai = [...(table?.tableSeats.values() ?? [])].filter(seat => seat.occupantKind === "ai");
  const moduleId = table?.activeModule?.moduleId;
  const revision = table?.activeModule?.revision;
  const enabled = ai.some(seat => seat.gameRole === "investigator" || Boolean(moduleId));

  useEffect(() => {
    let live = true;
    let instance: TableAiEngine | undefined;
    setEngine(undefined);
    setFailure("");
    if (session && enabled) void (async () => {
      const [{ TableAiEngine }, repository] = await Promise.all([import("../ai/table-ai-engine"), getRepository()]);
      const selected = moduleId && revision !== undefined ? await repository.getModule(moduleId, revision) : undefined;
      if (!live) return;
      if (moduleId && !selected) throw new Error("本机缺少房间所选模组的对应版本。");
      instance = new TableAiEngine({ host: session, repository, provider, model,
        // Read only when an investigator starts inference; changing this local
        // preference must not dispose an engine or cancel an in-flight turn.
        investigatorModel: () => useAppStore.getState().deepseekTeammateModel === "deepseek-flash" ? "deepseek-flash" : model,
        module: selected?.package, sourceText: selected?.sourceText });
      current.current = instance;
      await instance.start();
      if (live) setEngine(instance);
    })().catch(error => {
      instance?.dispose();
      if (live) {
        current.current = undefined;
        setFailure(error instanceof Error ? error.message : String(error));
      }
    });
    return () => { live = false; instance?.dispose(); current.current = undefined; };
  }, [session, enabled, moduleId, revision, provider, model, attempt]);

  useEffect(() => {
    const instance = current.current;
    if (instance) void instance.observe().catch(error => {
      if (current.current === instance) setFailure(error instanceof Error ? error.message : String(error));
    });
  }, [world, engine]);

  const retry = async () => {
    if (!engine) {
      if (failure) setAttempt(value => value + 1);
      return;
    }
    try {
      await engine.continue();
      if (current.current === engine) setFailure("");
    } catch (error) {
      if (current.current === engine) setFailure(error instanceof Error ? error.message : String(error));
    }
  };
  return { engine, failure, retry, turnStatus,
    needsModule: ai.some(seat => seat.gameRole === "keeper") && !moduleId };
}
