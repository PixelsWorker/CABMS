import React from 'react';

export interface AccessibleConfirmDialogProps {
  open: boolean;
  title: string;
  description: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  confirmTone?: 'primary' | 'danger';
  initialFocus?: 'cancel' | 'confirm';
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

const FOCUSABLE = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Reusable modal confirmation with safe initial focus and keyboard dismissal. */
export function AccessibleConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  busy = false,
  confirmDisabled = false,
  confirmTone = 'primary',
  initialFocus = 'cancel',
  onConfirm,
  onCancel,
}: AccessibleConfirmDialogProps) {
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const confirmRef = React.useRef<HTMLButtonElement>(null);
  const busyRef = React.useRef(busy);
  const cancelCallbackRef = React.useRef(onCancel);
  const initialFocusRef = React.useRef(initialFocus);
  const confirmDisabledRef = React.useRef(confirmDisabled);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  busyRef.current = busy;
  cancelCallbackRef.current = onCancel;
  initialFocusRef.current = initialFocus;
  confirmDisabledRef.current = confirmDisabled;

  React.useEffect(() => {
    if (!open) return;

    const HTMLElementConstructor = document.defaultView?.HTMLElement;
    previousFocusRef.current = HTMLElementConstructor && document.activeElement instanceof HTMLElementConstructor
      ? document.activeElement as HTMLElement
      : null;
    const preferred = busyRef.current
      ? dialogRef.current
      : initialFocusRef.current === 'confirm' && !confirmDisabledRef.current
        ? confirmRef.current
        : cancelRef.current;
    (preferred ?? dialogRef.current)?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!busyRef.current) cancelCallbackRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter(element => !element.closest('[hidden], [aria-hidden="true"]'));
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous?.isConnected) previous.focus();
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (busy) dialog.focus();
    else if (document.activeElement === dialog || !dialog.contains(document.activeElement)) cancelRef.current?.focus();
  }, [open, busy]);

  if (!open) return null;

  return (
    <div className="cabms-confirmation-backdrop">
      <div
        ref={dialogRef}
        className="cabms-confirmation-dialog cabms-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
      >
        <h2 id={titleId} className="text-lg font-bold text-(--cabms-text-primary)">{title}</h2>
        <div id={descriptionId} className="mt-2 text-sm text-(--cabms-text-secondary)">{description}</div>
        <div className="cabms-confirmation-actions mt-5">
          <button
            ref={cancelRef}
            type="button"
            className="cabms-surface-subtle border cabms-border px-3 py-2 rounded font-semibold text-(--cabms-text-primary)"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={confirmTone === 'danger'
              ? 'cabms-confirmation-danger px-3 py-2 rounded font-semibold'
              : 'cabms-btn-primary px-3 py-2 rounded font-semibold'}
            disabled={busy || confirmDisabled}
            onClick={() => { void onConfirm(); }}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
