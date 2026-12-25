import { useId, useRef, type ReactNode } from 'react';
import { Button } from '../ui/button';

/** One line of the automation page: a label, the current value and a button that opens the details in place. */
export function SettingRow({
  label,
  summary,
  open,
  onToggle,
  openLabel,
  closeLabel = 'Close',
  children,
}: {
  label: string;
  summary: ReactNode;
  open: boolean;
  /** Without it the row cannot be collapsed. */
  onToggle?: (open: boolean) => void;
  openLabel: string;
  closeLabel?: string;
  children: ReactNode;
}) {
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <section aria-labelledby={`${id}-label`} className="border-t">
      <div className="flex min-h-10 items-center gap-x-3 py-1 md:gap-x-4">
        <div className="min-w-0 flex-1 md:flex md:items-baseline md:gap-4">
          <h2 id={`${id}-label`} className="shrink-0 font-medium md:w-28">
            {label}
          </h2>
          <div className="min-w-0 [overflow-wrap:anywhere]">{summary}</div>
        </div>
        {onToggle && (
          <Button
            ref={toggle}
            size="sm"
            variant="ghost"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            aria-label={`${open ? closeLabel : openLabel} ${label.toLowerCase()}`}
            onClick={() => onToggle(!open)}
          >
            {open ? closeLabel : openLabel}
          </Button>
        )}
      </div>
      <div id={`${id}-body`} hidden={!open} className="pt-1 pb-4 md:pl-32">
        {open && children}
      </div>
    </section>
  );
}
