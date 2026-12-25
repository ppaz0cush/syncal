import { LoaderCircle, type LucideIcon } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { cx } from './cx';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'md' | 'sm';

const variants: Record<Variant, string> = {
  primary: 'border-transparent bg-accent text-on-accent hover:bg-accent-hover',
  secondary: 'border-line bg-raised text-fg hover:bg-hover',
  ghost: 'border-transparent text-fg hover:bg-hover',
  danger: 'border-transparent bg-bad-solid text-on-bad hover:opacity-90',
};
const sizes: Record<Size, string> = {
  md: 'h-8 px-3 touch:h-10',
  sm: 'h-7 px-2 touch:h-10 touch:px-3',
};

function buttonClass(variant: Variant, size: Size, className?: string): string {
  return cx(
    'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap no-underline',
    'disabled:opacity-50 aria-disabled:opacity-50',
    variants[variant],
    sizes[size],
    className,
  );
}

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: Variant;
  size?: Size;
  /** Shows progress and ignores clicks, but keeps the focus. */
  busy?: boolean;
}

export function Button({ variant = 'secondary', size = 'md', busy, className, children, ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      className={buttonClass(variant, size, className)}
      {...(busy ? { 'aria-disabled': true, 'aria-busy': true, onClick: (event) => event.preventDefault() } : {})}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  className,
  ...props
}: LinkProps & { variant?: Variant; size?: Size }) {
  return <Link {...props} className={buttonClass(variant, size, className)} />;
}

export function IconButton({
  icon: Icon,
  label,
  className,
  busy,
  ...props
}: Omit<ComponentProps<'button'>, 'children'> & { icon: LucideIcon; label: string; busy?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      {...props}
      aria-label={label}
      className={cx(
        'inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg touch:size-10',
        'disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted',
        className,
      )}
      {...(busy ? { 'aria-disabled': true, 'aria-busy': true, onClick: (event) => event.preventDefault() } : {})}
    >
      {busy ? <Spinner /> : <Icon size={15} aria-hidden />}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle size={14} aria-hidden className={cx('shrink-0 animate-spin', className)} />;
}

const linkClass = 'text-accent underline-offset-2 hover:underline';

export function TextLink({ className, ...props }: LinkProps) {
  return <Link {...props} className={cx(linkClass, className)} />;
}

/** A button that reads like a link, for secondary actions inside text. */
export function TextButton({ className, ...props }: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      {...props}
      className={cx(linkClass, 'touch:inline-flex touch:min-h-10 touch:items-center disabled:opacity-50', className)}
    />
  );
}

export function ExternalLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={cx(linkClass, className)}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
