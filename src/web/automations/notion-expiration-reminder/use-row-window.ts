import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

const OVERSCAN = 12;
/** The window moves in steps, so scrolling a few pixels renders nothing. */
const STEP = 6;
/** Below this number all rows are rendered. */
const MIN_ROWS = 80;

export type RowSlot = { index: number } | { gap: number; key: string };

/**
 * Renders only the rows near the viewport while the page itself scrolls. All rows need the same height, which is
 * measured from the first element with `data-row`. The `pinned` row, usually the focused one, always stays mounted.
 */
export function useRowWindow(
  container: RefObject<HTMLElement | null>,
  count: number,
  estimatedHeight: number,
  pinned: number,
): RowSlot[] {
  const height = useRef(estimatedHeight);
  const [range, setRange] = useState({ start: 0, end: MIN_ROWS });

  useLayoutEffect(() => {
    const update = () => {
      const element = container.current;
      if (!element) return;
      height.current = element.querySelector('[data-row]')?.getBoundingClientRect().height || height.current;
      const top = -element.getBoundingClientRect().top;
      const first = Math.floor(top / height.current / STEP) * STEP - OVERSCAN;
      const visible = Math.ceil(window.innerHeight / height.current / STEP) * STEP;
      const start = Math.min(Math.max(0, first), Math.max(0, count - visible));
      const end = Math.min(count, Math.max(0, first) + visible + STEP + 2 * OVERSCAN);
      setRange((current) => (current.start === start && current.end === end ? current : { start, end }));
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [container, count]);

  const start = count <= MIN_ROWS ? 0 : range.start;
  const end = count <= MIN_ROWS ? count : Math.min(count, range.end);
  const indexes = Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset);
  if (pinned >= 0 && pinned < count) {
    if (pinned < start) indexes.unshift(pinned);
    else if (pinned >= end) indexes.push(pinned);
  }

  const slots: RowSlot[] = [];
  let position = 0;
  const gap = (until: number) => {
    if (until > position) slots.push({ gap: (until - position) * height.current, key: `gap-${slots.length}` });
  };
  for (const index of indexes) {
    gap(index);
    slots.push({ index });
    position = index + 1;
  }
  gap(count);
  return slots;
}
