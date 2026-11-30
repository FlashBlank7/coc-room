import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/** Windows supplies paths and physical coordinates through the WebView's native drop event. */
export function useNativeModuleSourceDrop(
  target: RefObject<HTMLElement>,
  onDrop: (paths: string[]) => void,
  onHover: (inside: boolean) => void,
  onError: (message: string) => void,
) {
  const callbacks = useRef({ onDrop, onHover, onError });
  useLayoutEffect(() => { callbacks.current = { onDrop, onHover, onError }; }, [onDrop, onHover, onError]);

  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let active = true;
    const listeners: (() => void)[] = [];
    const track = (remove: () => void) => {
      if (active) listeners.push(remove);
      else remove();
    };
    const failed = (error: unknown) => {
      if (active) console.error("无法监听桌面文件拖放", error);
    };
    const inside = ({ x, y }: { x: number; y: number }) => {
      const scale = window.devicePixelRatio;
      return target.current?.contains(document.elementFromPoint(x / scale, y / scale)) ?? false;
    };
    const view = getCurrentWebview();
    void view.onDragDropEvent(({ payload }) => {
      if (!active) return;
      callbacks.current.onHover((payload.type === "enter" || payload.type === "over") && inside(payload.position));
    }).then(track, failed);
    // The built-in drop can arrive before Rust has registered the user-selected path.
    void view.listen<{ paths: string[]; position: { x: number; y: number }; error?: string }>("module-source-drop", ({ payload }) => {
      if (!active || !inside(payload.position)) return;
      if (payload.error) callbacks.current.onError(payload.error);
      else callbacks.current.onDrop(payload.paths);
    }).then(track, failed);
    return () => {
      active = false;
      listeners.forEach((remove) => remove());
    };
  }, [target]);
}
