import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '../context/G01Session.tsx';
import { buildApiUrl } from '../services/g01Client.ts';

const kinds = ['REVIEW', 'REMINDER', 'CERTIFICATE'] as const;
type Kind = typeof kinds[number];
const label: Record<Kind, string> = { REVIEW: 'Review requests', REMINDER: 'Appointment reminders', CERTIFICATE: 'Certificates' };
type Policy = { kind: Kind; enabled: number; template_revision_id: string; version: number; timezone: string };
type Operation = { operation_id: string; job_id: string; kind: Kind; due_at_ms: number; display_state: string;
  template_revision_id: string; attempts: Array<{ attempt: number; disposition: string | null }> };
type Snapshot = { configured: boolean; can_configure?: boolean; policies?: Policy[]; operations?: Operation[];
  templates?: Array<{ id: string; name: string; version: string }>;
  artifacts?: Array<{ artifact_id: string; job_id: string; title: string; document_title: string }> };

type Props = {
  session: Session; workspace: string; history: Array<{ id: string; subject: string; status: string }>;
  historyError: string | null; historyLoading: boolean; onRefreshHistory?: () => void;
};

export function PersistentCommunications(props: Props) {
  return <CommunicationsPanel key={JSON.stringify([props.workspace, props.session.profile?.user.id])} {...props} />;
}

function CommunicationsPanel({ session, workspace, history, historyError, historyLoading, onRefreshHistory }: Props) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Kind | 'DELIVERY'>('REVIEW');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [drafts, setDrafts] = useState<Partial<Record<Kind, { template: string; enabled: boolean; version: number }>>>({});
  const [artifact, setArtifact] = useState('');
  const api = useCallback(async (path: string, options?: { body: object } | { signal: AbortSignal }) => {
    const token = await session.token();
    const init: RequestInit = { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
    if (options && 'body' in options) {
      init.method = 'POST';
      init.body = JSON.stringify(options.body);
    } else if (options) init.signal = options.signal;
    const response = await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspace)}/communications/${path}`), init);
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.detail || `Communications request failed (${response.status}).`);
    }
    return response.json();
  }, [session, workspace]);

  const activeRead = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    activeRead.current?.abort();
    const read = new AbortController();
    activeRead.current = read;
    setLoading(true);
    try {
      const result: Snapshot = await api('operations', { signal: read.signal });
      if (!read.signal.aborted) {
        setData(result);
        setError('');
      }
    } catch (err) {
      if (!read.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load communications.');
    } finally {
      if (!read.signal.aborted) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    void refresh();
    return () => activeRead.current?.abort();
  }, [refresh]);

  const policy = data?.policies?.find(item => item.kind === tab);
  const draft = tab === 'DELIVERY' ? undefined : drafts[tab];
  const template = draft?.template ?? policy?.template_revision_id ?? '';
  const enabled = draft?.enabled ?? (policy?.enabled === 1);
  const version = policy?.version ?? 0;
  const draftIsStale = draft !== undefined && draft.version !== version;

  function edit(kind: Kind, value: { template?: string; enabled?: boolean }) {
    setDrafts(current => ({ ...current, [kind]: {
      template, enabled, version: draft?.version ?? version, ...value,
    } }));
  }

  async function save(path: 'policy' | 'certificates', body: object, savedPolicy?: Policy) {
    if (busy) return;
    activeRead.current?.abort();
    setBusy(true); setError(''); setNotice('');
    try {
      await api(path, { body });
      if (!mounted.current) return;
      if (savedPolicy) {
        setDrafts(current => ({ ...current, [savedPolicy.kind]: undefined }));
        setData(current => current && { ...current, policies: [
          ...(current.policies ?? []).filter(item => item.kind !== savedPolicy.kind), savedPolicy,
        ] });
      }
      setNotice(path === 'policy' ? 'Policy saved.' : 'Certificate operation recorded.');
      await refresh();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'Communications update failed.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }


  const artifactKey = (item: { job_id: string; artifact_id: string }) => JSON.stringify([item.job_id, item.artifact_id]);
  const artifactChoice = data?.artifacts?.find(item => artifactKey(item) === artifact);
  return <div className="space-y-4">
    <header className="cabms-card p-5">
      <h1 className="text-xl font-bold">Communications &amp; Reviews</h1>
      <p className="text-sm text-(--cabms-text-secondary)">Synthetic development. Dispatch requires verified consent.</p>
      <nav aria-label="Communications" className="mt-3 flex flex-wrap gap-2">
        {[...kinds, 'DELIVERY' as const].map(kind => <button key={kind} type="button" aria-pressed={tab === kind}
          className="cabms-card-subtle px-3 py-2 rounded text-sm" onClick={() => setTab(kind)}>
          {kind === 'DELIVERY' ? 'Email delivery history' : label[kind]}
        </button>)}
      </nav>
    </header>
    {error && <div role="alert" className="cabms-card flex flex-wrap items-center justify-between gap-3 p-3">
      <span>{error}</span>
      {!loading && <button type="button" className="cabms-card-subtle rounded px-3 py-2" onClick={() => void refresh()}>Try again</button>}
    </div>}
    {notice && <p role="status" className="cabms-card p-3">{notice}</p>}
    {tab === 'DELIVERY' ? <section className="cabms-card min-w-0 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Email delivery history</h2>
        {onRefreshHistory && <button type="button" className="cabms-card-subtle rounded px-3 py-2 text-sm"
          disabled={historyLoading} onClick={onRefreshHistory}>{historyLoading ? 'Refreshing…' : 'Refresh history'}</button>}
      </div>
      {historyError ? <div role="alert" className="cabms-card-subtle flex flex-wrap items-center justify-between gap-3 p-3">
        <span>{historyError}</span>
        {onRefreshHistory && <button type="button" className="underline" disabled={historyLoading} onClick={onRefreshHistory}>Try again</button>}
      </div> : historyLoading ? <p role="status" aria-live="polite">Loading email delivery history…</p>
        : history.length ? <div className="max-w-full overflow-x-auto" role="region" aria-label="Email delivery history" tabIndex={0}>
          <ul className="min-w-105 divide-y cabms-border">{history.map(item => <li key={item.id} className="grid grid-cols-1 gap-1 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <span className="wrap-break-word">{item.subject}</span><span className="text-sm text-(--cabms-text-secondary)">{item.status}</span>
          </li>)}</ul>
        </div> : <p className="cabms-card-subtle p-4 text-center" role="status">No email deliveries recorded for this workspace.</p>}
    </section> : loading && !data ? <p role="status" aria-live="polite" className="cabms-card p-4">Loading communications…</p>
      : !data ? <p className="cabms-card p-4">Communications could not be loaded. Try again to reload workspace operations.</p> : !data.configured ? (
      <p className="cabms-card p-4">Persistent communications storage is unavailable for this workspace.</p>
    ) : <section className="cabms-card p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{label[tab]}</h2>
        <span className="cabms-card-subtle rounded px-2 py-0.5 text-xs">{enabled ? 'Enabled' : 'Paused'}</span>
      </div>
      <details className="text-sm text-(--cabms-text-secondary)">
        <summary className="cursor-pointer font-medium">Policy details</summary>
        <p className="mt-1">{tab === 'REVIEW' ? 'Target due time: one hour after eligible completion.' : tab === 'REMINDER'
          ? 'Target due time: 24 hours before a visit. Late bookings stay on hold.' : 'A staff member must explicitly request an approved signed artifact.'}</p>
        <p className="mt-1 text-xs" role="note">These target times and operations are staged for review. Background dispatch is not active; saving a policy does not send email.</p>
      </details>
      {loading && data && <p role="status" aria-live="polite" className="text-xs">Refreshing operations…</p>}
      {data.can_configure ? <form className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]" onSubmit={event => {
        event.preventDefault();
        if (draftIsStale) return;
        void save('policy', { kind: tab, enabled, template_revision_id: template, expected_version: version },
          { kind: tab, enabled: Number(enabled), template_revision_id: template, version: version + (policy && policy.enabled === Number(enabled) && policy.template_revision_id === template ? 0 : 1),
            timezone: policy?.timezone ?? 'Australia/Brisbane' });
      }}>
        <label className="min-w-0 text-sm">Published template <select className="cabms-input mt-1 block w-full min-w-0 max-w-full" value={template} disabled={busy} onChange={e => edit(tab, { template: e.target.value })}>
          <option value="">Choose a revision</option>
          {data.templates?.map(item => <option key={item.id} value={item.id}>{item.name} · {item.version}</option>)}
        </select></label>
        <label className="text-sm"><input type="checkbox" checked={enabled} disabled={busy} onChange={e => edit(tab, { enabled: e.target.checked })} /> {tab === 'CERTIFICATE' ? 'Allow manual requests' : 'Stage communications only'}</label>
        <button className="cabms-card-subtle w-full rounded px-3 py-2 sm:w-auto" disabled={!template || busy || draftIsStale}>{busy ? 'Saving…' : 'Save policy'}</button>
        {draftIsStale && <p role="status" className="sm:col-span-3">The policy changed while you were editing. <button type="button" className="underline"
          onClick={() => setDrafts(current => ({ ...current, [tab]: undefined }))}>Discard draft</button> to load the current policy.</p>}
      </form> : <p className="cabms-card-subtle p-3 text-sm" role="note">Policy controls are read-only for this account. Ask a workspace administrator to change the template or staging setting.</p>}
      {tab === 'CERTIFICATE' && <div className="flex flex-wrap gap-2">
        <label className="text-sm">Approved signed artifact <select className="cabms-input ml-1" value={artifact} onChange={e => setArtifact(e.target.value)}>
          <option value="">Choose signed artifact</option>
          {data.artifacts?.map(item => <option key={artifactKey(item)} value={artifactKey(item)}>{item.title} · {item.document_title}</option>)}
        </select></label>
        <button type="button" className="cabms-card-subtle px-2 py-1 rounded" disabled={!artifactChoice || busy} onClick={() => {
          if (artifactChoice) void save('certificates', { job_id: artifactChoice.job_id, artifact_id: artifactChoice.artifact_id });
        }}>Request certificate delivery</button>
      </div>}
      <button type="button" className="text-sm underline" disabled={busy} onClick={() => {
        setError(''); void refresh();
      }}>{loading ? 'Refreshing…' : 'Refresh operation history'}</button>
      <div className="max-w-full overflow-x-auto" role="region" aria-label={`${label[tab]} operation history`} tabIndex={0}>
        <table className="w-full min-w-180 text-left text-sm"><caption className="sr-only">{label[tab]} staged operation history</caption><thead><tr>
          <th scope="col">Job</th><th scope="col">Due (Brisbane)</th><th scope="col">Status</th><th scope="col">Template revision</th><th scope="col">Attempts</th></tr></thead>
          <tbody>{data.operations?.filter(op => op.kind === tab).map(op => <tr key={op.operation_id} className="border-t cabms-border">
            <td className="break-all">{op.job_id}</td><td>{new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', dateStyle: 'medium', timeStyle: 'short' }).format(op.due_at_ms)}</td>
            <td><span className="inline-block rounded border cabms-border px-2 py-1">{op.display_state.replaceAll('_', ' ')}</span></td><td className="break-all">{op.template_revision_id}</td>
            <td>{op.attempts.map(a => `#${a.attempt} ${a.disposition?.replaceAll('_', ' ') ?? 'Pending'}`).join(', ') || 'None'}</td>
          </tr>)}</tbody>
        </table>
        {!data.operations?.some(op => op.kind === tab) && <p className="cabms-card-subtle mt-3 p-4 text-center" role="status">No {label[tab].toLowerCase()} have been staged for this workspace yet.</p>}
      </div>
    </section>}
  </div>;
}
