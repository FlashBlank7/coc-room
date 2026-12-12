import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { CharactersView } from "../../../views/CharactersView";
import { Button } from "../../ui/Button";

export interface RoomCharacterWorkbenchProps {
  open: boolean;
  roomSession: RoomSessionV2;
  tableSeatId: string | null;
  onZoomOut: () => void;
  onCompleted?: (characterId: string) => void;
}

export function RoomCharacterWorkbench(props: RoomCharacterWorkbenchProps): JSX.Element | null {
  const { roomSession, tableSeatId } = props;
  const world = roomSession.world;
  const seat = tableSeatId ? world.tableSeats.get(tableSeatId) : undefined;
  if (!tableSeatId || !seat || seat.occupantKind !== "human" || seat.gameRole !== "investigator"
    || seat.occupantSeatId !== roomSession.localSeat.seatId) return null;
  return <WorkbenchOverlay key={JSON.stringify([roomSession.room.id, tableSeatId])} {...props} tableSeatId={tableSeatId} world={world} />;
}

function WorkbenchOverlay({ open, roomSession, tableSeatId, onZoomOut, onCompleted, world }: RoomCharacterWorkbenchProps & {
  tableSeatId: string;
  world: RoomSessionV2["world"];
}) {
  const [opened, setOpened] = useState(open);
  const closeRef = useRef(onZoomOut);
  closeRef.current = onZoomOut;
  const zoomButton = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    setOpened(true);
    const previousFocus = document.activeElement;
    zoomButton.current?.focus();
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      dialogRef.current?.animate?.([
        { opacity: 0, transform: "translateY(8px) scale(.96)" },
        { opacity: 1, transform: "translateY(0) scale(1)" },
      ], { duration: 180, easing: "ease-out" });
    }
    const zoomOutOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", zoomOutOnEscape);
    return () => {
      window.removeEventListener("keydown", zoomOutOnEscape);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [open]);
  if (!open && !opened) return null;
  return createPortal(
    <div hidden={!open} className={open ? "fixed inset-0 z-[80] grid place-items-center p-2 sm:p-5" : "hidden pointer-events-none"}>
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={onZoomOut} className="absolute inset-0 bg-black/65 backdrop-blur-sm" />
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-label="原位车卡台" className="relative flex max-h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-brass/50 bg-zinc-950/90 text-zinc-100 shadow-2xl backdrop-blur-xl">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-brass/25 bg-zinc-900/60 px-4 py-2">
          <span className="font-serif text-brass">原位车卡台</span>
          <Button ref={zoomButton} variant="ghost" onClick={onZoomOut}>Zoom Out · 暂收起回桌面</Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <CharactersView session={roomSession} worldV2={world} workbench={{ tableSeatId, onAbandon: () => {
            setOpened(false);
            closeRef.current();
          }, onCompleted: id => {
            onCompleted?.(id);
            closeRef.current();
          } }} />
        </div>
      </section>
    </div>,
    document.body,
  );
}
