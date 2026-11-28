import { useLayoutEffect, useRef, useState } from "react";

type RoomTab = "scene" | "canvas" | "clues" | "record";
type MessageAnchor = { id: string; offset: number };
type Bookmark = { top: number; anchor?: MessageAnchor };

function firstVisibleMessage(viewport: HTMLElement): MessageAnchor | undefined {
  const top = viewport.getBoundingClientRect().top;
  const rows = viewport.querySelectorAll<HTMLElement>("[data-sequence][id]");
  // Message rows are laid out in reading order. Lookup only when leaving chat.
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows.item(mid).getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo];
  if (!row) return;
  const offset = row.getBoundingClientRect().top - top;
  if (offset < viewport.clientHeight) return { id: row.id, offset };
}

function positionAt(viewport: HTMLElement, id: string, offset: number): boolean {
  const target = document.getElementById(id);
  if (!target || !viewport.contains(target)) return false;
  viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
  return true;
}

export function useRoomReadingPosition(identity: string, messages: readonly { sequence: number }[]) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<RoomTab>("scene");
  const bookmarks = useRef<Partial<Record<RoomTab, Bookmark>>>({});
  const following = useRef(true);
  const [readingHistory, setReadingHistory] = useState(false);
  const [seenThrough, setSeenThrough] = useState(0);
  const pendingMessage = useRef<string>();
  const latest = messages.at(-1)?.sequence ?? 0;

  function selectTab(next: RoomTab) {
    if (next === tab) return;
    const el = viewportRef.current;
    if (el) {
      bookmarks.current[tab] = { top: el.scrollTop, anchor: tab === "scene" && !following.current ? firstVisibleMessage(el) : undefined };
    }
    setTab(next);
  }

  function trackScroll() {
    const el = viewportRef.current;
    if (!el || tab !== "scene") return;
    following.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 20;
    setReadingHistory(!following.current);
    if (following.current) setSeenThrough(latest);
  }

  function followLoadedMedia() {
    const el = viewportRef.current;
    if (el && tab === "scene" && following.current) el.scrollTop = el.scrollHeight;
  }

  function goToLatest() {
    following.current = true;
    setReadingHistory(false);
    setSeenThrough(latest);
    const el = viewportRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  function goToMessage(id: string) {
    if (tab !== "scene") {
      pendingMessage.current = id;
      selectTab("scene");
      return;
    }
    const el = viewportRef.current;
    if (el && positionAt(el, id, el.clientHeight / 3)) trackScroll();
  }

  useLayoutEffect(() => {
    bookmarks.current = {};
    following.current = true;
    pendingMessage.current = undefined;
    setReadingHistory(false);
    setSeenThrough(0);
    setTab("scene");
  }, [identity]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (tab === "scene" && pendingMessage.current) {
      const located = positionAt(el, pendingMessage.current, el.clientHeight / 3);
      pendingMessage.current = undefined;
      if (located) { trackScroll(); return; }
    }
    if (tab === "scene" && following.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const mark = bookmarks.current[tab];
    if (!mark?.anchor || !positionAt(el, mark.anchor.id, mark.anchor.offset)) el.scrollTop = mark?.top ?? 0;
  }, [identity, tab]);

  useLayoutEffect(() => {
    if (tab !== "scene" || !following.current) return;
    const el = viewportRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setSeenThrough(latest);
  }, [identity, tab, latest]);

  // Changing composer or keyboard height should keep a live reader at the tail.
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (tab !== "scene" || !el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [identity, tab]);

  const unread = readingHistory ? messages.filter(message => message.sequence > seenThrough).length : 0;
  return { tab, selectTab, viewportRef, trackScroll, followLoadedMedia, goToLatest, goToMessage, readingHistory, unread };
}
