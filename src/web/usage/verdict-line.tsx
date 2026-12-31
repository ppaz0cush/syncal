import { CircleAlert, CircleCheck, CircleX, Info, type LucideIcon } from 'lucide-react';
import type { UsageReport } from '../../shared/usage';
import { cx } from '../ui/cx';
import { judgeUsage, type Verdict } from './summary';

const looks: Record<Verdict['tone'], { icon: LucideIcon; className: string }> = {
  ok: { icon: CircleCheck, className: 'text-ok' },
  warn: { icon: CircleAlert, className: 'text-warn' },
  bad: { icon: CircleX, className: 'text-bad' },
  neutral: { icon: Info, className: 'text-fg' },
};

/** Whether something is wrong, in one line. */
export function VerdictLine({ report, outdated }: { report: UsageReport; outdated: boolean }) {
  const { tone, text, detail } = judgeUsage(report, outdated);
  const { icon: Icon, className } = looks[tone];
  return (
    <p role="status" className="flex items-start gap-2">
      <Icon size={18} aria-hidden className={cx('mt-px shrink-0', className)} />
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className={cx('text-base font-semibold', className)}>{text}</span>{' '}
        <span className="text-muted">{detail}</span>
      </span>
    </p>
  );
}
