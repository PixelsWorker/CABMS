import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { SystemWorkspaceSettingsView } from '../src/views/SystemWorkspaceSettingsView.tsx';
import { resetApiBase, resetApiFetchHandler, setApiBase, setApiFetchHandler } from '../src/services/g01Client.ts';

function mountSettings(role: 'super_admin' | 'owner_admin') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
    });
  }
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
      if (url.pathname.endsWith('/myob/status')) {
        return Response.json({ configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false });
      }
      if (url.pathname.endsWith('/provider-settings')) {
        return Response.json({
          workspace_id: 'solarcell', sender_name: 'Fixture Sender', sender_email: null, reply_to_email: null,
          smtp_host: null, smtp_port: 465, smtp_username: null, smtp_use_tls: true, smtp_transport_mode: 'sandbox',
          has_smtp_secret: false, smtp_last_test_status: 'UNTESTED', smtp_last_test_at: null, smtp_last_test_message: null,
          myob_enabled: false, myob_environment: 'sandbox', myob_company_file_id: null, myob_company_file_name: null,
          myob_client_id: null, has_myob_secret: false, myob_connection_status: 'CONNECTED_SANDBOX',
          myob_last_test_at: null, myob_last_test_message: null,
          calendar_provider: 'sandbox_local', primary_hub_calendar: null, fleet_calendar_name: null,
          fleet_calendar_id: null, holiday_region: 'brisbane', calendar_sync_status: 'UNCONFIGURED',
          calendar_last_test_at: null, calendar_last_test_message: null, version: 1, updated_at: '2026-01-01',
        }, { headers: { ETag: '"1"' } });
      }
      if (url.pathname.endsWith('/provider-settings/audit')) return Response.json({ events: [] });
      return Response.json({ code: 'NOT_CONFIGURED' }, { status: 404 });
    },
  });
  setApiBase('http://localhost');
  setApiFetchHandler(async request => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/settings')) {
      return Response.json({
        workspace_id: 'solarcell', trading_name: 'Solarcell', tagline: null,
        primary_color: '#ffae14', accent_color: '#ffae14', logo_glyph: 'SC',
        preferred_preset: 'dark_company', contact_email: null, contact_phone: null,
        operational_address: null, operating_hours: null, holiday_region: 'brisbane',
        review_url: null, calendar_mapping_name: null, quote_template_name: null,
        invoice_template_name: null, version: 1, transition_nonce: 'test-nonce', updated_at: '2026-01-01',
      }, { headers: { ETag: '"1"' } });
    }
    if (url.pathname.endsWith('/legal-details')) {
      return Response.json({
        id: 'legal-solarcell', workspace_id: 'solarcell', legal_issuer_name: 'Synthetic issuer',
        abn: null, electrical_licence: null, acma_cabler_registration: null, qbcc_licence: null,
        version: 1, transition_nonce: 'test-legal-nonce', updated_at: '2026-01-01',
      }, { headers: { ETag: '"1"' } });
    }
    if (url.pathname.endsWith('/provider-settings/audit')) return Response.json({ events: [] });
    return Response.json({ code: 'NOT_CONFIGURED' }, { status: 404 });
  });
  const session: Session = {
    profile: {
      user: { id: 'user-system-settings', email: 'fixture@example.invalid', display_name: 'Fixture Admin' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role }],
    },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture-token',
    login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = async () => act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(SystemWorkspaceSettingsView))));
  });
  const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
  return {
    dom, container, render, settle,
    close: async () => {
      await act(async () => root.unmount());
      resetApiFetchHandler(); resetApiBase();
      if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch);
      else delete (globalThis as any).fetch;
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as any)[key];
      }
      dom.window.close();
    },
  };
}

const clickText = async (container: HTMLElement, name: string) => {
  const button = Array.from(container.querySelectorAll('button')).find(item => {
    const text = item.textContent?.trim() || '';
    return text === name || text.startsWith(name);
  });
  assert.ok(button, `Expected button: ${name}`);
  await act(async () => { button.click(); });
};

test('System & Integrations groups supported controls and unavailable dependencies without duplicating settings', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    await clickText(mounted.container, 'System & Integrations'); await mounted.settle();
    const hub = mounted.container.querySelector<HTMLElement>('[data-testid="system-integration-capability-hub"]');
    assert.ok(hub);
    assert.match(hub.textContent || '', /status and Connect\/Reconnect/i);
    assert.match(hub.textContent || '', /Test Synthetic MYOB action is only a simulation/i);
    assert.match(hub.textContent || '', /Disconnect and MYOB company discovery are not available/i);
    assert.match(hub.textContent || '', /live calendar status endpoint is not available/i);
    assert.match(hub.textContent || '', /Test Calendar \(Sandbox\).*simulation/i);
    assert.match(hub.textContent || '', /Gmail OAuth connection controls are not implemented/i);
    assert.match(hub.textContent || '', /credentials are write-only/i);
    assert.match(hub.textContent || '', /accounting policy API is not implemented/i);
    assert.match(hub.textContent || '', /User listing, invitation, provisioning, and membership-management APIs are not implemented/i);
    assert.doesNotMatch(hub.textContent || '', /Disconnect MYOB|Discover MYOB companies|Test live Calendar|Connect Gmail OAuth/i);
    assert.equal(hub.querySelectorAll('input').length, 0, 'the hub does not duplicate secret or provider inputs');
    assert.equal(mounted.container.querySelectorAll('#legal-legal_issuer_name').length, 1, 'the existing legal issuer form is reused once');

    await clickText(mounted.container, 'Open Workspace Settings for MYOB');
    await mounted.settle();
    assert.equal(mounted.container.querySelector('#workspace-settings-panel')?.hasAttribute('hidden'), false);
    assert.equal(mounted.container.querySelector('#system-integrations-panel')?.hasAttribute('hidden'), true);
    assert.equal(mounted.container.querySelector<HTMLInputElement>('#ws-trading-name')?.value, 'Solarcell');
    assert.match(mounted.container.querySelector('[aria-label="MYOB Shared Sandbox 04 connection"]')?.textContent || '', /Connected to MYOB Shared Sandbox 04/);
    assert.match(mounted.container.querySelector('[aria-label="MYOB Shared Sandbox 04 connection"]')?.textContent || '', /Reconnect MYOB/);

    await clickText(mounted.container, 'System & Integrations'); await mounted.settle();
    await clickText(mounted.container, 'Open Workspace Settings for calendar mapping'); await mounted.settle();
    assert.equal(mounted.container.querySelector('#workspace-settings-panel')?.hasAttribute('hidden'), false);
  } finally { await mounted.close(); }
});

test('Workspace Admin cannot open the Super Admin system hub', async () => {
  const mounted = mountSettings('owner_admin');
  try {
    await mounted.render(); await mounted.settle();
    await clickText(mounted.container, 'System & Integrations'); await mounted.settle();
    assert.equal(mounted.container.querySelector('[data-testid="system-integration-capability-hub"]'), null);
    assert.match(mounted.container.textContent || '', /Super Admin Only/);
  } finally { await mounted.close(); }
});
