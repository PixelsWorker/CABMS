/**
 * System & Workspace Settings View (Destination: super_admin_setup)
 * Option B — Two-Tabbed Unified Hub:
 * - Tab 1 (Workspace Settings): Accessible to Admin (owner_admin) and Super Admin (super_admin).
 * - Tab 2 (System & Integrations): Accessible strictly to Super Admin (super_admin).
 */

import React, { useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { LegalDetailsForm } from './LegalDetailsForm.tsx';
import { useCabms } from '../context/CabmsContext.tsx';
import { WorkspaceSettingsView } from './WorkspaceSettingsView.tsx';
import { SuperAdminSetupView } from './SuperAdminSetupView.tsx';
import { AccessDeniedView } from '../components/AccessDeniedView.tsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faBuilding, faGear, faLock } from '@fortawesome/free-solid-svg-icons';

export const SystemWorkspaceSettingsView: React.FC<{ isActive?: boolean }> = ({ isActive = true }) => {
  const session = useG01Session();
  const { persona } = useCabms();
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
        <div>
          <h1 className="text-2xl font-black tracking-tight text-(--cabms-text-primary)">
            {isSuperAdmin ? 'System & Workspace Settings' : 'Workspace Settings'}
          </h1>
          <p className="text-sm text-(--cabms-text-secondary)">
            {isSuperAdmin
              ? 'Workspace settings, legal issuer details, and the currently supported integration controls.'
              : 'Operational contact information, facility addresses, and document appearance preferences.'}
          </p>
        </div>

        {/* Two-Tab Navigation Bar */}
        <div className="flex bg-(--cabms-surface-subtle) rounded-lg p-1 border border-(--cabms-border-base) self-start sm:self-auto">
          <button
            ref={workspaceTabRef}
            type="button"
            onClick={() => setActiveSubTab('workspace')}
            className={`px-4 py-2 text-xs font-semibold rounded-md transition-all flex items-center gap-2 ${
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
            className={`px-4 py-2 text-xs font-semibold rounded-md transition-all flex items-center gap-2 ${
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

        <article data-testid="integration-capability-email" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">Email configuration</h3>
            <span className="cabms-badge-warning text-xs px-2 py-1 rounded">SMTP settings available</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">Gmail OAuth connection controls are not implemented. Existing SMTP sender settings are in Workspace Settings; saved credentials are write-only, and “Test SMTP (Sandbox)” is simulated.</p>
          {linkButton('Open Workspace Settings for SMTP')}
        </article>

        <article data-testid="integration-capability-accounting" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">Accounting policy</h3>
            <span className="cabms-badge-danger text-xs px-2 py-1 rounded">Unavailable</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">The accounting policy API is not implemented, so this hub cannot read or change invoice policy. Existing invoice navigation remains under Jobs.</p>
        </article>

        <article data-testid="integration-capability-user-management" className="cabms-card p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-(--cabms-text-primary)">User administration</h3>
            <span className="cabms-badge-danger text-xs px-2 py-1 rounded">Unavailable</span>
          </div>
          <p className="text-sm text-(--cabms-text-secondary)">User listing, invitation, provisioning, and membership-management APIs are not implemented. No user administration actions are available here.</p>
        </article>
      </div>
    </section>
  );
}
