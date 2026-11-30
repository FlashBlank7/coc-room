import {
  createRelayFragments,
  type PeerMessageV1,
} from "@coc-room/protocol";

export const DIRECT_MESSAGE_BYTES = 60 * 1024;
export const DIRECT_BUFFER_HIGH_WATER = 1024 * 1024;
export const DIRECT_BUFFER_LOW_WATER = 256 * 1024;
export const DIRECT_QUEUE_MAX_BYTES = 24 * 1024 * 1024;
export const DIRECT_QUEUE_MAX_MESSAGES = 128;
export const DIRECT_QUEUE_TTL_MS = 120_000;

interface QueuedMessage {
  frames: string[];
  next: number;
  bytes: number;
  expiresAt: number;
  accepted: boolean;
}

/** One FIFO per DataChannel. A true result also includes bounded, pending sends. */
export class DirectMessageQueue {
  private readonly pending: QueuedMessage[] = [];
  private bufferedBytes = 0;
  private timer?: ReturnType<typeof globalThis.setTimeout>;
  private closed = false;
  private draining = false;
  private relayOnly = false;

  get usingRelay(): boolean {
    return this.relayOnly;
  }

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly fallback: (frames: readonly string[]) => boolean,
    private readonly reportError: (message: string) => void,
  ) {}

  enqueue(message: PeerMessageV1, serialized: string, messageBytes: number): boolean {
    if (this.closed || this.channel.readyState !== "open") return false;
    // Check an upper bound before allocating all base64 frames. Each 32 KiB
    // fragment has fewer than 512 bytes of JSON metadata.
    const estimatedBytes = messageBytes <= DIRECT_MESSAGE_BYTES
      ? messageBytes
      : 4 * Math.ceil(messageBytes / 3) + Math.ceil(messageBytes / (32 * 1024)) * 512;
    if (this.pending.length >= DIRECT_QUEUE_MAX_MESSAGES ||
      this.bufferedBytes + estimatedBytes > DIRECT_QUEUE_MAX_BYTES) {
      this.reportError("直连发送队列已满，请等待当前资料发送完成后重试");
      return false;
    }
    let frames: string[];
    try {
      frames = messageBytes <= DIRECT_MESSAGE_BYTES ? [serialized] :
        createRelayFragments(message, globalThis.crypto.randomUUID()).map((fragment) => JSON.stringify(fragment));
    } catch {
      this.reportError("无法拆分直连消息，消息格式无效");
      return false;
    }
    const entry: QueuedMessage = {
      frames,
      next: 0,
      bytes: frames.reduce((total, frame) => total + new TextEncoder().encode(frame).byteLength, 0),
      expiresAt: Date.now() + DIRECT_QUEUE_TTL_MS,
      accepted: true,
    };
    if (this.bufferedBytes + entry.bytes > DIRECT_QUEUE_MAX_BYTES) {
      this.reportError("直连发送队列已满，请等待当前资料发送完成后重试");
      return false;
    }
    if (this.relayOnly) {
      entry.accepted = this.fallback(entry.frames);
      if (!entry.accepted) this.reportError("此直连通道已切换中继，中继暂不可用，请等待重新连接后同步房间");
      return entry.accepted;
    }
    this.pending.push(entry);
    this.bufferedBytes += entry.bytes;
    this.drain();
    return entry.accepted;
  }

  drain(): void {
    if (this.closed || this.draining) return;
    this.draining = true;
    if (this.timer !== undefined) globalThis.clearTimeout(this.timer);
    this.timer = undefined;
    try {
      while (this.pending.length > 0) {
        const entry = this.pending[0]!;
        if (entry.expiresAt <= Date.now()) {
          this.removeFirst();
          entry.accepted = false;
          this.reportError("直连发送等待超时，请重新同步房间");
          continue;
        }
        if (this.channel.readyState !== "open") break;
        const frame = entry.frames[entry.next]!;
        if (this.channel.bufferedAmount + new TextEncoder().encode(frame).byteLength > DIRECT_BUFFER_HIGH_WATER) break;
        try {
          this.channel.send(frame);
          entry.next += 1;
          if (entry.next === entry.frames.length) this.removeFirst();
        } catch {
          // Use the SAME fragment IDs on the relay. Replaying the partial
          // transfer lets the relay finish independently of delayed RTC
          // frames; the shared receiver reassembler delivers it only once.
          this.removeFirst();
          entry.accepted = this.fallback(entry.frames);
          if (entry.accepted) this.relayOnly = true;
          if (!entry.accepted) this.reportError("直连消息发送失败且中继不可用，请重新同步房间");
          // Do not let the rest of this FIFO overtake the failed message on
          // another path. Each queued message is handed to the relay once.
          while (this.pending.length > 0) {
            const remaining = this.pending[0]!;
            this.removeFirst();
            remaining.accepted = this.fallback(remaining.frames);
            if (remaining.accepted) this.relayOnly = true;
            if (!remaining.accepted) this.reportError("待发送直连消息未能送达，请重新同步房间");
          }
          break;
        }
      }
    } finally {
      this.draining = false;
      this.scheduleExpiry();
    }
  }

  /** Flushes pending messages once when a channel closes, never during stop. */
  close(useFallback = false): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== undefined) globalThis.clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.pending.splice(0);
    this.bufferedBytes = 0;
    if (useFallback) {
      for (const entry of pending) {
        if (!this.fallback(entry.frames)) this.reportError("直连已关闭，待发送消息未能送达，请重新同步房间");
      }
    }
  }

  private removeFirst(): void {
    const entry = this.pending.shift();
    if (entry) this.bufferedBytes -= entry.bytes;
  }

  private scheduleExpiry(): void {
    if (this.closed || this.pending.length === 0) return;
    this.timer = globalThis.setTimeout(() => {
      this.timer = undefined;
      this.drain();
    }, Math.max(1, this.pending[0]!.expiresAt - Date.now()));
  }
}
