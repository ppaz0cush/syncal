import { CircleCheck, CircleX } from 'lucide-react';
import type { ConnectionCheck, ConnectionTestResult } from '../../shared/api';
import { cx } from '../ui/cx';

function Check({ label, ok, detail }: ConnectionCheck) {
  const Icon = ok ? CircleCheck : CircleX;
  return (
    <li className="flex items-start gap-1.5">
      <Icon size={14} aria-hidden className={cx('mt-0.75 shrink-0', ok ? 'text-ok' : 'text-bad')} />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="sr-only">{ok ? 'Passed: ' : 'Failed: '}</span>
        {label}
        {detail && <span className="text-muted">: {detail}</span>}
      </span>
    </li>
  );
}

/** The outcome of a connection test or of the diagnostics, with every single check. */
export function CheckResults({ result }: { result: ConnectionTestResult }) {
  return (
    <>
      <p className="font-medium">{result.message}</p>
      {result.checks.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {result.checks.map((check, index) => (
            <Check key={index} {...check} />
          ))}
        </ul>
      )}
    </>
  );
}
