import React, { useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { buildApiUrl } from '../services/g01Client.ts';
import type { Persona } from '../types/cabms.ts';

type CustomerSearchDestination = 'customers' | 'jobs';
type CustomerSummary = { id: string; workspace_id: string; name: string; contact_person?: string; email?: string; phone?: string };
export type ManualWorkflowCustomerSelection = { id: string; name: string; workspaceId: string; billingAddress?: string };

function isManualWorkflowRole(role: string | undefined): role is Persona {
  return role === 'super_admin' || role === 'owner_admin' || role === 'office_staff';
}

function parseCustomerRows(value: unknown, workspaceId: string): CustomerSummary[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { customers?: unknown }).customers)) {
    throw new Error('The customer service returned an invalid response.');
  }
  return ((value as { customers: unknown[] }).customers).filter((row): row is CustomerSummary => {
    if (!row || typeof row !== 'object') return false;
    const candidate = row as Partial<CustomerSummary>;
    return typeof candidate.id === 'string' && typeof candidate.name === 'string' &&
      candidate.workspace_id === workspaceId;
  });
}

/** Authenticated customer lookup for the Complete Job Workflow hub; no demo fallback. */
export const ManualWorkflowCustomerSearch: React.FC<{
  onNavigate: (destination: CustomerSearchDestination) => void;
  onCustomerSelected?: (customer: ManualWorkflowCustomerSelection | null) => void;
}> = ({ onNavigate, onCustomerSelected }) => {
  const session = useG01Session();
  const workspaceId = session?.workspaceId ?? null;
  const actorId = session?.profile?.user?.id ?? null;
  const membership = session?.profile?.memberships.find(item => item.workspace_id === workspaceId);
  const role = membership?.role;
  const authorized = !!session && !!workspaceId && !!actorId && isManualWorkflowRole(role);
  const scopeKey = authorized && actorId && workspaceId && role ? `${actorId}:${workspaceId}:${role}` : null;
  const onCustomerSelectedRef = useRef(onCustomerSelected);
  const previousScope = useRef<string | null>(null);
  onCustomerSelectedRef.current = onCustomerSelected;
  useEffect(() => {
    if (previousScope.current !== null && previousScope.current !== scopeKey) onCustomerSelectedRef.current?.(null);
    previousScope.current = scopeKey;
  }, [scopeKey]);

  if (!authorized || !session || !workspaceId || !actorId || !role) {
    return <section className="cabms-card p-5" aria-labelledby="manual-customer-search-title">
      <h3 id="manual-customer-search-title" className="text-lg font-bold text-(--cabms-text-primary)">Find a customer</h3>
      <p role="status" className="mt-2 text-sm text-(--cabms-text-secondary)">Sign in with an authorized office or administrator account and select an approved workspace to search its customer records.</p>
    </section>;
  }

  // Keying the scoped child forces all query, result, and selection state to reset
  // immediately when the actor, workspace, or membership role changes.
  return <ScopedCustomerSearch key={scopeKey} workspaceId={workspaceId} token={session.token} onNavigate={onNavigate} onCustomerSelected={onCustomerSelected} />;
};

const ScopedCustomerSearch: React.FC<{
  workspaceId: string;
  token: () => Promise<string>;
  onNavigate: (destination: CustomerSearchDestination) => void;
  onCustomerSelected?: (customer: ManualWorkflowCustomerSelection | null) => void;
}> = ({ workspaceId, token, onNavigate, onCustomerSelected }) => {
  const [query, setQuery] = useState('');
  const [customers, setCustomers] = useState<CustomerSummary[]>([]);
  const [selected, setSelected] = useState<CustomerSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  useEffect(() => {
    const controller = new AbortController();
    const requestGeneration = ++generation.current;
    const isCurrentGeneration = () => generation.current === requestGeneration;
    const isCurrent = () => isCurrentGeneration() && !controller.signal.aborted;
    let timedOut = false;
    const timeout = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
      if (isCurrentGeneration()) {
        setError('Customer search timed out. Try again.');
        setLoading(false);
      }
    }, 10000);
    setLoading(true);
    setError('');
    setCustomers([]);
    void (async () => {
      try {
        const bearer = await tokenRef.current();
        if (!isCurrent()) return;
        const params = new URLSearchParams();
        if (query.trim()) params.set('q', query.trim());
        const suffix = params.size ? `?${params.toString()}` : '';
        const response = await fetch(
          buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/customers${suffix}`),
          { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' }, signal: controller.signal }
        );
        if (!response.ok) throw new Error(`Customer search failed (HTTP ${response.status}).`);
        const payload: unknown = await response.json();
        const rows = parseCustomerRows(payload, workspaceId);
        if (isCurrent()) setCustomers(rows);
      } catch (cause) {
        if (isCurrent() && !timedOut) setError(cause instanceof Error ? cause.message : 'Unable to load workspace customers.');
      } finally {
        if (isCurrent() && !timedOut) setLoading(false);
        globalThis.clearTimeout(timeout);
      }
    })();
    return () => {
      controller.abort();
      generation.current++;
      globalThis.clearTimeout(timeout);
    };
  }, [workspaceId, query]);

  const select = (customer: CustomerSummary) => {
    setSelected(customer);
    onCustomerSelected?.({ id: customer.id, name: customer.name, workspaceId: customer.workspace_id });
  };
  const changeQuery = (value: string) => {
    setQuery(value);
    if (selected) {
      setSelected(null);
      onCustomerSelected?.(null);
    }
  };
  return <section className="cabms-card space-y-4 p-5" aria-labelledby="manual-customer-search-title">
    <div>
      <h3 id="manual-customer-search-title" className="text-lg font-bold text-(--cabms-text-primary)">Find a customer</h3>
      <p className="mt-1 text-sm text-(--cabms-text-secondary)">Search records in this authorized business workspace. A selected customer can prefill authorized work-order creation only within this active Complete Job Workflow and the same actor and workspace; the selection is not persisted.</p>
    </div>
    <label className="block text-sm font-medium" htmlFor="manual-workflow-customer-query">Search customer records</label>
    <input id="manual-workflow-customer-query" className="cabms-input min-h-11 w-full" type="search" value={query} onChange={event => changeQuery(event.target.value)} placeholder="Name, contact, email or phone" autoComplete="off" />
    {loading && <p role="status" aria-live="polite" className="text-sm text-(--cabms-text-secondary)">Loading workspace customers…</p>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    {!loading && !error && customers.length === 0 && <p role="status" className="text-sm text-(--cabms-text-secondary)">{query.trim() ? 'No matching customers in this workspace.' : 'No customer records are available in this workspace.'}</p>}
    {customers.length > 0 && <ul aria-label="Workspace customer search results" className="divide-y divide-(--cabms-border)">
      {customers.map(customer => <li key={customer.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div><p className="font-semibold text-(--cabms-text-primary)">{customer.name}</p><p className="text-sm text-(--cabms-text-secondary)">{[customer.contact_person, customer.email, customer.phone].filter(Boolean).join(' · ')}</p></div>
        <button type="button" className="cabms-button-secondary min-h-10 px-3" aria-pressed={selected?.id === customer.id} onClick={() => select(customer)}>{selected?.id === customer.id ? 'Selected' : 'Select customer'}</button>
      </li>)}
    </ul>}
    {selected && <p role="status" className="rounded-md border border-(--cabms-border) p-3 text-sm">Selected on this screen: <strong>{selected.name}</strong>. It can prefill an authorized work order only for this actor and workspace, and is not persisted.</p>}
    <div className="flex flex-wrap gap-3 border-t border-(--cabms-border) pt-4">
      <button type="button" className="cabms-button-primary min-h-11 px-4" onClick={() => onNavigate('customers')}>Open customer records</button>
      <button type="button" className="cabms-button-secondary min-h-11 px-4" onClick={() => onNavigate('jobs')}>Open work orders</button>
    </div>
  </section>;
};
