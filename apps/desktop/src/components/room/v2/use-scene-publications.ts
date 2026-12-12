import { useEffect, useRef, useState } from "react";
import type { ModulePackageV1 } from "@coc-room/protocol";
import { generateKeeperGuide } from "../../../ai/keeper-guide";
import { getRepository } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { requireCompleteScenePublications, scenePublicationGuideKey } from "../../../lib/scene-publications";

/** Add missing scene copy in place, without rewriting the imported module or any public history. */
export function useScenePublications(modulePackage: ModulePackageV1, setText: (key: string, text: string) => void, session: RoomSessionV2) {
  const [runningSceneId, setRunningSceneId] = useState<string>();
  const [startedAt, setStartedAt] = useState<number>();
  const [error, setError] = useState("");
  const abort = useRef<AbortController>();
  useEffect(() => {
    setRunningSceneId(undefined); setStartedAt(undefined); setError("");
    return () => { const active = abort.current; abort.current = undefined; active?.abort(); };
  }, [modulePackage.moduleId, modulePackage.revision, session]);
  const stop = () => {
    const active = abort.current;
    abort.current = undefined;
    setRunningSceneId(undefined);
    setStartedAt(undefined);
    active?.abort();
  };
  const generate = async (sceneId: string) => {
    if (abort.current) return;
    const scene = modulePackage.scenes.find((item) => item.id === sceneId);
    if (!scene) return;
    const controller = new AbortController(); abort.current = controller;
    setRunningSceneId(sceneId); setStartedAt(Date.now()); setError("");
    const timer = window.setTimeout(() => {
      if (abort.current === controller) {
        controller.abort();
        setError("整理超时（已超过 90 秒），已自动停止。你可以直接先向玩家呈现场景，不必等待 AI 整理。");
      }
    }, 90_000);
    try {
      const settings = useAppStore.getState();
      const isCurrentModule = () => session.world.activeModule?.moduleId === modulePackage.moduleId
        && session.world.activeModule.revision === modulePackage.revision;
      const remoteKeeper = !session.isHost;
      if (remoteKeeper && (!session.canKeep || !isCurrentModule())) throw new Error("房间当前模组或 KP 身份已经变化，请重新打开备团资料。");
      // 同编号本机包未经本桌认可；远程 KP 只用房主返回的同版包和原文。
      const stored = remoteKeeper ? await session.getKeeperModule()
        : await (await getRepository()).getModule(modulePackage.moduleId, modulePackage.revision);
      if (controller.signal.aborted) return;
      if (remoteKeeper && (!session.canKeep || !isCurrentModule() || stored?.package.moduleId !== modulePackage.moduleId
        || stored.package.revision !== modulePackage.revision)) throw new Error("本桌主持模组资料不可用或已经变化，请重新打开备团资料。");
      const authoritativePackage = remoteKeeper && stored ? stored.package : modulePackage;
      const authoritativeScene = authoritativePackage.scenes.find(item => item.id === sceneId);
      if (!authoritativeScene) throw new Error("场景已经不存在，请重新打开备团资料。");
      const guide = await generateKeeperGuide({
        modulePackage: { ...authoritativePackage, scenes: [authoritativeScene] }, sourceText: stored?.sourceText,
        preparationScope: "scene-publications", preparationCastIds: [], signal: controller.signal,
        provider: settings.parserProvider, model: settings.parserProvider === "codex" ? settings.codexModel : settings.deepseekModel,
      });
      if (controller.signal.aborted) return;
      // 生成期间换版或失去 KP 身份时，不把旧结果写进当前草稿。
      if (remoteKeeper && (!session.canKeep || !isCurrentModule())) throw new Error("房间当前模组或 KP 身份已经变化，请重新整理。");
      const entries = requireCompleteScenePublications(authoritativePackage, sceneId, guide.preparation?.scenes.find((item) => item.sceneId === sceneId)?.publicEntities);
      setText(scenePublicationGuideKey(sceneId), JSON.stringify(entries));
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      window.clearTimeout(timer);
      if (abort.current === controller) { abort.current = undefined; setRunningSceneId(undefined); setStartedAt(undefined); }
    }
  };
  return { runningSceneId, startedAt, error, generate, stop };
}
