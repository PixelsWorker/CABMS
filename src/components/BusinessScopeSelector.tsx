import React from 'react';
import type { BrandId } from '../types/cabms.ts';

export type BusinessScope = 'all' | BrandId;
export type AuthorizedBusiness = { workspace_id: string; name: string };

function isBrandId(value: string): value is BrandId {
  return value === 'solarcell' || value === 'smart_home' || value === 'cctv';
}

/** Controlled selector. Options must come from the authenticated profile memberships. */
export function BusinessScopeSelector({
  memberships,
  value,
  onChange,
}: {
  memberships: readonly AuthorizedBusiness[];
  value: BusinessScope;
  onChange: (scope: BusinessScope) => void;
}) {
  const seen = new Set<string>();
  const authorized = memberships.filter((item): item is AuthorizedBusiness & { workspace_id: BrandId } => {
    if (!isBrandId(item.workspace_id) || seen.has(item.workspace_id)) return false;
    seen.add(item.workspace_id);
    return true;
  });

  const authorizedValue = value === 'all' || authorized.some(item => item.workspace_id === value) ? value : 'all';
  return <div className="space-y-2 p-2">
    <label htmlFor="business-scope-select" className="sr-only">Switch business scope</label>
    <select id="business-scope-select" aria-label="Switch business scope" className="cabms-input min-h-11 w-full"
      value={authorizedValue} onChange={event => onChange(event.target.value === 'all' ? 'all' : event.target.value as BusinessScope)}>
      <option value="all">All Businesses</option>
      {authorized.map(item => <option key={item.workspace_id} value={item.workspace_id}>{item.name}</option>)}
    </select>
    <p className="text-xs text-(--cabms-text-secondary)">Only authorized memberships are available. Business data remains scoped to its workspace.</p>
  </div>;
}
