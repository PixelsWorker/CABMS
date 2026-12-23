import React, { useEffect, useRef, useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleQuestion } from '@fortawesome/free-solid-svg-icons';

/** Compact, keyboard- and touch-operable help disclosure for workflow labels. */
export const WorkflowHelpTooltip: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => {
  const details = useRef<HTMLDetailsElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [open, setOpen] = useState(false);
  const placeTooltip = () => {
    const anchor = details.current?.querySelector('summary');
    if (!details.current?.open || !anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(256, Math.max(0, window.innerWidth - 16));
    const height = tooltip.current?.getBoundingClientRect().height ?? 0;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    const top = rect.bottom + 8 + height <= window.innerHeight
      ? rect.bottom + 8
      : Math.max(8, rect.top - height - 8);
    setPosition({ left, top });
  };
  useEffect(() => {
    if (!open) return;
    const close = () => {
      details.current?.removeAttribute('open');
      setOpen(false);
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);
  return <details ref={details} className="group relative inline-flex align-middle" onKeyDown={event => {
    if (event.key === 'Escape') {
      details.current?.removeAttribute('open');
      details.current?.querySelector('summary')?.focus();
    }
  }} onToggle={() => { const nextOpen = details.current?.open ?? false; setOpen(nextOpen); if (nextOpen) placeTooltip(); }}>
    <summary className="flex h-6 w-6 cursor-pointer list-none items-center justify-center rounded-full text-(--cabms-text-secondary) focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 [&::-webkit-details-marker]:hidden" aria-label={`Help: ${label}`}>
      <FontAwesomeIcon icon={faCircleQuestion} className="h-4 w-4" aria-hidden="true" />
    </summary>
    <span ref={tooltip} role="tooltip" style={position ? { left: position.left, top: position.top } : undefined}
      className="fixed left-0 top-0 z-50 mt-0 hidden w-64 max-w-[calc(100vw-1rem)] rounded-md border border-(--cabms-border) bg-(--cabms-surface-raised) p-3 text-left text-xs font-normal leading-relaxed text-(--cabms-text-primary) shadow-lg group-open:block">
      {children}
    </span>
  </details>;
};
