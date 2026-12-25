import { Check, ChevronsUpDown } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { searchable } from '../lib/format';
import { cx } from './cx';
import { inputClass, type ControlProps } from './field';

export interface ComboboxOption {
  value: string;
  label: string;
  /** Shown at the end of the row and searchable. */
  detail?: string;
  /** Additional search terms that are not shown. */
  keywords?: string;
}

const MAX_SHOWN = 100;

/** A select with search, following the ARIA combobox pattern with a list popup. */
export function Combobox({
  options,
  value,
  onChange,
  placeholder,
  disabled,
  emptyText = 'No matches',
  className,
  ...control
}: Partial<ControlProps> & {
  options: ComboboxOption[];
  value: string | null;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  emptyText?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const query = useDeferredValue(text);
  const list = useRef<HTMLUListElement>(null);
  const listId = `${control.id}-list`;
  const selected = options.find((option) => option.value === value);

  const index = useMemo(
    () => options.map((option) => searchable(`${option.label} ${option.detail ?? ''} ${option.keywords ?? ''}`)),
    [options],
  );
  const matches = useMemo(() => {
    const terms = searchable(query).split(/\s+/).filter(Boolean);
    return options.filter((_, position) => terms.every((term) => index[position]!.includes(term)));
  }, [options, index, query]);
  const shown = matches.slice(0, MAX_SHOWN);

  useEffect(() => {
    if (open) list.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' });
  }, [open, active, shown.length]);

  const show = () => {
    if (open || disabled) return;
    setText('');
    setActive(Math.max(0, Math.min(options.findIndex((option) => option.value === value), MAX_SHOWN - 1)));
    setOpen(true);
  };
  const choose = (option: ComboboxOption) => {
    setOpen(false);
    if (option.value !== value) onChange(option.value);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) return show();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((position) => (position + step + shown.length) % Math.max(1, shown.length));
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (shown[active]) choose(shown[active]);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  return (
    <div className={cx('relative', className)}>
      <input
        {...control}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={open ? (selected?.label ?? 'Type to search') : placeholder}
        value={open ? text : (selected?.label ?? '')}
        onChange={(event) => {
          setOpen(true);
          setText(event.target.value);
          setActive(0);
        }}
        onClick={show}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className={cx(inputClass, 'truncate pr-7')}
      />
      <ChevronsUpDown
        size={14}
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-muted"
      />
      <div
        hidden={!open}
        className="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border bg-raised shadow-pop"
      >
        <ul ref={list} id={listId} role="listbox" aria-label="Options" className="max-h-64 overflow-y-auto p-1">
          {open &&
            shown.map((option, position) => (
              <li
                key={option.value}
                id={`${listId}-${position}`}
                role="option"
                aria-selected={option.value === value}
                data-active={position === active || undefined}
                // Keeps the focus in the input.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(option)}
                className="flex min-h-7 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 hover:bg-hover data-active:bg-accent-soft touch:min-h-10"
              >
                <Check size={13} aria-hidden className={cx('shrink-0', option.value !== value && 'invisible')} />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.detail && <span className="shrink-0 text-xs text-muted">{option.detail}</span>}
              </li>
            ))}
        </ul>
        {open && matches.length !== shown.length && (
          <p className="border-t px-3 py-1.5 text-xs text-muted">Showing the first {MAX_SHOWN}. Type to narrow down.</p>
        )}
        {open && shown.length === 0 && <p className="px-3 py-2 text-muted">{emptyText}</p>}
      </div>
      <span role="status" className="sr-only">
        {open && text !== '' ? `${matches.length} matches` : ''}
      </span>
    </div>
  );
}
