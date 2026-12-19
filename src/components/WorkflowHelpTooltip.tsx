import React, { useRef } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleQuestion } from '@fortawesome/free-solid-svg-icons';

/** Compact, keyboard- and touch-operable help disclosure for workflow labels. */
export const WorkflowHelpTooltip: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => {
  const details = useRef<HTMLDetailsElement>(null);
  return <details ref={details} className="group relative inline-flex align-middle" onKeyDown={event => {
    if (event.key === 'Escape') {
      details.current?.removeAttribute('open');
      details.current?.querySelector('summary')?.focus();
    }
  }}>
    <summary className="flex h-6 w-6 cursor-pointer list-none items-center justify-center rounded-full text-(--cabms-text-secondary) focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 [&::-webkit-details-marker]:hidden" aria-label={`Help: ${label}`}>
      <FontAwesomeIcon icon={faCircleQuestion} className="h-4 w-4" aria-hidden="true" />
    </summary>
    <span role="tooltip" className="absolute left-0 top-full z-50 mt-2 hidden w-64 max-w-[calc(100vw-2rem)] rounded-md border border-(--cabms-border) bg-(--cabms-surface-raised) p-3 text-left text-xs font-normal leading-relaxed text-(--cabms-text-primary) shadow-lg group-open:block">
      {children}
    </span>
  </details>;
};
