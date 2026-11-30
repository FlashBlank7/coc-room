import type { ParticipantV1, RelayIngress } from "@coc-room/protocol";
import type { ConnectionPath, RoomWireMessage } from "./RoomTransport";

/** In-process delivery of the same authenticated RoomSessionV2 wire protocol. */
export class SoloLocalTransportHub {
  private readonly transports = new Map<string, SoloLocalTransport>();
  create(participant: ParticipantV1, hostPeerId: string): SoloLocalTransport {
    if (this.transports.has(participant.peerId)) throw new Error("本机席位已连接");
    const transport = new SoloLocalTransport(this, participant, hostPeerId);
    this.transports.set(participant.peerId, transport);
    return transport;
  }
  presence(): void {
    const online = [...this.transports.values()].filter((transport) => transport.started);
    const participants = online.map(({ participant }) => ({ ...participant, status: "online" as const }));
    for (const transport of online) {
      transport.onPresence?.(structuredClone(participants));
      for (const peer of online) if (peer !== transport) transport.onPathChange?.(peer.participant.peerId, "direct");
    }
  }
  deliver(from: SoloLocalTransport, peerId: string, message: RoomWireMessage): boolean {
    const target = this.transports.get(peerId);
    if (!from.started || !target?.started) return false;
    const copy = structuredClone(message);
    // Avoid synchronous re-entry into a session that is still handling auth.
    queueMicrotask(() => {
      if (from.started && target.started) target.onWireMessage?.(from.participant.peerId, copy);
    });
    return true;
  }
}

export class SoloLocalTransport {
  onWireMessage?: (fromPeerId: string, message: RoomWireMessage) => void;
  onPresence?: (participants: ParticipantV1[]) => void;
  onPathChange?: (peerId: string, path: ConnectionPath) => void;
  onRelayStateChange?: (connected: boolean, ingress?: RelayIngress) => void;
  onError?: (message: string) => void;
  started = false;
  constructor(private readonly hub: SoloLocalTransportHub, readonly participant: ParticipantV1, private readonly hostPeerId: string) {}
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Existing UI uses this as the generic availability signal. No relay is created.
    this.onRelayStateChange?.(true);
    this.hub.presence();
  }
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.onRelayStateChange?.(false);
    this.onPresence?.([]);
    this.hub.presence();
  }
  sendToHost(message: RoomWireMessage): boolean { return this.hub.deliver(this, this.hostPeerId, message); }
  sendToPeer(peerId: string, message: RoomWireMessage): boolean { return this.hub.deliver(this, peerId, message); }
}
