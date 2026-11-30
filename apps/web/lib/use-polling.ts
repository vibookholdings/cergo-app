"use client";

import { useEffect } from "react";

/** Vuelve a pedir datos cada `ms` mientras la pestaña está visible (para chats en vivo). */
export function usePolling(reload: () => unknown, ms: number, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, ms);
    return () => window.clearInterval(id);
  }, [reload, ms, enabled]);
}
