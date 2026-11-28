import { useRef, useState } from "react";
import type { RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";

/** The operator can correct the table's staging without changing who may watch the game. */
export function InvestigationPartiesV2({ session, world, disabled }: {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  disabled: boolean;
}) {
  const [destination, setDestination] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const investigators = [...world.tableSeats.values()].filter(seat => seat.occupantSeatId && seat.gameRole === "investigator");
  const viewpoint = world.tableStory.viewpoint;
  const locations = new Set(["同桌", viewpoint.location, ...viewpoint.locationsBySeat.values()]);
  const presentIds = selected.filter(id => investigators.some(seat => seat.tableSeatId === id));
  const place = destination.trim();
  const blocked = disabled || busy;

  async function frame(tableSeatIds: string[]) {
    if (blocked || inFlight.current || !place) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await session.submitConfirmed({ type: "table.action", audience: { kind: "room" },
        payload: { action: { kind: "story.viewpoint", location: place, tableSeatIds } } });
      setSelected([]);
      setNotice(tableSeatIds.length ? `已将所选调查员放在「${place}」。` : `接下来主持「${place}」。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "没有保存分组，请重试。");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <div className="grid gap-4 text-sm">
    <p className="text-zinc-400">你可以旁观各处的公开剧情。AI 队友依据角色在场时的见闻行动。会合后，想让同伴知道什么，就在角色发言中告诉对方。</p>
    <p className="text-zinc-300">当前主持地点 <strong className="text-ink">{viewpoint.location}</strong></p>
    <fieldset className="grid gap-2" disabled={blocked}>
      <legend className="mb-2 text-zinc-200">选择要移动的调查员</legend>
      {investigators.map(seat => <label key={seat.tableSeatId} className="flex items-center gap-3 rounded-lg border border-zinc-800 px-3 py-2">
        <input type="checkbox" checked={presentIds.includes(seat.tableSeatId)} onChange={event => setSelected(event.target.checked ? [...presentIds, seat.tableSeatId] : presentIds.filter(id => id !== seat.tableSeatId))}/>
        <span>{seat.name}</span><span className="ml-auto text-zinc-400">{viewpoint.locationsBySeat.get(seat.occupantSeatId!) ?? "同桌"}</span>
      </label>)}
      {investigators.length === 0 && <p className="text-zinc-500">调查员入座后会出现在这里。</p>}
    </fieldset>
    <label className="grid gap-2 text-zinc-200">目的地
      <Input value={destination} disabled={blocked} maxLength={500} list="investigation-party-locations" placeholder="选择或输入，例如「楼上走廊」" onChange={event => setDestination(event.target.value)}/>
      <datalist id="investigation-party-locations">{[...locations].map(location => <option key={location} value={location}/>)}</datalist>
    </label>
    <div className="flex flex-wrap gap-2">
      <Button disabled={blocked || !place || !presentIds.length} onClick={() => void frame(presentIds)}>移动所选调查员</Button>
      <Button variant="secondary" disabled={blocked || !place || !investigators.length} onClick={() => void frame(investigators.map(seat => seat.tableSeatId))}>全员在此会合</Button>
      <Button variant="ghost" disabled={blocked || !place || viewpoint.location === place} onClick={() => void frame([])}>仅切换主持地点</Button>
    </div>
    {notice && <p role="status" className="text-brass">{notice}</p>}
    {error && <p role="alert" className="text-rose-300">{error}</p>}
  </div>;
}
