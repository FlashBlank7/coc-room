import { moduleClueArtifactId } from "../../../../lib/module-clue-id";
import { ModuleRichText } from "../../../module/ModuleRichText";
import { useEffect, useMemo, useState } from "react";
import { extractModuleV2Blueprint, type ModulePackageV1, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../../network/RoomSessionV2";
import { Button } from "../../../ui/Button";
import { Input, Textarea } from "../../../ui/Field";
import { ClueDiscoveryGuidance } from "../../../modules/ClueDiscoveryGuidance";
import { sessionCanUseHumanKeeperWorkbench } from "../table-authority-ui";
import { SourceLink, useDirectorTools, type DirectorProps, type DirectorTools } from "./director-tools";
import { publishedCards, pinFirst, whisperRecipients, type DirectorCheck } from "./sandbox-decks";

interface Card {
  id?: string;
  name: string;
  kind: "clue" | "handout";
  publicTitle?: string;
  truth: string;
  text: string;
  refs: ModulePackageV1["clues"][number]["sourceRefs"];
}

const newClue: Card = { name: "新建线索", kind: "clue", truth: "", text: "", refs: [] };
const paper: Card = { name: "临时纸条", kind: "handout", truth: "", text: "", refs: [] };

export function useClueDeck(tools: DirectorTools) {
  const { pkg, publicText, display } = tools;
  const cards = useMemo<(Card & { id: string })[]>(() => {
    const blueprint = extractModuleV2Blueprint(pkg);
    const publicTitles = new Map(blueprint?.clues.map(row => [row.id, row.publicTitle]));
    const notes = new Map<string, string[]>();
    for (const note of pkg.keeperNotes) for (const id of note.relatedEntityIds) {
      const list = notes.get(id) ?? [];
      list.push(note.content);
      notes.set(id, list);
    }
    const truth = (row: { id: string; description: string }) =>
      [...new Set([row.description, ...notes.get(row.id) ?? []])].filter(Boolean).map(text => display(text)).join("\n");
    // V1 的 description 是 KP 真相。缺少玩家稿时只取唯一的玩家版文案，绝不拿真相充当摘要。
    const variants = new Map<string, Set<string>>();
    for (const draft of pkg.keeperGuide?.preparation?.publicClues ?? []) {
      const texts = variants.get(draft.clueId) ?? new Set();
      texts.add(draft.text);
      variants.set(draft.clueId, texts);
    }
    return [
      ...pkg.clues.map(row => {
        const drafts = variants.get(row.id);
        const fallback = drafts?.size === 1 ? [...drafts][0] : "";
        // V2 兼容视图的名称可能是主持标题，快捷公开只用明确的玩家标题。
        const publicTitle = publicText(blueprint ? publicTitles.get(row.id) || "线索" : row.name) || "线索";
        return { id: row.id, publicTitle, name: publicText(row.name) || "线索", kind: "clue" as const, truth: truth(row),
          text: publicText(row.revealText.trim() || fallback || ""), refs: row.sourceRefs };
      }),
      ...pkg.handouts.map(row => ({ id: row.id, name: publicText(row.title) || "手记", kind: "handout" as const,
        truth: truth(row), text: publicText(row.content), refs: row.sourceRefs })),
    ];
  }, [pkg, publicText]);
  const [hashes, setHashes] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    void Promise.all(pkg.clues.map(async clue => [clue.id, await moduleClueArtifactId(pkg, clue.id)] as const))
      .then(ids => { if (live) setHashes(new Map(ids)); }, () => undefined);
    return () => { live = false; };
  }, [pkg]);
  const published = useMemo(() => publishedCards(tools.world, pkg, hashes), [tools.world, pkg, hashes]);
  const [drafts, setDrafts] = useState(new Map<string, { title: string; text: string }>());
  const key = (card: Card, whisper: boolean) => JSON.stringify([card.kind, card.id, whisper]);
  const get = (card: Card, whisper = false) => drafts.get(key(card, whisper));
  const edit = (card: Card, whisper: boolean, draft?: { title: string; text: string }) => setDrafts(prev => {
    const next = new Map(prev);
    if (draft) next.set(key(card, whisper), draft);
    else next.delete(key(card, whisper));
    return next;
  });
  return { cards, published, hashes, get, edit };
}
type Deck = ReturnType<typeof useClueDeck>;
type Recipient = ReturnType<typeof whisperRecipients>[number];

function sameRecipient(a: Recipient, b: Recipient) {
  return a.seatId === b.seatId && a.characterId === b.characterId;
}

function ClueCard({ tools, deck, card, recipient, pinned }: {
  tools: DirectorTools; deck: Deck; card: Card; recipient?: Recipient; pinned?: boolean;
}) {
  const { disabled, run, world, session, publicText, pkg } = tools;
  const published = card.id ? deck.published.get(card.id) : undefined;
  const [holders, setHolders] = useState<string[]>([]);
  const [open, setOpen] = useState(!!recipient);
  const [targets, setTargets] = useState<Recipient[]>(recipient ? [recipient] : []);
  const [notice, setNotice] = useState("");
  const seats = whisperRecipients(world);
  const draft = deck.get(card, open) ?? {
    title: publicText(published?.title ?? card.publicTitle ?? (card === newClue ? "" : card.name)),
    text: publicText(published?.body ?? card.text),
  };
  const title = publicText(draft.title).trim();
  const content = publicText(draft.text).trim();
  const existing = !open && published?.kind === "clue" && title === publicText(published.title) && content === publicText(published.body);
  const giving = existing && world.latestCharacters.size > 0;
  const invalid = disabled || !title || (!content && !giving && (open || card !== newClue)) || title.length > 240 || content.length > 50_000;
  const stale = targets.some(target => !seats.some(row => sameRecipient(target, row)));
  const validTargets = targets.length > 0 && !stale;
  const send = (privateNote: boolean) => {
    if (open !== privateNote || invalid || (privateNote && !validTargets) || (giving && !holders.length)) return;
    setNotice("");
    void run(async () => {
      // 私发只认仍在座的成员席位。缺席时中止，绝不把空目标当成公开。两种发送均由会话新建资料。
      const current = whisperRecipients(session.world);
      if (privateNote && !targets.every(target => current.some(row => sameRecipient(target, row)))) {
        setNotice("收件人已换座或离席，请重新选择。");
        setTargets([]);
        return;
      }
      if (giving && published) {
        await session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: {
          kind: "story.clue.give", artifactId: published.artifactId, characterIds: holders,
          ...(world.activeModule && { sourceModuleId: pkg.moduleId }),
        } } });
      } else if (!privateNote && card.kind === "clue" && (holders.length || card === newClue)) {
        const hash = card.id && (deck.hashes.get(card.id) ?? await moduleClueArtifactId(pkg, card.id));
        const artifactId = hash && !session.world.artifacts.has(hash) ? hash : crypto.randomUUID();
        // 即使旧卡已占用哈希，另发的新卡也能按同一不透明编号关联，避免在公开事件暴露原始条目名。
        const sourceRef = hash && world.activeModule ? { moduleId: pkg.moduleId, revision: pkg.revision, clueHash: hash } : undefined;
        await session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: {
          kind: "story.clue.publish", artifactId, title, body: content, characterIds: holders, ...(sourceRef && { sourceRef }),
        } } });
      } else {
        await session.deliverClueV2({ clueId: card.id, kind: card.kind, title, content,
          targetSeatIds: privateNote ? targets.map(row => row.seatId) : undefined });
      }
      setNotice(privateNote ? "已私发给 " + targets.map(row => row.name).join("、") : giving ? "已记录获得者" : "已公开给全桌");
      setOpen(false);
      setTargets([]);
      setHolders([]);
      deck.edit(card, privateNote);
    }, "还没确认是否送达，请查看本桌资料再决定是否重发。");
  };
  const change = (patch: Partial<typeof draft>) => { setNotice(""); deck.edit(card, open, { ...draft, ...patch }); };
  return <article className="grid min-w-0 grid-cols-1 gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs" aria-label={card.name}>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <b className="break-words text-sm text-ink">{card.name}</b>
      {pinned && <span className="text-[11px] text-brass">📍 当前相关</span>}
      <SourceLink tools={tools} refs={card.refs} />
    </div>
    {card.id && <div className="max-h-28 overflow-auto whitespace-pre-wrap break-words text-xs leading-5 text-amber-100/80">
      <span className="mr-2 rounded bg-amber-950 px-1.5 py-0.5 text-amber-300">仅守秘人</span><ModuleRichText text={card.truth || "无额外备注"} />
    </div>}
    {card.kind === "clue" && card.id && pkg.keeperGuide?.preparation?.publicClues?.length ?
      <ClueDiscoveryGuidance compact modulePackage={pkg} clueId={card.id} publicText={content}
        sourceTextBySourceId={tools.reader.texts} onJumpToSource={tools.reader.jump} /> : null}
    <Input aria-label={"发送标题：" + card.name} className="h-8 text-xs" placeholder="填写发送标题" maxLength={240} disabled={disabled}
      value={draft.title} onChange={event => change({ title: event.target.value })} />
    <label className="grid gap-1 text-zinc-400">{open ? "私发草稿 · 仅所选调查员和 KP 可见" : "玩家可见草稿"}
      <Textarea aria-label={"玩家可见草稿：" + card.name} className="min-h-20 text-sm" rows={3} maxLength={50000}
        disabled={disabled} value={draft.text} placeholder="写下这次要告诉调查员的内容"
        onChange={event => change({ text: event.target.value })} />
    </label>
    {content.length > 50000 && <p role="alert">每张纸条最多 5 万字，请分开发送。</p>}
    {content && <div className="max-h-32 overflow-auto rounded bg-black/30 p-2 leading-5 text-zinc-300">
      <b className={open ? "text-sky-300" : "text-emerald-200"}>{open ? "私发预览" : "公开预览"} · {title}</b>
      <ModuleRichText text={content} />
    </div>}
    {!open && card.kind === "clue" && world.latestCharacters.size > 0 && <fieldset className="flex flex-wrap gap-2">
      <legend className="text-zinc-400">{existing ? "已公开 · 补记获得者" : "实际获得线索的调查员（可选）"}</legend>
      {[...world.latestCharacters.values()].map(row => {
        const received = !!existing && !!published && !!world.tableStory.holders.get(published.artifactId)?.has(row.id);
        return <label key={row.id}><input type="checkbox" disabled={disabled || received} checked={received || holders.includes(row.id)}
          onChange={event => setHolders(event.target.checked ? [...holders, row.id] : holders.filter(id => id !== row.id))} /> {row.name}</label>;
      })}
    </fieldset>}
    {open && <fieldset className="grid gap-2 rounded border border-sky-900 bg-sky-950/20 p-2 text-sky-100">
      <legend>仅所选调查员和 KP 可见</legend>
      {seats.length === 0 && <p>还没有入座的调查员。</p>}
      {stale && <p role="alert">收件人已换卡或离席，请重新选择。</p>}
      {seats.map(row => <label key={row.seatId} className="flex items-center gap-2">
        <input type="checkbox" disabled={disabled} checked={!stale && targets.some(target => sameRecipient(target, row))} onChange={event =>
          setTargets(event.target.checked ? [...(stale ? [] : targets), row] : targets.filter(target => !sameRecipient(target, row)))} />{row.name}
      </label>)}
      <Button variant="secondary" className="h-8 text-xs" disabled={invalid || !validTargets} onClick={() => send(true)}>仅发给所选调查员</Button>
    </fieldset>}
    <div className="sticky bottom-0 flex flex-wrap gap-2 bg-zinc-950 py-1">
      <Button className="h-8 grow bg-rose-950 px-2 text-xs text-rose-100 hover:bg-rose-900"
        disabled={invalid || open || (giving && !holders.length)} onClick={() => send(false)}>{giving ? "标记所选角色已获得" : "直接公开给全桌"}</Button>
      <Button className="h-8 grow bg-sky-950 px-2 text-xs text-sky-100 hover:bg-sky-900"
        disabled={disabled} aria-expanded={open} onClick={() => { setTargets([]); setNotice(""); setOpen(!open); }}>{open ? "返回公开稿" : "私塞纸条 ▾"}</Button>
    </div>
    {notice && <p role="status" className="text-emerald-200">{notice}</p>}
  </article>;
}

export function DirectorClueDeck({ tools, deck, matches }: { tools: DirectorTools; deck: Deck; matches: ReadonlySet<string> }) {
  const [query, setQuery] = useState("");
  const [choice, select] = useState<Card>();
  const selected = choice?.id ? deck.cards.find(row => row.id === choice.id) : choice;
  const key = query.trim().toLocaleLowerCase();
  const filtered = deck.cards.filter(card => {
    const draft = deck.get(card);
    return !key || [card.name, card.truth, card.text, draft?.title, draft?.text].some(value => value?.toLocaleLowerCase().includes(key));
  });
  const names = ["当前场景关联", "本团已公开", "其余模组线索"];
  const groups = names.map((): Deck["cards"] => []);
  for (const card of pinFirst(filtered, tools.local, matches)) {
    groups[tools.local.has(card.id) ? 0 : deck.published.has(card.id) ? 1 : 2]!.push(card);
  }
  return <div className="grid min-w-0 gap-2">
    <div className="sticky top-0 z-10 grid min-w-0 gap-2 bg-zinc-950 pb-2">
      <Input type="search" aria-label="搜索全部模组线索" placeholder="搜索线索、手记和纸条" value={query} onChange={event => setQuery(event.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" className="h-8 px-2 text-xs" onClick={() => select(newClue)}>新建线索</Button>
        <Button variant="secondary" className="h-8 px-2 text-xs" onClick={() => select(paper)}>+ 临时手写新纸条</Button>
        {selected && <Button variant="ghost" className="h-8 px-1 text-xs" onClick={() => select(undefined)}>收起</Button>}
      </div>
      {selected && <div key={JSON.stringify([selected.kind, selected.id])} className="max-h-[50vh] min-w-0 overflow-y-auto">
        <ClueCard tools={tools} deck={deck} card={selected}
          pinned={!!selected.id && (tools.local.has(selected.id) || matches.has(selected.id))} />
      </div>}
    </div>
    <div className="grid max-h-[38vh] gap-2 overflow-y-auto" aria-label="线索与纸条牌堆">
      {groups.map((cards, i) => <details key={names[i] + (key ? "-search" : "")} open={key ? !!cards.length : i === 0}>
        <summary className="cursor-pointer py-1 text-xs text-brass">{names[i]} · {cards.length}</summary>
        <div className="flex flex-wrap gap-1.5 py-1">{cards.map(card =>
          <button key={card.id} type="button" aria-pressed={selected?.id === card.id} onClick={() => select(card)}
            className="max-w-full rounded-full border border-zinc-700 px-2 py-1 text-left text-xs [overflow-wrap:anywhere] hover:border-brass aria-pressed:bg-brass/15">
            {card.name}{deck.published.has(card.id) && <span className="ml-1 text-emerald-300">已公开</span>}</button>)}</div>
      </details>)}
      {!filtered.length && <p className="text-xs text-zinc-400">没有找到相符的线索。</p>}
    </div>
  </div>;
}

export function CheckFollowUp({ tools, deck, check, matches }: {
  tools: DirectorTools; deck: Deck; check: DirectorCheck; matches: ReadonlySet<string>;
}) {
  const [editing, setEditing] = useState<{ id: string; recipient?: Recipient }>();
  const [published, setPublished] = useState(new Set<string>());
  const publish = (card: Deck["cards"][number]) => {
    // 快捷公开始终使用原始玩家稿，绝不读取可能正在私发的编辑内容。
    const title = card.publicTitle ?? card.name;
    const content = card.text.trim();
    if (!content || content.length > 50_000 || !title || title.length > 240 || published.has(card.id)) return;
    void tools.run(async () => {
      await tools.session.deliverClueV2({ clueId: card.id, kind: card.kind, title, content });
      setPublished(previous => new Set(previous).add(card.id));
    }, "还没确认是否送达，请查看本桌资料再决定是否重发。");
  };
  const recipient = whisperRecipients(tools.world).find(row => row.seatId === check.seatId && row.characterId === check.characterId);
  const cards = pinFirst(deck.cards.filter(card => matches.has(card.id) || tools.local.has(card.id)), tools.local, matches);
  const active = cards.find(card => card.id === editing?.id);
  if (!cards.length) return null;
  return <section aria-label={"检定相关线索：" + check.name} className="grid min-w-0 gap-2 rounded-md border border-brass/30 bg-brass/5 p-2 text-xs">
    <p className="font-semibold text-brass">{check.name} · {check.skill || "行动"} · {check.status}</p>
    <div className="grid max-h-28 gap-1 overflow-y-auto">{cards.map(card => <div key={card.id} className="flex flex-wrap items-center gap-2">
      <b className="mr-auto text-zinc-200">{card.name}</b>
      {recipient && <button type="button" className="text-sky-300 hover:underline" onClick={() => setEditing({ id: card.id, recipient })}>编辑并塞给 TA</button>}
      <button type="button" className="text-brass hover:underline" onClick={() => setEditing({ id: card.id })}>改字公开</button>
      {published.has(card.id) || deck.published.has(card.id) ? <span role="status" className="text-emerald-300">已公开给全桌</span>
        : card.text.trim() && card.text.trim().length <= 50_000 && (card.publicTitle ?? card.name).length <= 240 &&
          <button type="button" className="rounded bg-rose-950 px-2 py-1 text-rose-100 hover:bg-rose-900"
            disabled={tools.disabled} title={"直接公开给全桌 · " + card.text} onClick={() => publish(card)}>直接公开</button>}
    </div>)}</div>
    {active && <>
      <ClueCard key={JSON.stringify(editing)} tools={tools} deck={deck} card={active} recipient={editing?.recipient} />
      <button type="button" className="text-zinc-400" onClick={() => setEditing(undefined)}>收起草稿</button>
    </>}
  </section>;
}

// 独立的「当前行动」弹窗也能使用同一组纸条，不向调查员请求或渲染主持资料。
export function useKeeperActionClues({ session, world, eventViews, modulePackage, readOnly, onError }: {
  eventViews?: DirectorProps["eventViews"];
  session?: RoomSessionV2; world: RoomWorldStateV2; modulePackage?: ModulePackageV1; readOnly?: boolean; onError?: DirectorProps["onError"];
}) {
  const [loaded, setLoaded] = useState<{ session: RoomSessionV2; pkg: ModulePackageV1; text?: string }>();
  const selected = world.activeModule;
  const allowed = (world.checkRequests.size > 0 || world.tableChecks.checks.size > 0) && sessionCanUseHumanKeeperWorkbench(session, world);
  useEffect(() => {
    if (!allowed || modulePackage || !selected || !session.getKeeperModule) return;
    let live = true;
    void session.getKeeperModule().then(stored => {
      if (live && stored) setLoaded({ session, pkg: stored.package, text: stored.sourceText });
    }, () => undefined);
    return () => { live = false; };
  }, [allowed, session, modulePackage, selected?.moduleId, selected?.revision]);
  const pkg = modulePackage ?? (selected && loaded && loaded.session === session ? loaded.pkg : undefined);
  return (requestId?: string) => {
    if (!allowed || !pkg || (selected && (selected.moduleId !== pkg.moduleId || selected.revision !== pkg.revision))) return null;
    return <ActionClues key={JSON.stringify([world.roomId, pkg.moduleId, pkg.revision, session.localSeat.seatId, requestId])}
      modulePackage={pkg} session={session} world={world} eventViews={eventViews} readOnly={readOnly} onError={onError}
      requestId={requestId} sourceText={loaded && pkg === loaded.pkg ? loaded.text : undefined} />;
  };
}

function ActionClues(props: DirectorProps & { requestId?: string }) {
  const tools = useDirectorTools(props);
  const deck = useClueDeck(tools);
  // 申请与待掷骰的纸条紧跟各自的裁定卡。已结算和多人检定则为每位调查员保留最近一次。
  const seen = new Set<string>();
  const checks = tools.checks.filter(check => {
    if (props.requestId) return check.id === props.requestId;
    if (props.world.checkRequests.has(check.id) && !props.world.checkClosures.has(check.id)
      && !props.world.checkAuthorizations.get(check.id)?.resolvedByEventId) return false;
    if (seen.has(check.characterId)) return false;
    seen.add(check.characterId);
    return true;
  });
  return <>
    {checks.map(check => <CheckFollowUp key={check.id} tools={tools} deck={deck} check={check} matches={tools.index.matching(check.skill)} />)}
    {tools.error && <p role="alert">{tools.error}</p>}
    {tools.reader.drawer}
  </>;
}
