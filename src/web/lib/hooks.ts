import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';

const TICK_MS = 15_000;
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function tick(): void {
  if (document.hidden) return;
  now = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    now = Date.now();
    timer = setInterval(tick, TICK_MS);
    document.addEventListener('visibilitychange', tick);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    }
  };
}

/** The current time, updated every 15 seconds while the tab is visible. Keeps relative times fresh. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', listener);
      return () => list.removeEventListener('change', listener);
    },
    () => window.matchMedia(query).matches,
  );
}

/** Tables need this width; narrower screens get lists. */
export const useWideLayout = () => useMediaQuery('(min-width: 48rem)');
/** For tables with many columns or actions. */
export const useDesktopLayout = () => useMediaQuery('(min-width: 64rem)');

/** Counts down from `seconds` to 0. A new `key` restarts it. */
export function useCountdown(seconds: number | null, key: unknown): number {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (seconds === null) {
      setLeft(0);
      return;
    }
    const end = Date.now() + seconds * 1000;
    const update = () => setLeft(Math.max(0, Math.ceil((end - Date.now()) / 1000)));
    update();
    const interval = setInterval(update, 500);
    return () => clearInterval(interval);
  }, [seconds, key]);
  return left;
}

export const TimeZoneContext = createContext<string | null>(null);

/** The app time zone from the settings. All dates and times are shown in it. */
export function useTimeZone(): string {
  const timeZone = useContext(TimeZoneContext);
  if (timeZone === null) throw new Error('useTimeZone needs a TimeZoneContext');
  return timeZone;
}
