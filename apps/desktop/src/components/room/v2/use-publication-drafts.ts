import { useEffect, useRef, useState } from "react";
import { getRepository } from "../../../data/repository";

/** Private room drafts survive navigation; typing never submits a room event. */
export function usePublicationDrafts(key: string, enabled: boolean) {
  const [state, setState] = useState({ key, values: {} as Record<string, string>, ready: false, error: "" });
  const current = useRef(state);
  const writes = useRef(Promise.resolve());
  current.current = state;
  useEffect(() => {
    let cancelled = false;
    if (!enabled) return;
    void (async () => {
      try {
        const saved = await (await getRepository()).getSetting(key);
        const parsed: unknown = saved ? JSON.parse(saved) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid draft");
        const values = Object.fromEntries(Object.entries(parsed).filter(([id, text]) => /^(npc|location|clue|scene|scene-name|phase):/u.test(id) && typeof text === "string" && text.length <= (id.startsWith("phase:") ? 300_000 : 100_000))) as Record<string, string>;
        if (!cancelled) setState({ key, values, ready: true, error: "" });
      } catch {
        if (!cancelled) setState({ key, values: {}, ready: true, error: "暂时打不开本机草稿。请核对内容后再公开。" });
      }
    })();
    return () => { cancelled = true; };
  }, [key, enabled]);

  const update = (changes: Record<string, string | undefined>) => {
    if (!enabled || current.current.key !== key || !current.current.ready) return;
    // 同一次编辑的名称和正文一起保存。发布后清掉对应草稿，下一次以本桌最新介绍为准。
    const values = { ...current.current.values };
    for (const [id, text] of Object.entries(changes)) {
      if (text === undefined) delete values[id];
      else values[id] = text;
    }
    const next = { ...current.current, values };
    current.current = next;
    setState(next);
    writes.current = writes.current.then(async () => {
      await (await getRepository()).setSetting(key, JSON.stringify(next.values));
      setState((state) => state.key === key && state.error ? { ...state, error: "" } : state);
    }).catch(() => {
      setState((state) => state.key === key ? { ...state, error: "草稿还没保存到本机，请先保留当前页面。" } : state);
    });
  };
  const setText = (id: string, text: string) => update({ [id]: text });
  return { values: state.key === key ? state.values : {}, ready: state.key === key && state.ready, error: state.key === key ? state.error : "", setText, update };
}
