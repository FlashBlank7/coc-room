export type TransportObservationReason = "relay-ready" | "relay-joined" | "relay-left" | "relay-down" | "rtc-state" | "channel-open" | "channel-close" | "channel-error" | "disconnect-grace-start" | "disconnect-grace-expired" | "peer-removed" | "stop" | "peer-created" | "negotiation-fallback";

export interface TransportObservation {
  at: number;
  peer: string | null;
  generation: number;
  relayConnected: boolean;
  relayMember: boolean;
  rtcState: RTCPeerConnectionState | null;
  iceState: RTCIceConnectionState | null;
  channelState: RTCDataChannelState | null;
  present: boolean;
  reason: TransportObservationReason;
}

const LIMIT = 256;
const observations: TransportObservation[] = [];
const pending: TransportObservation[] = [];
let nextAnonymousPeer = 0;
let flushing = false;

/** State only: raw peer IDs stay inside this closure and never enter an observation. */
export function createTransportObserver(): (peerId: string, state: Omit<TransportObservation, "peer">) => void {
  const aliases = new Map<string, string>();
  return (peerId, state) => {
    let peer = aliases.get(peerId);
    if (!peer) {
      if (aliases.size >= 64) aliases.delete(aliases.keys().next().value!);
      nextAnonymousPeer = nextAnonymousPeer % 999_999 + 1;
      peer = `p${nextAnonymousPeer}`;
      aliases.set(peerId, peer);
    }
    const observation: TransportObservation = { at: state.at, peer, generation: state.generation, relayConnected: state.relayConnected, relayMember: state.relayMember, rtcState: state.rtcState, iceState: state.iceState, channelState: state.channelState, present: state.present, reason: state.reason };
    observations.push(observation);
    if (observations.length > LIMIT) observations.shift();
    // Only the fail-closed native QA setup supplies this flag. Ordinary app
    // windows make no enablement probe and incur no diagnostic IPC.
    if ((globalThis as { __COC_ROOM_QA_TRANSPORT_OBSERVATIONS__?: boolean }).__COC_ROOM_QA_TRANSPORT_OBSERVATIONS__ !== true) return;
    pending.push(observation);
    if (pending.length > LIMIT) pending.shift();
    void flush();
  };
}

export function getTransportObservations(): readonly TransportObservation[] {
  return observations.map((observation) => ({ ...observation }));
}

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    while (pending.length) {
      const observation = pending.shift()!;
      try { await invoke("record_transport_observation", { observation }); } catch { /* Observability cannot change transport behavior. */ }
    }
  } catch { pending.length = 0; }
  finally { flushing = false; }
}
