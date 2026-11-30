import { afterEach, describe, expect, it, vi } from "vitest";
import { SceneChangeDeliveryWindow } from "./SceneChangeDeliveryWindow";

afterEach(() => vi.useRealTimers());
describe("scene notification window", () => {
  it("retries once inside five seconds and never polls afterward", async () => {
    vi.useFakeTimers();
    const retry = vi.fn(), window = new SceneChangeDeliveryWindow();
    window.open(retry);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(retry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(retry).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("cancels stale scene retries, stops on shutdown, and ignores a timer waking after expiry", () => {
    vi.useFakeTimers();
    const old = vi.fn(), next = vi.fn(), window = new SceneChangeDeliveryWindow();
    window.open(old);
    vi.advanceTimersByTime(1_000);
    window.open(next);
    vi.advanceTimersByTime(2_500);
    expect(old).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    window.open(old); window.clear(); vi.advanceTimersByTime(5_000);
    expect(old).not.toHaveBeenCalled();
    window.open(old); vi.setSystemTime(Date.now() + 6_000); vi.advanceTimersByTime(2_500);
    expect(old).not.toHaveBeenCalled();
  });
});
