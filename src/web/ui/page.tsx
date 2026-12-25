import type { ReactNode } from 'react';
import { cx } from './cx';

export const APP_NAME = 'syncal';

export function Page({
  title,
  description,
  breadcrumb,
  actions,
  narrow,
  children,
}: {
  title: string;
  description?: ReactNode;
  breadcrumb?: ReactNode;
  actions?: ReactNode;
  narrow?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cx('px-4 pt-4 pb-8 lg:px-6 lg:pt-5', narrow ? 'max-w-4xl' : 'max-w-[96rem]')}>
      <title>{`${title} · ${APP_NAME}`}</title>
      {breadcrumb && <nav aria-label="Breadcrumb" className="mb-1 text-muted">{breadcrumb}</nav>}
      <header className="mb-4 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 tabIndex={-1} className="text-lg font-semibold [overflow-wrap:anywhere]">
            {title}
          </h1>
          {description && <p className="max-w-3xl text-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}
