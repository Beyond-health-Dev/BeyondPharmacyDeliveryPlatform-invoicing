"use client";
import { useEffect } from "react";

// Re-arm only after a response, abort on hide and catch up once on return.
export function useVisiblePoll(
  task: (signal: AbortSignal) => Promise<boolean | void>,
  interval: number,
  immediate = true,
) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let failures = 0;
    const ready = () => !document.hidden && navigator.onLine;
    function pause() {
      clearTimeout(timer);
      controller?.abort();
      controller = undefined;
    }
    async function run() {
      if (controller || !ready()) return;
      const active = new AbortController();
      controller = active;
      const timeout = setTimeout(() => active.abort(), 20000);
      try {
        const ok = await task(active.signal);
        failures = ok === false || active.signal.aborted ? failures + 1 : 0;
      } catch {
        failures++;
      } finally {
        clearTimeout(timeout);
        if (controller === active) {
          controller = undefined;
          if (ready())
            timer = setTimeout(
              run,
              Math.min(120000, interval * 2 ** Math.min(failures, 3)) * (1 + Math.random() * 0.1),
            );
        }
      }
    }
    const change = () => {
      if (!ready()) pause();
      else if (!controller) {
        clearTimeout(timer);
        void run();
      }
    };
    if (immediate) void run();
    else if (ready()) timer = setTimeout(run, interval);
    document.addEventListener("visibilitychange", change);
    window.addEventListener("online", change);
    window.addEventListener("offline", change);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", change);
      window.removeEventListener("online", change);
      window.removeEventListener("offline", change);
    };
  }, [task, interval, immediate]);
}
