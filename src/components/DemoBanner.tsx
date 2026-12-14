/**
 * Persistent environment header indicator.
 * Labels identify the current data and authentication context without implying a live provider.
 */

import React from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faDatabase, faShield } from '@fortawesome/free-solid-svg-icons';

export const DemoBanner: React.FC<{
  operational?: boolean;
  authenticated?: boolean;
  syntheticPreview?: boolean;
}> = ({ operational = false, authenticated = false, syntheticPreview = false }) => {
  const badge = syntheticPreview
    ? 'Authenticated · Synthetic preview'
    : operational
      ? 'Authenticated workspace'
      : authenticated
        ? 'Authenticated session · Preview content'
        : 'Sample Data · Preview Mode';
  const subtitle = syntheticPreview
    ? 'CABMS Operations Console · Preview only'
    : operational
      ? 'CABMS Operations Console'
      : authenticated
        ? 'CABMS Operations Console · Preview content'
        : 'CABMS Operations Console · Local Preview Adapter';
  const dataLabel = syntheticPreview
    ? 'Private preview records'
    : operational
      ? 'Workspace records'
      : authenticated
        ? 'Preview content'
        : 'Sample Data';

  return (
    <div className="bg-amber-500 text-slate-950 px-4 py-2 text-xs md:text-sm font-semibold flex flex-wrap items-center justify-between border-b border-amber-600 shadow-sm z-50">
      <div className="flex items-center space-x-2">
        <span className="bg-slate-950 text-amber-400 font-extrabold px-2 py-0.5 rounded text-xs tracking-wider uppercase">
          {badge}
        </span>
        <span className="hidden sm:inline font-medium text-slate-900">
          {subtitle}
        </span>
      </div>
      <div className="flex items-center space-x-3 text-xs text-slate-900 font-medium mt-1 sm:mt-0">
        <span className="inline-flex items-center gap-1">
          <FontAwesomeIcon icon={faDatabase} className="w-3.5 h-3.5" /> {dataLabel}
        </span>
        <span className="inline-flex items-center gap-1">
          <FontAwesomeIcon icon={faShield} className="w-3.5 h-3.5" /> {operational || authenticated ? 'Staff session' : 'Local Session'}
        </span>
      </div>
    </div>
  );
};
