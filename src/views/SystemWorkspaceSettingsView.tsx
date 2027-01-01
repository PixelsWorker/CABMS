/**
 * System & Workspace Settings View (Destination: super_admin_setup)
 * Option B — Two-Tabbed Unified Hub:
 * - Tab 1 (Workspace Settings): Accessible to Admin (owner_admin) and Super Admin (super_admin).
 * - Tab 2 (System & Integrations): Accessible strictly to Super Admin (super_admin).
 */

import React, { useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { LegalDetailsForm } from './LegalDetailsForm.tsx';
import { useCabms } from '../context/CabmsContext.tsx';
import { WorkspaceSettingsView } from './WorkspaceSettingsView.tsx';
import { SuperAdminSetupView } from './SuperAdminSetupView.tsx';
import { AccessDeniedView } from '../components/AccessDeniedView.tsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faBuilding, faGear, faLock } from '@fortawesome/free-solid-svg-icons';
import { buildApiUrl } from '../services/g01Client.ts';
import { useSettingsResource } from '../services/useSettingsResource.ts';
import { WorkflowHelpTooltip } from '../components/WorkflowHelpTooltip.tsx';
import { ManualBaselineAdministration } from '../components/ManualBaselineAdministration.tsx';

export const SystemWorkspaceSettingsView: React.FC<{ isActive?: boolean }> = ({ isActive = true }) => {
  const session = useG01Session();
  const { persona, activeBrandId } = useCabms();
  const activeRole = session?.profile?.memberships.find(item => item.workspace_id === session.workspaceId)?.role ?? '';
  const [activeSubTab, setActiveSubTab] = useState<'workspace' | 'system'>('workspace');
  const workspaceTabRef = useRef<HTMLButtonElement>(null);

  const isSuperAdmin = persona === 'super_admin';
  const authenticated = Boolean(session?.profile);
  const openWorkspaceSettings = () => {
    setActiveSubTab('workspace');
    workspaceTabRef.current?.focus();
  };

  return (
    <div className="space-y-6" data-testid="system-workspace-settings-hub">
      {/* Settings Hub Header with Sub-Tabs */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-(--cabms-border-base)">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-black tracking-tight text-(--cabms-text-primary)">
            {isSuperAdmin ? 'System & Workspace Settings' : 'Workspace Settings'}
          </h1>
          <WorkflowHelpTooltip label={isSuperAdmin ? 'System and workspace settings' : 'Workspace settings'}>
            {isSuperAdmin
              ? 'Workspace settings, legal issuer details, and the currently supported integration controls.'
              : 'Operational contact information, facility addresses, and document appearance preferences.'}
          </WorkflowHelpTooltip>
        </div>

        {/* Two-Tab Navigation Bar */}
        <div className="flex w-full flex-col bg-(--cabms-surface-subtle) rounded-lg p-1 border border-(--cabms-border-base) self-start sm:w-auto sm:flex-row sm:self-auto">
          <button
            ref={workspaceTabRef}
            type="button"
            onClick={() => setActiveSubTab('workspace')}
            className={`w-full justify-center px-4 py-2 text-xs font-semibold rounded-md transition-all flex items-center gap-2 sm:w-auto ${
              activeSubTab === 'workspace'
                ? 'bg-(--cabms-surface) text-amber-400 shadow-sm border border-(--cabms-border-focus)'
                : 'text-(--cabms-text-secondary) hover:text-(--cabms-text-primary)'
            }`}
            aria-pressed={activeSubTab === 'workspace'}
            aria-controls="workspace-settings-panel"
          >
            <FontAwesomeIcon icon={faBuilding} />
            <span>Workspace Settings</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveSubTab('system')}
            className={`w-full justify-center px-4 py-2 text-xs font-semibold rounded-md transition-all flex items-center gap-2 sm:w-auto ${
              activeSubTab === 'system'
                ? 'bg-(--cabms-surface) text-amber-400 shadow-sm border border-(--cabms-border-focus)'
                : 'text-(--cabms-text-secondary) hover:text-(--cabms-text-primary)'
            }`}
            aria-pressed={activeSubTab === 'system'}
            aria-controls="system-integrations-panel"
          >
            <FontAwesomeIcon icon={faGear} />
            <span>System & Integrations</span>
            {!isSuperAdmin && (
              <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 flex items-center gap-1 border border-slate-700">
                <FontAwesomeIcon icon={faLock} className="w-2.5 h-2.5" />
                Super Admin
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Tab Viewport */}
      <div>
        <div id="workspace-settings-panel" hidden={activeSubTab !== 'workspace'}>
          <WorkspaceSettingsView isActive={isActive} />
          {session?.profile && session.workspaceId && ['owner_admin', 'super_admin', 'office_staff'].includes(
            session.profile.memberships.find(item => item.workspace_id === session.workspaceId)?.role ?? '',
          ) && <>
            <ManualBaselineAdministration key={`${session.workspaceId}:${activeBrandId}:${activeRole}`} session={session} brandId={activeBrandId} role={activeRole} isActive={isActive && activeSubTab === 'workspace'} />
          </>}
          {session?.profile && session.workspaceId && ['owner_admin', 'super_admin'].includes(activeRole) && <>
            <PhotoUploadLimitSettings session={session} isActive={isActive} />
            <WorkspaceUserManagement key={`${session.profile.user.id}:${session.workspaceId}`} session={session} />
          </>}
        </div>
        {session && isSuperAdmin ? (
          <div id="system-integrations-panel" hidden={activeSubTab !== 'system'}>
            <SystemIntegrationsHub authenticated={authenticated} onOpenWorkspaceSettings={openWorkspaceSettings} />
            <section className="mt-6 space-y-3" aria-labelledby="system-legal-heading">
              <div>
                <h2 id="system-legal-heading" className="text-lg font-bold text-(--cabms-text-primary)">Business identity and legal issuer</h2>
                <p className="text-sm text-(--cabms-text-secondary)">These existing controls save issuer configuration; they do not verify registrations or establish production readiness.</p>
              </div>
              {authenticated ? <LegalDetailsForm /> : <SuperAdminSetupView />}
            </section>
          </div>
        ) : activeSubTab === 'system' ? (
          isSuperAdmin ? (
            <div id="system-integrations-panel">
              <SystemIntegrationsHub authenticated={false} onOpenWorkspaceSettings={openWorkspaceSettings} />
              <section className="mt-6 space-y-3" aria-labelledby="system-legal-heading-demo">
                <div>
                  <h2 id="system-legal-heading-demo" className="text-lg font-bold text-(--cabms-text-primary)">Business identity and legal issuer</h2>
                  <p className="text-sm text-(--cabms-text-secondary)">Local demo controls only. Example values are not persisted or verified.</p>
                </div>
                <SuperAdminSetupView />
              </section>
            </div>
          ) : (
            <AccessDeniedView
              resourceName="Super Admin Business Profiles & Technical Integration Credentials"
              requiredRoleDescription="Super Admin Only"
              customExplanation="Admin, Office Staff and Technicians are strictly prohibited from modifying technical integration credentials, shared MYOB bindings, or company file mappings."
            />
          )
        ) : null}
      </div>
    </div>
  );
};

type PhotoLimitSession = NonNullable<ReturnType<typeof useG01Session>>;

function PhotoUploadLimitSettings({ session, isActive }: { session: PhotoLimitSession; isActive: boolean }) {
  const workspaceId = session.workspaceId;
  const [limitBytes, setLimitBytes] = useState<number | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [valueMiB, setValueMiB] = useState('1');
  const [validatedAt, setValidatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!isActive || !workspaceId) return;
    let cancelled = false;
    setLoading(true);
    setMessage('');
    void (async () => {
      try {
        const token = await session.token();
        const response = await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/provider-settings`), {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          cache: 'no-store',
        });
        const body = await response.json().catch(() => ({})) as { photo_max_bytes?: number | null; photo_limit_validated_at?: string | null; detail?: string; message?: string };
        if (!response.ok) throw new Error(body.detail || body.message || `Could not load photo settings (HTTP ${response.status}).`);
        if (cancelled) return;
        const currentBytes = typeof body.photo_max_bytes === 'number' ? body.photo_max_bytes : null;
        setLimitBytes(currentBytes);
        setValueMiB(currentBytes === null ? '1' : String(currentBytes / (1024 * 1024)));
        setValidatedAt(body.photo_limit_validated_at ?? null);
        setEtag(response.headers.get('ETag'));
      } catch (error) {
        if (!cancelled) setMessage(error instanceof Error ? error.message : 'Could not load photo settings.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [isActive, session, workspaceId]);

  const save = async () => {
    const mib = Number(valueMiB);
    const bytes = Math.round(mib * 1024 * 1024);
    if (!Number.isFinite(mib) || mib < 0.25 || mib > 10 || !Number.isInteger(bytes)) {
      setMessage('Enter a per-photo limit from 0.25 to 10 MiB.');
      return;
    }
    if (!etag || !workspaceId) { setMessage('Reload the current workspace settings before saving.'); return; }
    setSaving(true);
    setMessage('');
    try {
      const token = await session.token();
      const response = await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/provider-settings`), {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json', 'If-Match': etag },
        body: JSON.stringify({ photo_max_bytes: bytes }),
      });
      const body = await response.json().catch(() => ({})) as { photo_max_bytes?: number | null; photo_limit_validated_at?: string | null; detail?: string; message?: string };
      if (!response.ok) throw new Error(body.detail || body.message || `Could not save photo settings (HTTP ${response.status}).`);
      setLimitBytes(body.photo_max_bytes ?? bytes);
      setValueMiB(String((body.photo_max_bytes ?? bytes) / (1024 * 1024)));
      setValidatedAt(body.photo_limit_validated_at ?? null);
      setEtag(response.headers.get('ETag'));
      setMessage('Workspace photo limit saved and audited.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save photo settings. Reload and try again.');
    } finally { setSaving(false); }
  };

  return <section className="mt-6 rounded-xl border border-(--cabms-border-base) bg-(--cabms-surface) p-4 sm:p-6 space-y-3" aria-labelledby="photo-upload-limit-heading">
    <div>
      <h2 id="photo-upload-limit-heading" className="text-lg font-bold text-(--cabms-text-primary)">Compliance photo upload limit</h2>
      <p className="text-sm text-(--cabms-text-secondary)">Set the maximum size for each evidence photo in this workspace. This does not change or remove stored evidence.</p>
    </div>
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <label className="flex flex-col gap-1 text-sm font-medium" htmlFor="workspace-photo-limit-mib">
        Maximum size per photo (MiB)
        <input id="workspace-photo-limit-mib" type="number" min="0.25" max="10" step="0.25" inputMode="decimal" value={valueMiB}
          disabled={loading || saving} onChange={event => setValueMiB(event.target.value)}
          className="min-h-11 w-full rounded-md border border-(--cabms-border-base) bg-(--cabms-surface-subtle) px-3 text-base sm:w-52" />
      </label>
      <button type="button" onClick={() => void save()} disabled={loading || saving || !etag}
        className="min-h-11 rounded-md border border-(--cabms-border-focus) px-4 text-base font-semibold disabled:opacity-50">
        {saving ? 'Saving…' : 'Save photo limit'}
      </button>
      <span className="text-sm text-(--cabms-text-secondary)">{loading ? 'Loading current limit…' : limitBytes === null ? 'No saved workspace limit' : `Current: ${(limitBytes / (1024 * 1024)).toFixed(2).replace(/\.00$/, '')} MiB`}</span>
    </div>
    {validatedAt && <p className="text-xs text-(--cabms-text-secondary)">Last validated: {new Date(validatedAt).toLocaleString()}</p>}
    {message && <p role="status" className="text-sm text-(--cabms-text-secondary)">{message}</p>}
  </section>;
}

function WorkspaceUserManagement({ session }: { session: NonNullable<ReturnType<typeof useG01Session>> }) {
  const workspaceId = session.workspaceId;
  const actorId = session.profile?.user.id ?? '';
  const sessionRef = useRef(session);
  const mountedRef = useRef(false);
  sessionRef.current = session;
  const isCurrentScope = () => mountedRef.current
    && sessionRef.current.workspaceId === workspaceId
    && sessionRef.current.profile?.user.id === actorId;
  const actorRole = session.profile?.memberships.find(item => item.workspace_id === workspaceId)?.role;
  const [members, setMembers] = useState<Array<Record<string, unknown>>>([]);
  const [requests, setRequests] = useState<Array<Record<string, unknown>>>([]);
  const [auditEvents, setAuditEvents] = useState<Array<Record<string, unknown>>>([]);
  const [roleEdits, setRoleEdits] = useState<Record<string, string>>({});
  const [approvalRole, setApprovalRole] = useState('office_staff');
  const [linkExisting, setLinkExisting] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [profileNames, setProfileNames] = useState<Record<string, string>>({});
  const [editingTechnicianProfiles, setEditingTechnicianProfiles] = useState<Record<string, boolean>>({});
  const [memberSearch, setMemberSearch] = useState('');
  const [memberRoleFilter, setMemberRoleFilter] = useState('all');
  const [memberStatusFilter, setMemberStatusFilter] = useState('all');
  const settings = useSettingsResource('settings');

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const roleLabel = (role: unknown) => ({
    super_admin: 'Super Admin', owner_admin: 'Owner Admin', office_staff: 'Office Staff', technician: 'Technician',
  } as Record<string, string>)[String(role)] ?? 'Unknown role';
  const filteredMembers = members.filter(member => {
    const query = memberSearch.trim().toLocaleLowerCase();
    const matchesSearch = !query || [member.display_name, member.email, member.user_id]
      .some(value => String(value ?? '').toLocaleLowerCase().includes(query));
    const matchesRole = memberRoleFilter === 'all' || member.role === memberRoleFilter;
    const matchesStatus = memberStatusFilter === 'all'
      || (memberStatusFilter === 'membership-active' && member.membership_status === 'ACTIVE')
      || (memberStatusFilter === 'membership-suspended' && member.membership_status === 'SUSPENDED')
      || (memberStatusFilter === 'account-active' && Number(member.disabled) === 0)
      || (memberStatusFilter === 'account-suspended' && Number(member.disabled) === 1);
    return matchesSearch && matchesRole && matchesStatus;
  });

  const call = async (path: string, method = 'GET', body?: Record<string, unknown>) => {
    if (!isCurrentScope()) throw new Error('Workspace changed; reload user management before retrying.');
    const token = await session.token();
    if (!isCurrentScope()) throw new Error('Workspace changed; reload user management before retrying.');
    const response = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'The user-management action was denied.');
    return data as Record<string, unknown>;
  };
  const reload = async () => {
    if (!workspaceId || !isCurrentScope()) return;
    setBusy(true);
    setMessage('');
    try {
      const [memberData, pendingData, auditData] = await Promise.all([
        call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/user-management`),
        call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/user-management/pending`),
        call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/user-management/audit`),
      ]);
      if (!isCurrentScope()) return;
      const nextMembers = Array.isArray(memberData.members) ? memberData.members as Array<Record<string, unknown>> : [];
      setMembers(nextMembers);
      setRoleEdits(Object.fromEntries(nextMembers.map(member => [String(member.user_id), String(member.role)])));
      setRequests(Array.isArray(pendingData.requests) ? pendingData.requests as Array<Record<string, unknown>> : []);
      setAuditEvents(Array.isArray(auditData.events) ? auditData.events as Array<Record<string, unknown>> : []);
    } catch (error) {
      if (isCurrentScope()) setMessage(error instanceof Error ? error.message : 'Could not load workspace users.');
    } finally { if (isCurrentScope()) setBusy(false); }
  };
  useEffect(() => { void reload(); }, [workspaceId]);

  const review = async (requestId: string, decision: 'approve' | 'reject') => {
    setBusy(true);
    try {
      await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/user-management/requests/${encodeURIComponent(requestId)}`,
        'POST', decision === 'approve'
          ? { decision, role: approvalRole, link_existing_user: linkExisting }
          : { decision });
      setMessage(decision === 'approve' ? 'Access approved and workspace membership recorded.' : 'Access request rejected.');
      await reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The review was not saved.'); }
    finally { setBusy(false); }
  };
  const setMemberState = async (member: Record<string, unknown>, nextStatus: string) => {
    setBusy(true);
    try {
      await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/user-management/members/${encodeURIComponent(String(member.user_id))}`,
        'POST', { operation: nextStatus === 'SUSPENDED' ? 'SUSPEND' : 'REACTIVATE', expected_role: member.role,
          next_role: member.role, expected_status: member.membership_status, next_status: nextStatus });
      setMessage('Workspace membership status updated and audited.');
      await reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The membership change was not saved.'); }
    finally { setBusy(false); }
  };
  const setMemberRole = async (member: Record<string, unknown>) => {
    const nextRole = roleEdits[String(member.user_id)];
    if (!nextRole || nextRole === member.role) return;
    setBusy(true);
    try {
      await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/user-management/members/${encodeURIComponent(String(member.user_id))}`,
        'POST', { operation: 'ROLE_CHANGE', expected_role: member.role, next_role: nextRole,
          expected_status: member.membership_status, next_status: member.membership_status });
      setMessage('Workspace role updated and audited.');
      await reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The role change was not saved.'); }
    finally { setBusy(false); }
  };
  const setAccountState = async (member: Record<string, unknown>, activate: boolean) => {
    setBusy(true);
    try {
      await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/user-management/members/${encodeURIComponent(String(member.user_id))}`,
        'POST', { operation: activate ? 'ACCOUNT_ACTIVATE' : 'ACCOUNT_SUSPEND', expected_disabled: activate ? 1 : 0 });
      setMessage(activate ? 'Account reactivated globally and audited.' : 'Account suspended across all workspaces and audited.');
      await reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The account change was not saved.'); }
    finally { setBusy(false); }
  };

  const saveTechnicianProfile = async (member: Record<string, unknown>, revoke = false) => {
    const userId = String(member.user_id);
    const active = Number(member.technician_profile_active) === 1;
    const version = Number(member.technician_profile_version || 0);
    const operation = revoke ? 'REVOKE' : active || version > 0 ? 'UPDATE' : 'CREATE';
    const displayName = (profileNames[userId] ?? String(member.technician_display_name || member.display_name || '')).trim();
    setBusy(true);
    try {
      await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/user-management/technician-profiles/${encodeURIComponent(userId)}`,
        'POST', { operation, expected_version: version, ...(revoke ? {} : { display_name: displayName }) });
      setMessage(revoke ? 'Workspace technician profile revoked; the account role and signing permissions were not changed.'
        : 'Workspace technician profile saved; the account role and signing permissions were not changed.');
      if (!revoke) setEditingTechnicianProfiles(previous => ({ ...previous, [userId]: false }));
      await reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The technician profile was not saved.'); }
    finally { setBusy(false); }
  };

  if (!workspaceId) return null;
  return <section className="mt-6 space-y-4" aria-labelledby="workspace-user-management-heading" data-testid="workspace-user-management">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2"><div><h2 id="workspace-user-management-heading" className="text-lg font-bold">Workspace users</h2>
        <p className="text-sm text-(--cabms-text-secondary)">Requests and membership changes are reviewed for this workspace and recorded in the audit log.</p></div>
        <WorkflowHelpTooltip label="Workspace user management">Membership roles and status are workspace-scoped. Account status applies globally. Available actions depend on your role and preserve the protected Super Admin account.</WorkflowHelpTooltip></div>
      <button type="button" onClick={() => void reload()} disabled={busy} className="rounded border px-3 py-2">Refresh</button>
    </div>
    {message && <p role="status" className="text-sm">{message}</p>}
    <div className="rounded border p-3 space-y-2" data-testid="default-technician-settings">
      <h3 className="font-semibold">Default assigned technician</h3>
      <p className="text-xs text-(--cabms-text-secondary)">Only enabled members with an active technician role or an explicit workspace technician profile are eligible. This preference does not grant signing authority.</p>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Default assigned technician" value={String(settings.value?.default_technician_user_id ?? '')}
          disabled={settings.loading || settings.saving || !settings.value}
          onChange={event => settings.setField('default_technician_user_id', event.target.value || null)}
          className="rounded border bg-transparent p-2">
          <option value="">No default</option>
          {members.filter(member => Number(member.technician_eligible) === 1).map(member => <option key={String(member.user_id)} value={String(member.user_id)}>
            {String(member.technician_display_name || member.display_name || member.email)}
          </option>)}
        </select>
        <button type="button" disabled={!settings.dirty || settings.saving || settings.loading} onClick={() => void settings.save()} className="rounded border px-3 py-2">Save default</button>
        <button type="button" disabled={settings.loading || settings.saving} onClick={() => void settings.reload()} className="rounded border px-3 py-2">Reload setting</button>
      </div>
      {settings.message && <p role={settings.error ? 'alert' : 'status'} className="text-xs">{settings.message}</p>}
    </div>
    <div className="space-y-2">
      <div className="flex items-center gap-2"><h3 className="font-semibold">Pending access requests</h3>
        <WorkflowHelpTooltip label="Pending access requests">Review the requested role and explicitly choose whether to link an existing same-email account before approving. Decisions are recorded in workspace audit history.</WorkflowHelpTooltip></div>
      {!requests.length && <p className="text-sm text-(--cabms-text-secondary)">No pending requests.</p>}
      {requests.map(request => <article key={String(request.request_id)} className="rounded border p-3 flex flex-wrap items-center gap-3">
        <div className="min-w-48 flex-1"><strong>{String(request.email)}</strong><div className="text-xs">Requested role: {String(request.requested_role)}</div></div>
        <label className="text-sm">Approve as <select value={approvalRole} onChange={event => setApprovalRole(event.target.value)} className="ml-1 rounded border bg-transparent p-1">
          <option value="office_staff">Office Staff</option><option value="technician">Technician</option>
          {actorRole === 'super_admin' && <option value="owner_admin">Owner Admin</option>}
        </select></label>
        <label className="text-xs"><input type="checkbox" checked={linkExisting} onChange={event => setLinkExisting(event.target.checked)} /> I reviewed and explicitly link an existing same-email account</label>
        <button type="button" disabled={busy} onClick={() => void review(String(request.request_id), 'approve')} className="rounded bg-emerald-700 px-3 py-2">Approve</button>
        <button type="button" disabled={busy} onClick={() => void review(String(request.request_id), 'reject')} className="rounded border px-3 py-2">Reject</button>
      </article>)}
    </div>
    <div className="space-y-2"><h3 className="font-semibold">Current members</h3>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label className="min-w-0 flex-1 text-sm">Search users
          <input aria-label="Search workspace users" type="search" value={memberSearch} onChange={event => setMemberSearch(event.target.value)} placeholder="Name, email, or user ID" className="mt-1 w-full rounded border bg-transparent p-2" />
        </label>
        <label className="text-sm">Filter by role
          <select aria-label="Filter workspace users by role" value={memberRoleFilter} onChange={event => setMemberRoleFilter(event.target.value)} className="mt-1 w-full rounded border bg-transparent p-2 sm:w-auto">
            <option value="all">All roles</option><option value="super_admin">Super Admin</option><option value="owner_admin">Owner Admin</option><option value="office_staff">Office Staff</option><option value="technician">Technician</option>
          </select>
        </label>
        <label className="text-sm">Filter by status
          <select aria-label="Filter workspace users by status" value={memberStatusFilter} onChange={event => setMemberStatusFilter(event.target.value)} className="mt-1 w-full rounded border bg-transparent p-2 sm:w-auto">
            <option value="all">All status</option><option value="membership-active">Membership active</option><option value="membership-suspended">Membership suspended</option><option value="account-active">Account active</option><option value="account-suspended">Account suspended</option>
          </select>
        </label>
      </div>
      <div className="overflow-x-auto rounded border">
        <table className="w-full min-w-232 border-collapse text-left text-sm">
          <thead><tr className="border-b bg-(--cabms-surface-raised)"><th scope="col" className="p-3">Name</th><th scope="col" className="p-3">Email</th><th scope="col" className="p-3">Role</th><th scope="col" className="p-3">Account status</th><th scope="col" className="p-3">Membership status</th><th scope="col" className="p-3">Actions</th></tr></thead>
          <tbody>{filteredMembers.map(member => <tr key={String(member.user_id)} className="border-b last:border-0 align-top">
            <td className="p-3">{String(member.display_name || member.email)}</td>
            <td className="p-3">{String(member.email)}</td>
            <td className="p-3">{roleLabel(member.role)}</td>
            <td className="p-3">{Number(member.disabled) ? 'Suspended' : 'Active'}</td>
            <td className="p-3">{String(member.membership_status)}</td>
            <td className="p-3"><div className="flex min-w-64 flex-wrap items-center gap-2">
        {actorRole === 'super_admin' && !Number(member.disabled) && member.membership_status === 'ACTIVE' && <div className="flex flex-wrap items-center gap-2">
          {Number(member.technician_profile_active) === 1
            ? <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid={`technician-profile-${String(member.user_id)}`}>
                {editingTechnicianProfiles[String(member.user_id)] ? <>
                  <label className="min-w-0 flex-1 text-xs">Technician display name <input aria-label={`Technician profile name for ${String(member.email)}`}
                    value={profileNames[String(member.user_id)] ?? String(member.technician_display_name || '')}
                    disabled={busy}
                    onChange={event => setProfileNames(previous => ({ ...previous, [String(member.user_id)]: event.target.value }))}
                    className="ml-1 w-full max-w-64 rounded border bg-transparent px-2 py-1" /></label>
                  <button type="button" aria-label={`Save technician profile for ${String(member.email)}`} disabled={busy || !(profileNames[String(member.user_id)] ?? String(member.technician_display_name || '')).trim()}
                    onClick={() => void saveTechnicianProfile(member)} className="rounded border px-2 py-1 text-xs">Save profile</button>
                  <button type="button" disabled={busy} onClick={() => { setProfileNames(previous => ({ ...previous, [String(member.user_id)]: String(member.technician_display_name || '') })); setEditingTechnicianProfiles(previous => ({ ...previous, [String(member.user_id)]: false })); }} className="rounded border px-2 py-1 text-xs">Cancel</button>
                </> : <>
                  <span className="min-w-0 wrap-break-word text-xs">Technician profile: {String(member.technician_display_name || '')}</span>
                  <button type="button" disabled={busy} onClick={() => { setProfileNames(previous => ({ ...previous, [String(member.user_id)]: String(member.technician_display_name || '') })); setEditingTechnicianProfiles(previous => ({ ...previous, [String(member.user_id)]: true })); }} className="rounded border px-2 py-1 text-xs">Edit profile</button>
                  <button type="button" disabled={busy} onClick={() => void saveTechnicianProfile(member, true)} className="rounded border px-2 py-1 text-xs">Revoke profile</button>
                </>}
              </div>
            : <><label className="text-xs">Profile label <input aria-label={`Technician profile label for ${String(member.email)}`}
                  value={profileNames[String(member.user_id)] ?? String(member.display_name || '')}
                  disabled={busy}
                  onChange={event => setProfileNames(previous => ({ ...previous, [String(member.user_id)]: event.target.value }))}
                  className="ml-1 rounded border bg-transparent px-2 py-1" /></label>
                <button type="button" aria-label={`${Number(member.technician_profile_version) > 0 ? 'Update' : 'Enable'} technician profile for ${String(member.email)}`} disabled={busy} onClick={() => void saveTechnicianProfile(member)} className="rounded border px-2 py-1 text-xs">{Number(member.technician_profile_version) > 0 ? 'Save technician profile' : 'Enable technician profile'}</button></>}
        </div>}
        {actorRole === 'super_admin' && member.role !== 'super_admin' && member.user_id !== session.profile?.user.id &&
          (Number(member.disabled)
            ? <button type="button" disabled={busy} onClick={() => void setAccountState(member, true)} className="rounded border px-3 py-2">Reactivate account</button>
            : <button type="button" disabled={busy} onClick={() => void setAccountState(member, false)} className="rounded border px-3 py-2">Suspend account</button>)}
        {member.role !== 'super_admin' && member.user_id !== session.profile?.user.id && <label className="text-sm">Role <select
          value={roleEdits[String(member.user_id)] ?? String(member.role)}
          onChange={event => setRoleEdits(previous => ({ ...previous, [String(member.user_id)]: event.target.value }))}
          className="ml-1 rounded border bg-transparent p-1">
          <option value="office_staff">Office Staff</option><option value="technician">Technician</option>
          {actorRole === 'super_admin' && <option value="owner_admin">Owner Admin</option>}
        </select></label>}
        {member.role !== 'super_admin' && member.role !== 'owner_admin' && member.user_id !== session.profile?.user.id &&
          (member.membership_status === 'ACTIVE'
            ? <button type="button" disabled={busy} onClick={() => void setMemberState(member, 'SUSPENDED')} className="rounded border px-3 py-2">Suspend</button>
            : member.membership_status === 'SUSPENDED' && <button type="button" disabled={busy} onClick={() => void setMemberState(member, 'ACTIVE')} className="rounded border px-3 py-2">Reactivate</button>)}
        {member.role !== 'super_admin' && member.user_id !== session.profile?.user.id && roleEdits[String(member.user_id)] !== member.role &&
          <button type="button" disabled={busy} onClick={() => void setMemberRole(member)} className="rounded border px-3 py-2">Save role</button>}
            </div></td>
          </tr>)}
          {!filteredMembers.length && <tr><td colSpan={6} className="p-4 text-(--cabms-text-secondary)">No users match these search and filter settings.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
    <div className="space-y-2"><h3 className="font-semibold">Recent audit history</h3>
      {!auditEvents.length && <p className="text-sm text-(--cabms-text-secondary)">No user-management events are recorded for this workspace.</p>}
      {auditEvents.map(event => <p key={String(event.event_id)} className="text-xs rounded border px-3 py-2">
        {String(event.event_type)} · {String(event.target_email || event.target_user_id || 'identity')} · {String(event.new_role || '')} {String(event.new_status || '')} · {String(event.occurred_at)}
      </p>)}
    </div>
  </section>;
}

function SystemIntegrationsHub({ authenticated, onOpenWorkspaceSettings }: {
  authenticated: boolean;
  onOpenWorkspaceSettings: () => void;
}) {
  const linkButton = (label: string) => (
    <button type="button" onClick={onOpenWorkspaceSettings} aria-controls="workspace-settings-panel"
      className="text-sm font-semibold text-(--cabms-brand-primary) underline underline-offset-2">
      {label}
    </button>
  );

  return (
    <section data-testid="system-integration-capability-hub" className="space-y-5" aria-labelledby="integration-capabilities-heading">
      <div>
        <h2 id="integration-capabilities-heading" className="text-lg font-bold text-(--cabms-text-primary)">Integration capabilities</h2>
        <p className="text-sm text-(--cabms-text-secondary)">
              {authenticated
            ? 'Use the existing workspace controls for supported configuration and authorization actions. Stored status and sandbox tests do not establish live provider health.'
            : 'This is a local demo. Provider statuses and test results shown in demo controls are simulated and do not establish a live connection.'}
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <article data-testid="integration-capability-myob" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">MYOB Shared Sandbox 04</h3>
            <span className="cabms-badge-warning text-xs px-2 py-1 rounded">Status and Connect/Reconnect</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">
            {authenticated
              ? 'Workspace Settings shows the saved authorization state and provides Connect or Reconnect. The separate Test Synthetic MYOB action is only a simulation; there is no live MYOB test route.'
              : 'Demo mode uses synthetic status. Authenticated Workspace Settings provides the saved authorization state and Connect or Reconnect.'}
          </p>
          <p className="text-xs text-(--cabms-text-secondary)">Disconnect and MYOB company discovery are not available.</p>
          {linkButton('Open Workspace Settings for MYOB')}
        </article>

        <article data-testid="integration-capability-calendar" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">Calendar mapping</h3>
            <span className="cabms-badge-warning text-xs px-2 py-1 rounded">Configuration only</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">Workspace Settings contains the existing calendar mapping. A live calendar status endpoint is not available; “Test Calendar (Sandbox)” runs a simulation, not a provider health check.</p>
          {linkButton('Open Workspace Settings for calendar mapping')}
        </article>

        <article data-testid="integration-capability-smtp" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">SMTP Email</h3>
            <span className="cabms-badge-warning text-xs px-2 py-1 rounded">SMTP settings available</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">Existing SMTP sender settings are in Workspace Settings; saved credentials are write-only, and “Test SMTP (Sandbox)” runs a simulated test rather than live provider verification.</p>
          {linkButton('Open Workspace Settings for SMTP')}
        </article>

        <article data-testid="integration-capability-gmail" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">Gmail</h3>
            <span className="cabms-badge-danger text-xs px-2 py-1 rounded">Unavailable</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">Gmail OAuth connection controls are not implemented in this hub.</p>
        </article>

        <article data-testid="integration-capability-accounting" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">Accounting policy</h3>
            <span className="cabms-badge-danger text-xs px-2 py-1 rounded">Unavailable</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">Workspace Settings now provides explicit, workspace-scoped invoice policy settings from saved legal issuer details and read-only MYOB account/tax catalogs. Saving changes CABMS policy only; MYOB writes remain disabled.</p>
        </article>

        <article data-testid="integration-capability-user-management" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">User administration</h3>
            <span className="cabms-badge-danger text-xs px-2 py-1 rounded">Unavailable</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">User listing, invitations, and account provisioning are unavailable. Owner Admins and Super Admins can change an existing staff member between Office Staff and Technician through the protected role endpoint, but this page has no member list or role editor.</p>
        </article>
      </div>
    </section>
  );
}
