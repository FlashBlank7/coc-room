// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useNativeModuleSourceDrop } from "./use-native-module-source-drop";

vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));

it("highlights on native hover and consumes only authorized drops over the target at the current display scale", async () => {
  const hover = vi.fn(), drop = vi.fn(), error = vi.fn(), remove = vi.fn();
  const native = vi.fn().mockResolvedValue(remove);
  const authorized = vi.fn().mockResolvedValue(remove);
  vi.mocked(getCurrentWebview).mockReturnValue({ onDragDropEvent: native, listen: authorized } as unknown as ReturnType<typeof getCurrentWebview>);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("devicePixelRatio", 2);
  const zone = document.createElement("div");
  const hit = vi.fn().mockReturnValue(zone);
  const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { value: hit, configurable: true });
  const ref = { current: zone };
  const { unmount } = renderHook(() => useNativeModuleSourceDrop(ref, drop, hover, error));
  try {
    await waitFor(() => expect(authorized).toHaveBeenCalledWith("module-source-drop", expect.any(Function)));
    const payload = { paths: ["example.pdf"], position: { x: 80, y: 50 } };
    const onNative = native.mock.calls[0]![0];
    const onAuthorized = authorized.mock.calls[0]![1];
    act(() => onNative({ payload: { type: "enter", ...payload } }));
    expect(hit).toHaveBeenCalledWith(40, 25);
    expect(hover).toHaveBeenLastCalledWith(true);
    act(() => onNative({ payload: { type: "drop", ...payload } }));
    expect(drop).not.toHaveBeenCalled();
    act(() => onAuthorized({ payload }));
    expect(drop).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledWith(payload.paths);
    act(() => onAuthorized({ payload: { ...payload, error: "空文件" } }));
    expect(error).toHaveBeenCalledWith("空文件");
    hit.mockReturnValue(document.body);
    act(() => onAuthorized({ payload }));
    expect(drop).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    expect(remove).toHaveBeenCalledTimes(2);
    if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
    else Reflect.deleteProperty(document, "elementFromPoint");
    vi.unstubAllGlobals();
  }
});
