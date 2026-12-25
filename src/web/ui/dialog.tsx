import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { IconButton } from './button';
import { cx } from './cx';

/**
 * A modal built on the native element, which traps the focus and returns it when it closes. Render it only while it is
 * open. The element with `data-autofocus` receives the focus first.
 */
export function Dialog({
  title,
  onClose,
  footer,
  size = 'md',
  children,
}: {
  title: string;
  onClose: () => void;
  footer?: ReactNode;
  size?: 'md' | 'lg';
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    (element.querySelector<HTMLElement>('[data-autofocus]') ?? element.querySelector<HTMLElement>('h2'))?.focus();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        // The browser may close the dialog without a cancelable event.
        if (!dialog.current?.open) onClose();
      }}
      className={cx(
        'm-auto max-h-[calc(100dvh-4rem)] w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border bg-raised p-0 text-fg shadow-pop open:flex',
        'max-md:mb-0 max-md:max-h-[calc(100dvh-2.5rem)] max-md:w-full max-md:max-w-none max-md:rounded-b-none',
        size === 'lg' ? 'md:max-w-3xl' : 'md:max-w-lg',
      )}
    >
      <header className="flex items-center justify-between gap-4 border-b py-2 pr-2 pl-4">
        <h2 id={titleId} tabIndex={-1} className="text-base font-semibold">
          {title}
        </h2>
        <IconButton icon={X} label="Close" onClick={onClose} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">{children}</div>
      {footer && (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t bg-panel px-4 py-2.5 max-md:pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          {footer}
        </footer>
      )}
    </dialog>
  );
}
