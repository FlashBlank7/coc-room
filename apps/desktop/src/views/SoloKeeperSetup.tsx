import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { ModulePackageV1 } from "@coc-room/protocol";
import { Button } from "../components/ui/Button";
import { Field, Input } from "../components/ui/Field";
import { Panel } from "../components/ui/Panel";
import { getRepository, type PersonalCharacterV2, type RoomRecord } from "../data/repository";
import { createSoloRoom } from "../network/solo-session";
import { useAppStore } from "../store/app-store";

const selectStyle = "h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-ink";
const moduleKey = (id: string, revision: number) => JSON.stringify([id, revision]);

export function SoloKeeperSetup({ onBack, onConnect, confirmStart }: {
  onBack(): void;
  onConnect(room: RoomRecord, nickname: string): Promise<void>;
  confirmStart(): boolean;
}) {
  const modules = useAppStore(state => state.modules);
  const pending = useAppStore(state => state.pendingRoomModule);
  const go = useAppStore(state => state.setActiveView);
  const codexModel = useAppStore(state => state.codexModel);
  const deepseekModel = useAppStore(state => state.deepseekModel);
  const [provider, setProvider] = useState(useAppStore.getState().parserProvider);
  const [model, setModel] = useState(provider === "codex" ? codexModel : deepseekModel);
  const [selected, setSelected] = useState(pending ? moduleKey(pending.moduleId, pending.revision) : "");
  const [pinned, setPinned] = useState<ModulePackageV1>();
  const [resolving, setResolving] = useState(false);
  const [cards, setCards] = useState<PersonalCharacterV2[]>();
  const [selectedCard, setSelectedCard] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  const choices = pinned && !modules.some(m => m.moduleId === pinned.moduleId && m.revision === pinned.revision)
    ? [pinned, ...modules] : modules;
  const module = selected ? choices.find(m => moduleKey(m.moduleId, m.revision) === selected) : choices[0];
  const character = cards?.find(c => c.characterId === selectedCard) ?? cards?.[0];

  useEffect(() => {
    if (!pending || modules.some(m => m.moduleId === pending.moduleId && m.revision === pending.revision)) return;
    let live = true;
    setResolving(true);
    getRepository().then(repo => repo.getModule(pending.moduleId, pending.revision))
      .then(stored => { if (live) setPinned(stored?.package); })
      .catch(() => { if (live) setError("读不到所选模组版本，请检查本机模组库。"); })
      .finally(() => { if (live) setResolving(false); });
    return () => { live = false; };
  }, [pending, modules]);

  useEffect(() => {
    let live = true;
    getRepository().then(r => r.listPersonalCharactersV2()).then(result => {
      if (live) setCards(result);
    }).catch(() => { if (live) setError("读取本机调查员失败，请返回后重试。"); });
    return () => { live = false; };
  }, []);

  async function start() {
    if (starting.current || !module || !character || !confirmStart()) return;
    starting.current = true;
    setBusy(true);
    setError("");
    try {
      const nickname = character.character.name;
      const repository = await getRepository();
      const exact = await repository.getModule(module.moduleId, module.revision);
      if (!exact) throw new Error("所选模组版本已从本机移除，请重新选择。");
      const room = await createSoloRoom({ repository, module: exact.package, character, nickname, provider, model: model.trim() });
      useAppStore.getState().setPendingRoomModule(undefined);
      await onConnect(room, nickname);
    } catch (cause) {
      if (!(cause instanceof Error && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : "开团失败，请重新打开单人调查。");
      }
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  return <Panel className="mx-auto w-full max-w-2xl p-0">
    <form aria-label="AI KP 单人开团" className="grid gap-5 p-6 sm:p-8" onSubmit={event => { event.preventDefault(); void start(); }}>
      <button type="button" disabled={busy} onClick={onBack} className="flex items-center gap-2 justify-self-start text-sm text-zinc-400 hover:text-ink"><ArrowLeft size={16} />返回选择</button>
      <div><h2 className="font-serif text-3xl">AI KP 单人调查</h2><p className="mt-2 text-sm leading-6 text-zinc-400">你扮演调查员，AI 读这份模组并担任主持。检定由你亲自掷骰，现场进度保存在本机。</p></div>
      {choices.length > 0 || selected ? <Field label="模组"><select aria-label="模组" className={selectStyle} value={module ? moduleKey(module.moduleId, module.revision) : ""} onChange={e => setSelected(e.target.value)}>
        {!module && <option value="" disabled>{resolving ? "正在读取所选版本…" : "所选版本不在本机，请重新选择"}</option>}
        {choices.map(m => <option key={moduleKey(m.moduleId, m.revision)} value={moduleKey(m.moduleId, m.revision)}>{m.metadata.title} · 第 {m.revision} 版</option>)}
      </select></Field> : <Button type="button" variant="secondary" onClick={() => go("modules")}>去模组库导入模组包</Button>}
      {character ? <Field label="调查员"><select aria-label="调查员" className={selectStyle} value={character.characterId} onChange={e => setSelectedCard(e.target.value)}>
        {cards?.map(c => <option key={c.characterId} value={c.characterId}>{c.character.name}</option>)}
      </select></Field> : cards ? <Button type="button" variant="secondary" onClick={() => go("characters")}>去创建调查员</Button> : <p className="text-sm text-zinc-400">正在读取本机调查员…</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="主持服务"><select aria-label="主持服务" className={selectStyle} value={provider} onChange={e => {
          const next = e.target.value === "deepseek" ? "deepseek" : "codex";
          setProvider(next);
          setModel(next === "codex" ? codexModel : deepseekModel);
        }}><option value="codex">Codex</option><option value="deepseek">DeepSeek</option></select></Field>
        <Field label="主持模型"><Input value={model} onChange={e => setModel(e.target.value)} maxLength={100} pattern="[A-Za-z0-9._\-]*" placeholder={provider === "codex" ? "使用 Codex 默认模型" : "DeepSeek 模型名称"} /></Field>
      </div>
      <p className="text-xs leading-5 text-zinc-400">开团后，所选服务会收到模组资料、调查员数据和房间进展，用于生成主持回合。{provider === "codex" ? "使用本机 Codex 登录。" : "使用本机安全凭据中的 DeepSeek Key。"}</p>
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      <Button type="submit" className="sm:justify-self-start" disabled={busy || !character || !module || (provider === "deepseek" && !model.trim())}>{busy ? "正在入场…" : "开始单人调查"}</Button>
    </form>
  </Panel>;
}
