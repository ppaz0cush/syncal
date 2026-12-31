import { cx } from '../ui/cx';
import { formatShare } from './format';

export type BarTone = 'normal' | 'warn' | 'bad';

const fills: Record<BarTone, string> = { normal: 'bg-accent', warn: 'bg-warn', bad: 'bg-bad' };
const texts: Record<BarTone, string> = { normal: '', warn: 'font-medium text-warn', bad: 'font-medium text-bad' };

/** Bar and percentage as two cells of the grid of a row. On small screens the bar gets a line of its own. */
export function ShareCells({ share, label, tone }: { share: number; label: string; tone: BarTone }) {
  if (!Number.isFinite(share)) {
    return <span className="text-right text-muted max-lg:col-start-2 max-lg:row-start-1 lg:col-span-2">no free amount</span>;
  }
  const percent = Math.min(100, share * 100);
  return (
    <>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(percent)}
        aria-valuetext={formatShare(share)}
        className="h-1.5 overflow-hidden rounded-full bg-line max-lg:col-span-2 max-lg:row-start-2"
      >
        <div className={cx('h-full', fills[tone], share > 0 && 'min-w-0.5')} style={{ width: `${percent}%` }} />
      </div>
      {/* The bar says the same to screen readers. */}
      <span aria-hidden className={cx('text-right max-lg:col-start-2 max-lg:row-start-1', texts[tone])}>
        {formatShare(share)}
      </span>
    </>
  );
}
