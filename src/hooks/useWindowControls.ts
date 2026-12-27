import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState } from "react";
import { isTauriRuntime } from "./usePdfCommands";

export function useWindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const win = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const sync = () => {
      win
        .isMaximized()
        .then((value) => {
          if (!disposed) setMaximized(value);
        })
        .catch(() => {
          // Ignore inside non-desktop contexts.
        });
    };

    sync();
    win
      .onResized(sync)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Ignore listener failure.
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const minimize = useCallback(() => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().minimize();
  }, []);

  const toggleMaximize = useCallback(() => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().toggleMaximize();
  }, []);

  const close = useCallback(() => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().close();
  }, []);

  return { maximized, minimize, toggleMaximize, close };
}
