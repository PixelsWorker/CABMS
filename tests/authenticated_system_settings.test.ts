import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SuperAdminSetupView } from '../src/views/SuperAdminSetupView.tsx';
import { TemplatesSettingsView } from '../src/views/TemplatesSettingsView.tsx';
import { SystemWorkspaceSettingsView } from '../src/views/SystemWorkspaceSettingsView.tsx';

const session: Session = {
  profile: { user: { id: 'synthetic-owner', email: 'owner@example.invalid', display_name: 'Owner' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'super_admin' }] },
  workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'synthetic', login: async () => {},
  logout: async () => {}, invalidate: () => {}, loading: false, error: '',
};

test('authenticated system settings identify legal issuer values as unverified configuration and hide simulated values', () => {
  const html = renderToString(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(SuperAdminSetupView))));
  assert.doesNotMatch(html, /MYOB-CO-9921|noreply-cabms@example\.invalid/);
  assert.match(html, /Workspace Settings/);
  assert.match(html, /issuer-verification-notice/);
  assert.match(html, /does not verify registrations or prove production readiness/);
  assert.match(html, /synthetic MYOB provider/);
});

test('settings hub preserves role-specific intro copy in a keyboard-operable help disclosure beside its title', () => {
  const renderSettings = (role: 'super_admin' | 'owner_admin') => renderToString(
    React.createElement(SessionContext.Provider, { value: {
      ...session, profile: { ...session.profile!, memberships: [{ ...session.profile!.memberships[0], role }] },
    } }, React.createElement(CabmsProvider, null, React.createElement(SystemWorkspaceSettingsView)))
  );
  const adminHtml = renderSettings('super_admin');
  assert.match(adminHtml, /<h1[^>]*>[\s\S]*?System &amp; Workspace Settings[\s\S]*?<\/h1>/);
  assert.match(adminHtml, /aria-label="Help: System and workspace settings"/);
  assert.match(adminHtml, /role="tooltip"[^>]*>[\s\S]*?Workspace settings, legal issuer details, and the currently supported integration controls\./);
  assert.doesNotMatch(adminHtml, /<p class="text-sm text-\(--cabms-text-secondary\)">Workspace settings, legal issuer details/);

  const ownerHtml = renderSettings('owner_admin');
  assert.match(ownerHtml, /<h1[^>]*>[\s\S]*?Workspace Settings[\s\S]*?<\/h1>/);
  assert.match(ownerHtml, /aria-label="Help: Workspace settings"/);
  assert.match(ownerHtml, /role="tooltip"[^>]*>[\s\S]*?Operational contact information, facility addresses, and document appearance preferences\./);
});

test('authenticated Templates & Content exposes a loading status instead of an ambiguous empty library', () => {
  const html = renderToString(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(TemplatesSettingsView))));
  assert.match(html, /role="status"[^>]*data-testid="templates-empty-state"/);
  assert.match(html, /Loading templates/);
});

test('Manual Workflow can hide the job-type policy editor without removing it from Templates administration', () => {
  const renderTemplates = (hideJobTypePolicyEditor?: boolean) => renderToString(
    React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null,
        React.createElement(TemplatesSettingsView, { hideJobTypePolicyEditor, embeddedManualWorkflow: hideJobTypePolicyEditor })))
  );
  const adminHtml = renderTemplates(false);
  const workflowHtml = renderTemplates(true);
  assert.match(adminHtml, /Required Compliance Documents by Job Type/);
  assert.match(adminHtml, /Add Template/);
  assert.doesNotMatch(workflowHtml, /Required Compliance Documents by Job Type/);
  assert.doesNotMatch(workflowHtml, /Choose a document template|Add Template/);
  assert.match(workflowHtml, /Form Definitions/);
});
