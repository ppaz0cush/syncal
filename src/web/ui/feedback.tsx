import { CircleAlert, CircleX, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { errorLines, errorMessage } from '../api/client';
import { Button } from './button';
import { cx } from './cx';

const notices = {
  info: { icon: Info, box: 'border-line bg-panel', iconTone: 'text-muted' },
  warn: { icon: CircleAlert, box: 'border-line bg-warn-soft', iconTone: 'text-warn' },
  bad: { icon: CircleX, box: 'border-line bg-bad-soft', iconTone: 'text-bad' },
};

/** A short message inside the page. `actions` sit at the end of the line, or below it on phones. */
export function Notice({
  tone,
  title,
  actions,
  className,
  children,
  live,
}: {
  tone: keyof typeof notices;
  title?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
  /** Announce it when it appears after a user action. */
  live?: boolean;
}) {
  const { icon: Icon, box, iconTone } = notices[tone];
  return (
    <div
      role={live ? (tone === 'bad' ? 'alert' : 'status') : undefined}
      className={cx('flex flex-wrap items-start gap-x-4 gap-y-2 rounded-md border px-3 py-2', box, className)}
    >
      <Icon size={15} aria-hidden className={cx('mt-0.5 -mr-2 shrink-0', iconTone)} />
      <div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
        {title && <p className="font-medium">{title}</p>}
        {children}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A failed request inside a form or dialog. */
export function ErrorNotice({ error, title, actions, className }: { error: unknown; title?: string; actions?: ReactNode; className?: string }) {
  const lines = errorLines(error);
  return (
    <Notice tone="bad" live title={title} actions={actions} {...(className ? { className } : {})}>
      <p>{errorMessage(error)}</p>
      {lines.length > 0 && (
        <ul className="mt-1 list-disc pl-4">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </Notice>
  );
}

/** Replaces content that could not be loaded. */
export function LoadError({ error, what, onRetry, busy }: { error: unknown; what: string; onRetry: () => void; busy?: boolean }) {
  return (
    <ErrorNotice
      error={error}
      title={`${what} could not be loaded`}
      actions={
        <Button size="sm" onClick={onRetry} busy={busy ?? false}>
          Try again
        </Button>
      }
    />
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-3 py-8 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mx-auto mt-1 max-w-md text-muted">{children}</div>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cx('block h-3.5 animate-pulse rounded-sm bg-hover', className)} />;
}

/** Rows with the height of the content that replaces them. */
export function SkeletonRows({
  rows,
  className,
  label,
  before,
}: {
  rows: number;
  className: string;
  label: string;
  /** Height of what appears above the rows, such as a table header. */
  before?: string;
}) {
  return (
    <div role="status" aria-label={label}>
      {before && <div className={cx('border-b', before)} />}
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className={cx('flex items-center gap-8 border-b px-3', className)}>
          <Skeleton className="w-2/5 max-w-64" />
          <Skeleton className="w-1/5 max-w-28" />
          <Skeleton className="w-1/6 max-w-24 max-md:hidden" />
        </div>
      ))}
    </div>
  );
}
