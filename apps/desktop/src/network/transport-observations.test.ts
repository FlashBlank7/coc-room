import { afterEach, describe, expect, it, vi } from "vitest";
import { createTransportObserver, getTransportObservations } from "./transport-observations";

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

describe("bounded transport state observations", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it("keeps at most 256 anonymous state-only entries and makes no IPC call without the explicit QA flag", () => {
    vi.stubGlobal("__COC_ROOM_QA_TRANSPORT_OBSERVATIONS__", undefined);
    const record = createTransportObserver();
    for (let index = 0; index < 300; index++) record("private-real-peer-id", { at: 1_800_000_000_000 + index, generation: 1, relayConnected: false, relayMember: false, rtcState: "disconnected", iceState: "disconnected", channelState: "open", present: true, reason: "rtc-state" });
    const entries = getTransportObservations();
    expect(entries).toHaveLength(256);
    expect(entries[0]?.at).toBe(1_800_000_000_044);
    expect(entries.at(-1)?.peer).toMatch(/^p[1-9][0-9]*$/u);
    expect(JSON.stringify(entries)).not.toContain("private-real-peer-id");
    expect(Object.keys(entries.at(-1)!).sort()).toEqual(["at", "peer", "generation", "relayConnected", "relayMember", "rtcState", "iceState", "channelState", "present", "reason"].sort());
    expect(invoke).not.toHaveBeenCalled();
  });

  it("uses only the restricted observation command when the native QA flag is present", async () => {
    vi.stubGlobal("__COC_ROOM_QA_TRANSPORT_OBSERVATIONS__", true);
    createTransportObserver()("another-real-peer", { at: Date.now(), generation: 2, relayConnected: true, relayMember: true, rtcState: "connected", iceState: "connected", channelState: "open", present: true, reason: "channel-open" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("record_transport_observation", { observation: expect.objectContaining({ peer: expect.stringMatching(/^p[1-9][0-9]*$/u), generation: 2 }) });
  });
});
