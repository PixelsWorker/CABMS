import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SuperAdminSetupView } from '../src/views/SuperAdminSetupView.tsx';
import { TemplatesSettingsView } from '../src/views/TemplatesSettingsView.tsx';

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

test('authenticated Templates & Content exposes a loading status instead of an ambiguous empty library', () => {
  const html = renderToString(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(TemplatesSettingsView))));
  assert.match(html, /role="status"[^>]*data-testid="templates-empty-state"/);
  assert.match(html, /Loading templates/);
});
