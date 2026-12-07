import { describe, expect, it } from "vitest";
import { peerMessageSchema, relayClientEnvelopeSchema } from "../src/schemas/relay.js";

const jobId = "e046968e-1b9e-41c9-8ef5-27c2537d8d50";
const cancel = { kind: "ai.job.cancel", jobId };
const toHost = (payload: unknown) => ({ kind: "relay", targetPeerId: "host-peer", payload });

describe("requester cancellation", () => {
  it.each([{}, { reason: "user_stopped" }, { reason: "approval_timeout" }])("accepts %o", fields => {
    const envelope = toHost({ ...cancel, ...fields });
    expect(relayClientEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it.each([{ kind: "ai.job.cancel" }, { ...cancel, jobId: "job-1" }, { ...cancel, reason: "cancelled" },
    { ...cancel, reason: null }, { ...cancel, requesterSeatId: "someone-else" }])("rejects %o", payload => {
    expect(relayClientEnvelopeSchema.safeParse(toHost(payload)).success).toBe(false);
  });

  it.each(["queued", "running", "completed", "failed", "cancelled"])("retains %s status envelopes", status => {
    const message = { kind: "ai.job.status", jobId, status, message: "existing peer" };
    expect(peerMessageSchema.parse(message)).toEqual(message);
  });
});
