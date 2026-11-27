/** One bounded retry of an authoritative scene event. No polling or new event. */
export class SceneChangeDeliveryWindow {
  private timer?: ReturnType<typeof globalThis.setTimeout>;
  private expiresAt = 0;

  open(retry: () => void): void {
    this.clear();
    this.expiresAt = Date.now() + 5_000;
    this.timer = globalThis.setTimeout(() => {
      this.timer = undefined;
      // A suspended browser can wake long after the requested delivery window.
      if (Date.now() >= this.expiresAt) return;
      retry();
    }, 2_500);
  }

  clear(): void {
    if (this.timer !== undefined) globalThis.clearTimeout(this.timer);
    this.timer = undefined;
    this.expiresAt = 0;
  }
}
