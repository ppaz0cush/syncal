import { X } from 'lucide-react';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { errorLines, errorMessage, hasCode } from '../api/client';
import { IconButton } from './button';
import { Status, type StatusLook } from './status';
import { runLooks } from './status';

interface Toast {
  id: number;
  look: StatusLook;
  text: ReactNode;
  action?: ReactNode;
  /** Errors stay until they are dismissed. */
  sticky: boolean;
}

interface ToastApi {
  show: (toast: Omit<Toast, 'id' | 'sticky'> & { sticky?: boolean }) => void;
  success: (text: ReactNode, action?: ReactNode) => void;
  /** `what` completes the sentence "… failed", e.g. "Saving the schedule". */
  failure: (what: string, error: unknown, action?: ReactNode) => void;
}

const ToastContext = createContext<ToastApi | null>(null);
const VISIBLE_MS = 6_000;
const done: StatusLook = { ...runLooks.success, label: 'Done' };

export function useToast(): ToastApi {
  return useContext(ToastContext)!;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((toast) => toast.id !== id)), []);

  const value = useMemo<ToastApi>(() => {
    const show: ToastApi['show'] = ({ sticky = false, ...toast }) => {
      const id = nextId.current++;
      setToasts((list) => [...list.slice(-2), { ...toast, id, sticky }]);
      if (!sticky) setTimeout(() => dismiss(id), VISIBLE_MS);
    };
    return {
      show,
      success: (text, action) => show({ look: done, text, action }),
      failure: (what, error, action) => {
        // The login page already explains this one.
        if (hasCode(error, 'unauthenticated')) return;
        const lines = errorLines(error);
        show({
          look: { ...runLooks.failed, label: `${what} failed` },
          text: [errorMessage(error), ...lines].join(' '),
          action,
          sticky: true,
        });
      },
    };
  }, [dismiss]);

  return (
    <ToastContext value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-3 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-40 flex flex-col items-end gap-2 lg:inset-x-5 lg:bottom-5"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-lg border bg-raised py-2 pr-1.5 pl-3 shadow-pop"
          >
            <div className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
              <Status look={toast.look} className="whitespace-normal" />
              <p>{toast.text}</p>
              {toast.action && (
                <div className="mt-1" onClick={() => dismiss(toast.id)}>
                  {toast.action}
                </div>
              )}
            </div>
            <IconButton icon={X} label="Dismiss" onClick={() => dismiss(toast.id)} />
          </div>
        ))}
      </div>
    </ToastContext>
  );
}
