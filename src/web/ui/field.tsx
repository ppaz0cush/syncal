import { CalendarDays, ChevronDown, Eye, EyeOff } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { formatDayMonthYear, type LocalDate } from '../../shared/time';
import { parseDayMonthYear, parseTimeOfDay } from '../lib/parse';
import { cx } from './cx';

export interface ControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export function Field({
  label,
  help,
  error,
  className,
  children,
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: string | null | undefined;
  className?: string;
  children: (control: ControlProps) => ReactNode;
}) {
  const id = useId();
  const described = [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ');
  return (
    <div className={cx('min-w-0', className)}>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      {children({
        id,
        ...(described ? { 'aria-describedby': described } : {}),
        ...(error ? { 'aria-invalid': true as const } : {}),
      })}
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-bad">
          {error}
        </p>
      )}
      {help && (
        <p id={`${id}-help`} className="mt-1 text-xs text-muted">
          {help}
        </p>
      )}
    </div>
  );
}

export const inputClass = cx(
  'h-8 w-full min-w-0 rounded-md border border-control bg-raised px-2 text-fg touch:h-10',
  'aria-invalid:border-bad disabled:border-line disabled:bg-panel disabled:text-muted',
);

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input type="text" {...props} className={cx(inputClass, className)} />;
}

export function Select({ className, wrapperClassName, ...props }: ComponentProps<'select'> & { wrapperClassName?: string }) {
  return (
    <span className={cx('relative inline-flex min-w-0', wrapperClassName)}>
      <select {...props} className={cx(inputClass, 'appearance-none truncate pr-7', className)} />
      <ChevronDown
        size={14}
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-muted"
      />
    </span>
  );
}

export function PasswordInput({ className, ...props }: ComponentProps<'input'>) {
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;
  return (
    <span className="relative flex">
      <input
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        {...props}
        type={visible ? 'text' : 'password'}
        className={cx(inputClass, 'pr-9 touch:pr-11', className)}
      />
      <button
        type="button"
        aria-label={visible ? 'Hide what is typed' : 'Show what is typed'}
        aria-pressed={visible}
        onClick={() => setVisible(!visible)}
        className="absolute inset-y-0 right-0 flex w-8 items-center justify-center rounded-md text-muted hover:text-fg touch:w-10"
      >
        <Icon size={15} aria-hidden />
      </button>
    </span>
  );
}

/** Text that is parsed on blur or Enter. Unreadable text stays visible so it can be corrected. */
function useParsedText<T extends string>(
  value: T | null,
  format: (value: T) => string,
  parse: (text: string) => T | null,
  onChange: (value: T | null) => void,
  onInvalid: (invalid: boolean) => void,
  required = false,
) {
  const formatted = value === null ? '' : format(value);
  const [text, setText] = useState(formatted);
  useEffect(() => setText(formatted), [formatted]);
  const commit = () => {
    const parsed = parse(text);
    const invalid = parsed === null && (required || text.trim() !== '');
    onInvalid(invalid);
    if (invalid) return;
    if (parsed !== null) setText(format(parsed));
    if (parsed !== value) onChange(parsed);
  };
  return {
    value: text,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      setText(event.target.value);
      if (parse(event.target.value) !== null) onInvalid(false);
    },
    onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === 'Enter') commit();
    },
  };
}

/** dd/MM/yyyy whatever the browser locale is, with the native calendar behind the button. */
export function DateInput({
  value,
  onChange,
  onInvalid,
  className,
  label,
  ...control
}: Partial<ControlProps> & {
  value: LocalDate | null;
  onChange: (value: LocalDate | null) => void;
  onInvalid: (invalid: boolean) => void;
  className?: string;
  /** Names the calendar button. */
  label: string;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const text = useParsedText(value, formatDayMonthYear, parseDayMonthYear, onChange, onInvalid);
  return (
    <span className={cx('relative inline-flex', className)}>
      <input {...control} {...text} type="text" inputMode="numeric" placeholder="dd/mm/yyyy" autoComplete="off" className={cx(inputClass, 'pr-8 touch:pr-10')} />
      <input
        ref={picker}
        type="date"
        tabIndex={-1}
        aria-hidden
        value={value ?? ''}
        onChange={(event) => {
          onInvalid(false);
          onChange(event.target.value || null);
        }}
        className="pointer-events-none absolute inset-y-0 right-0 w-8 opacity-0"
      />
      <button
        type="button"
        aria-label={`Open the calendar for ${label}`}
        onClick={() => picker.current?.showPicker()}
        className="absolute inset-y-0 right-0 flex w-8 items-center justify-center rounded-md text-muted hover:text-fg touch:w-10"
      >
        <CalendarDays size={14} aria-hidden />
      </button>
    </span>
  );
}

/** 24-hour time whatever the browser locale is. */
export function TimeInput({
  value,
  onChange,
  onInvalid,
  className,
  ...control
}: Partial<ControlProps> & {
  value: string;
  onChange: (value: string) => void;
  onInvalid: (invalid: boolean) => void;
  className?: string;
}) {
  const text = useParsedText(
    value,
    (time) => time,
    parseTimeOfDay,
    (time) => time !== null && onChange(time),
    onInvalid,
    true,
  );
  return (
    <input
      {...control}
      {...text}
      type="text"
      inputMode="numeric"
      placeholder="hh:mm"
      autoComplete="off"
      className={cx(inputClass, className)}
    />
  );
}

export function Checkbox({
  label,
  className,
  ...props
}: Omit<ComponentProps<'input'>, 'type'> & { label: ReactNode }) {
  return (
    <label className={cx('inline-flex min-h-7 items-center gap-2 touch:min-h-10', className)}>
      <input type="checkbox" {...props} className="size-3.5 accent-accent touch:size-4.5" />
      <span className="min-w-0">{label}</span>
    </label>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  busy,
  disabled,
  describedBy,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  busy?: boolean;
  disabled?: boolean;
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={() => !busy && onChange(!checked)}
      className="group inline-flex items-center justify-center rounded-full disabled:opacity-50 touch:-mx-1 touch:min-h-10 touch:min-w-10"
    >
      <span
        className={cx(
          'relative inline-block h-4.5 w-8 rounded-full border transition-colors',
          checked ? 'border-accent bg-accent' : 'border-control bg-transparent',
          busy && 'opacity-60',
        )}
      >
        <span
          className={cx(
            'absolute top-1/2 left-0.5 size-3 -translate-y-1/2 rounded-full transition-transform',
            checked ? 'translate-x-3.5 bg-on-accent' : 'bg-control',
          )}
        />
      </span>
    </button>
  );
}
