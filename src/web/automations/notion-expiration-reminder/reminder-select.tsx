import { useId, useState, type KeyboardEvent } from 'react';
import { MAX_LEAD_DAYS, type ReminderOverride } from '../../../shared/automations/notion-expiration-reminder';
import { plural } from '../../lib/format';
import { parseWholeNumber } from '../../lib/parse';
import { cx } from '../../ui/cx';
import { Input, Select, type ControlProps } from '../../ui/field';
import { describeLeadDays } from './entries';

const presets = [0, 1, 3, 7, 14, 30];

/** Chooses how early to be reminded. With `defaultLeadDays` it edits one entry, which can also inherit or be disabled. */
export function ReminderSelect({
  value,
  onChange,
  defaultLeadDays,
  quiet,
  ...control
}: Partial<ControlProps> & {
  'aria-label'?: string;
  value: ReminderOverride;
  onChange: (value: ReminderOverride) => void;
  defaultLeadDays?: number;
  /** Shows the border only on hover and focus. */
  quiet?: boolean;
}) {
  const [custom, setCustom] = useState<string | null>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  const hintId = useId();
  const days = parseWholeNumber(custom ?? '', 0, MAX_LEAD_DAYS);

  const finish = (keepFocus: boolean, save: boolean) => {
    setReturnFocus(keepFocus);
    setCustom(null);
    if (save && days !== null && !(value.mode === 'days' && value.days === days)) onChange({ mode: 'days', days });
  };

  if (custom !== null) {
    const invalid = days === null && custom !== '';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (days !== null) finish(true, true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(true, false);
      }
    };
    return (
      <span className="flex items-center gap-2">
        <Input
          {...control}
          {...(invalid ? { 'aria-invalid': true } : {})}
          aria-describedby={cx(control['aria-describedby'], hintId)}
          autoFocus
          inputMode="numeric"
          autoComplete="off"
          title={`A whole number from 0 to ${MAX_LEAD_DAYS}. Enter saves, Escape cancels.`}
          className={cx('max-w-16', quiet && 'h-7')}
          value={custom}
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => !invalid && finish(false, true)}
        />
        <span id={hintId} className={cx('whitespace-nowrap', invalid ? 'text-bad' : 'text-muted')}>
          {invalid ? `Use 0 to ${MAX_LEAD_DAYS}` : 'days before'}
        </span>
      </span>
    );
  }

  const choices = value.mode === 'days' && !presets.includes(value.days) ? [...presets, value.days] : presets;
  return (
    <Select
      {...control}
      autoFocus={returnFocus}
      wrapperClassName="w-full"
      className={cx(
        quiet && 'h-7 border-transparent bg-transparent hover:border-control',
        quiet && value.mode === 'default' && 'text-muted',
      )}
      value={value.mode === 'days' ? String(value.days) : value.mode}
      onChange={({ target }) => {
        if (target.value === 'custom') setCustom(value.mode === 'days' ? String(value.days) : '');
        else if (target.value === 'default' || target.value === 'disabled') onChange({ mode: target.value });
        else onChange({ mode: 'days', days: Number(target.value) });
      }}
    >
      {defaultLeadDays !== undefined && (
        <option value="default">Default ({defaultLeadDays === 0 ? 'same day' : plural(defaultLeadDays, 'day')})</option>
      )}
      {choices
        .toSorted((a, b) => a - b)
        .map((preset) => (
          <option key={preset} value={preset}>
            {describeLeadDays(preset)}
          </option>
        ))}
      <option value="custom">Custom…</option>
      {defaultLeadDays !== undefined && <option value="disabled">Disabled</option>}
    </Select>
  );
}
