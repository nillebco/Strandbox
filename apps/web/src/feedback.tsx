/**
 * Feedback for actions that take a while: a button with a pending state, an indeterminate progress bar, a hook that
 * tracks one running action at a time, and app-wide toasts. Presentation only: the actions themselves live elsewhere.
 */

import { type ButtonHTMLAttributes, createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** True while the action this button started is running: spinner, `pendingLabel`, disabled (no double submit). */
  pending?: boolean;
  pendingLabel?: ReactNode;
};

export function Button({ pending = false, pendingLabel, children, disabled, type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} {...rest} disabled={disabled || pending} aria-busy={pending || undefined}>
      {pending ? (
        <>
          <Spinner />
          {pendingLabel ?? children}
        </>
      ) : (
        children
      )}
    </button>
  );
}

/** A thin indeterminate bar, shown while `active` has been true for a moment (no flash for quick actions). */
export function ProgressBar({ active, label = "Working", delay = 300 }: { active: boolean; label?: string; delay?: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(t);
  }, [active, delay]);
  return <div className={`progress${shown ? " on" : ""}`}>{shown && <div role="progressbar" aria-label={label} className="bar" />}</div>;
}

/** One action at a time: `run(key, fn)` marks `pending` with that key until `fn` settles; the error is kept for display. */
export function useAction() {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const run = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setPending(key);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      if (live.current) setError((e as Error).message);
      return undefined;
    } finally {
      if (live.current) setPending(null);
    }
  }, []);
  return { run, pending, error, setError };
}

interface Toast {
  id: number;
  text: string;
  ok: boolean;
  retry?: () => void;
}
type Notify = (text: string, opts?: { ok?: boolean; retry?: () => void }) => void;
const ToastContext = createContext<Notify>(() => {});

/** App-wide toasts (auto-dismissed; an error toast stays longer and may offer a retry). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const next = useRef(0);
  const notify = useCallback<Notify>((text, opts = {}) => {
    next.current += 1;
    setToast({ id: next.current, text, ok: opts.ok ?? true, ...(opts.retry ? { retry: opts.retry } : {}) });
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast((cur) => (cur?.id === toast.id ? null : cur)), toast.ok ? 4000 : 8000);
    return () => clearTimeout(t);
  }, [toast]);
  return (
    <ToastContext.Provider value={notify}>
      {children}
      {toast && (
        <div className={`snack ${toast.ok ? "ok" : "error"}`} role={toast.ok ? "status" : "alert"} key={toast.id}>
          <span>{toast.text}</span>
          {toast.retry && (
            <button
              type="button"
              className="link"
              onClick={() => {
                const r = toast.retry;
                setToast(null);
                r?.();
              }}
            >
              Retry
            </button>
          )}
          <button type="button" className="link dismiss" aria-label="Dismiss" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
