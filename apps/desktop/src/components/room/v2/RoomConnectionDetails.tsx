import type { RelayIngress, SeatV2 } from "@coc-room/protocol";
import type { RoomRecord } from "../../../data/repository";
import type { ConnectionPath } from "../../../network/RoomTransport";

interface RoomConnectionDetailsProps {
  room: Pick<RoomRecord, "relayUrl" | "localRole" | "hostPeerId">;
  seats: readonly SeatV2[];
  paths: Readonly<Partial<Record<string, ConnectionPath>>>;
  relayConnected: boolean;
  relayIngress?: RelayIngress;
}

const pathLabels: Record<ConnectionPath, string> = {
  direct: "WebRTC 直连",
  relay: "WebSocket 中继",
  connecting: "正在连接",
  offline: "离线",
};

export function RoomConnectionDetails({ room, seats, paths, relayConnected, relayIngress }: RoomConnectionDetailsProps) {
  const address = getSignalingOrigin(room.relayUrl);
  const peers = room.localRole === "host"
    ? seats.filter((seat) => seat.role === "player").map((seat) => ({
      id: seat.seatId,
      name: seat.displayName,
      path: seat.peerId ? paths[seat.peerId] : "offline" as const,
    }))
    : [{ id: room.hostPeerId, name: "房间创建者", path: paths[room.hostPeerId] }];

  let gateway = "未知（信令未连接）";
  if (relayConnected) {
    gateway = relayIngress === "china-gateway" ? "已识别 CoC Room 网关"
      : relayIngress === "unmarked" ? "未知（未收到网关标记）"
      : "未知（服务端未提供信息）";
  }

  return (
    <details className="relative">
      <summary className="flex h-9 cursor-pointer list-none items-center rounded-lg px-2 text-xs text-zinc-300 hover:bg-zinc-800 sm:px-3">
        连接详情
      </summary>
      <div role="region" aria-label="房间连接详情" className="absolute right-0 z-30 mt-2 max-h-[min(65vh,32rem)] w-[min(22rem,calc(100vw-6rem))] overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-950 p-4 text-xs shadow-2xl">
        <dl className="grid gap-2">
          <div>
            <dt className="text-zinc-400">本机信令地址</dt>
            <dd className="mt-1 select-all break-all font-mono leading-5 text-zinc-100">{address ?? "地址未知"}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt className="text-zinc-400">信令状态</dt>
            <dd className={relayConnected ? "text-emerald-300" : "text-zinc-300"}>{relayConnected ? "已连接" : "未连接"}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt className="text-zinc-400">信令网关</dt>
            <dd className="text-zinc-300">{gateway}</dd>
          </div>
        </dl>
        <section className="mt-3 border-t border-zinc-800 pt-3" aria-label="当前房间消息链路">
          <h2 className="font-medium text-zinc-300">当前房间消息链路</h2>
          {peers.length === 0 ? <p className="mt-2 text-zinc-400">等待朋友加入</p> : (
            <ul className="mt-2 grid gap-2">
              {peers.map(({ id, name, path }) => (
                <li key={id} className="flex justify-between gap-3">
                  <span className="min-w-0 break-words text-zinc-300">{name}</span>
                  <span className={path === "direct" ? "shrink-0 text-emerald-300" : path === "relay" ? "shrink-0 text-amber-300" : "shrink-0 text-zinc-400"}>
                    {path ? pathLabels[path] : "连接方式确认中"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </details>
  );
}

function getSignalingOrigin(address: string): string | undefined {
  try {
    const url = new URL(address);
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.origin;
  } catch {
    // Archived records or manually configured relays may have an invalid URL.
  }
}
