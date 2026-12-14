import { useEffect, useRef } from 'react';

/**
 * Runs `refresh` at local midnight and whenever the window comes back (focus, or visible again), so
 * what a screen derived from "today" does not go stale while it stays open. `refresh` should be
 * cheap and do nothing when the day has not changed.
 */
export function useDayRollover(refresh: () => void): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => refreshRef.current();
    const schedule = () => {
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
      timer = setTimeout(() => {
        try {
          run();
        } finally {
          schedule(); // a refresh that throws must not end the chain: tomorrow's midnight still comes
        }
      }, Math.max(1000, next.getTime() - now.getTime()));
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') run();
    };
    schedule();
    window.addEventListener('focus', run);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', run);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
