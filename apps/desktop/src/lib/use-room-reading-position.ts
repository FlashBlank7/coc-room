import { useEffect, useLayoutEffect, useRef, useState } from "react";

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

function positionAt(viewport: HTMLElement, id: string, offset: number, smooth = false): boolean {
  const target = document.getElementById(id);
  if (!target || !viewport.contains(target)) return false;
  const top = viewport.scrollTop + target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
  if (smooth && typeof viewport.scrollTo === "function") viewport.scrollTo({ top, behavior: "smooth" });
  else viewport.scrollTop = top;
  return true;
}

export function useRoomReadingPosition(identity: string, messages: readonly { sequence: number }[]) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<RoomTab>("scene");
  const bookmarks = useRef<Partial<Record<RoomTab, Bookmark>>>({});
  const following = useRef(true);
  const [readingHistory, setReadingHistory] = useState(false);
  const [seenThrough, setSeenThrough] = useState(0);
  const pendingEvent = useRef<string>();
  const [highlightedEventId, setHighlightedEventId] = useState<string>();
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>();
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

  function locateEvent(eventId: string) {
    const el = viewportRef.current;
    if (!el || !positionAt(el, `table-event-${eventId}`, el.clientHeight / 3,
      !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)) return false;
    following.current = false;
    setReadingHistory(true);
    setHighlightedEventId(eventId);
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedEventId(undefined), 2200);
    return true;
  }

  function jumpToEvent(eventId: string) {
    if (tab !== "scene") {
      pendingEvent.current = eventId;
      selectTab("scene");
      return;
    }
    locateEvent(eventId);
  }

  useEffect(() => () => clearTimeout(highlightTimer.current), []);
  useLayoutEffect(() => {
    bookmarks.current = {};
    following.current = true;
    pendingEvent.current = undefined;
    clearTimeout(highlightTimer.current);
    setHighlightedEventId(undefined);
    setReadingHistory(false);
    setSeenThrough(0);
    setTab("scene");
  }, [identity]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (tab === "scene" && pendingEvent.current) {
      const eventId = pendingEvent.current;
      pendingEvent.current = undefined;
      if (locateEvent(eventId)) return;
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
  return { tab, selectTab, viewportRef, trackScroll, followLoadedMedia, goToLatest, jumpToEvent, highlightedEventId, readingHistory, unread };
}
