import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { SystemWorkspaceSettingsView } from '../src/views/SystemWorkspaceSettingsView.tsx';
import { resetApiBase, resetApiFetchHandler, setApiBase, setApiFetchHandler } from '../src/services/g01Client.ts';

type PhotoSettingsFixture = { photoMaxBytes: number | null; version: number; getCount: number; patchIfMatch: string[] };
type AppearanceSettingsFixture = { preferredPreset: string; getCount: number };

function mountSettings(role: 'super_admin' | 'owner_admin' | 'office_staff', photoSettings: PhotoSettingsFixture = {
  photoMaxBytes: null, version: 1, getCount: 0, patchIfMatch: [],
}, appearanceSettings: AppearanceSettingsFixture = { preferredPreset: 'dark_company', getCount: 0 }) {
  const accountEvents: Array<{ path: string; body: Record<string, unknown> }> = [];
  const technicianProfileEvents: Array<{ path: string; body: Record<string, unknown> }> = [];
  const settingsValue: Record<string, unknown> = { default_technician_user_id: null, version: 1 };
  let profileEnabled = false;
  let deferredMemberWorkspace: string | null = null;
  let resolveDeferredMembers: (() => void) | null = null;
  let deferNextToken = false;
  let resolveDeferredToken: (() => void) | null = null;
  const getToken = async () => {
    if (deferNextToken) {
      deferNextToken = false;
      return new Promise<string>(resolve => { resolveDeferredToken = () => resolve('fixture-token'); });
    }
    return 'fixture-token';
  };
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
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, 'http://localhost');
      const request = input instanceof Request ? input : new Request(url, init);
      if (/\/api\/v1\/workspaces\/[^/]+\/settings$/.test(url.pathname)) {
        appearanceSettings.getCount += 1;
        return Response.json({ preferred_preset: appearanceSettings.preferredPreset });
      }
      if (url.pathname.endsWith('/myob/status')) {
        return Response.json({ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false });
      }
      if (url.pathname.endsWith('/provider-settings')) {
        if (request.method === 'PATCH') {
          photoSettings.patchIfMatch.push(request.headers.get('If-Match') ?? '');
          const expectedEtag = `"${photoSettings.version}"`;
          if (request.headers.get('If-Match') !== expectedEtag) {
            return Response.json({ code: 'PRECONDITION_FAILED' }, { status: 412, headers: { ETag: expectedEtag } });
          }
          const body = await request.json() as { photo_max_bytes?: number };
          if (typeof body.photo_max_bytes === 'number') photoSettings.photoMaxBytes = body.photo_max_bytes;
          photoSettings.version += 1;
        } else {
          photoSettings.getCount += 1;
        }
        return Response.json({
          workspace_id: 'solarcell', sender_name: 'Fixture Sender', sender_email: null, reply_to_email: null,
          smtp_host: null, smtp_port: 465, smtp_username: null, smtp_use_tls: true, smtp_transport_mode: 'sandbox',
          has_smtp_secret: false, smtp_last_test_status: 'UNTESTED', smtp_last_test_at: null, smtp_last_test_message: null,
          myob_enabled: false, myob_environment: 'sandbox', myob_company_file_id: null, myob_company_file_name: null,
          myob_client_id: null, has_myob_secret: false, myob_connection_status: 'CONNECTED_SANDBOX',
          myob_last_test_at: null, myob_last_test_message: null,
          calendar_provider: 'sandbox_local', primary_hub_calendar: null, fleet_calendar_name: null,
          fleet_calendar_id: null, holiday_region: 'brisbane', calendar_sync_status: 'UNCONFIGURED',
          calendar_last_test_at: null, calendar_last_test_message: null, version: photoSettings.version, updated_at: '2026-01-01',
          photo_max_bytes: photoSettings.photoMaxBytes,
          photo_limit_validated_at: photoSettings.photoMaxBytes === null ? null : '2026-12-18T00:00:00.000Z',
        }, { headers: { ETag: `"${photoSettings.version}"` } });
      }
      if (url.pathname.endsWith('/provider-settings/audit')) return Response.json({ events: [] });
      if (url.pathname.endsWith('/user-management') && request.method === 'GET') {
        const requestedWorkspace = url.pathname.split('/')[4];
        const members = requestedWorkspace === 'smart_home'
          ? [
              { user_id:'target_staff',email:'smart-home@example.invalid',display_name:'Smart Home User',role:'office_staff',membership_status:'ACTIVE',disabled:0 },
              { user_id:'target_super_admin',email:'admin@example.invalid',display_name:'Fixture Admin',role:'super_admin',membership_status:'ACTIVE',disabled:0,
                technician_eligible:profileEnabled?1:0,technician_profile_active:profileEnabled?1:0,technician_profile_version:profileEnabled?1:0,
                technician_display_name:profileEnabled?'Smart Home Profile':null },
            ]
          : [
              { user_id:'target_staff',email:'staff@example.invalid',display_name:'Fixture Staff',role:'office_staff',membership_status:'ACTIVE',disabled:0 },
              { user_id:'target_super_admin',email:'admin@example.invalid',display_name:'Fixture Admin',role:'super_admin',membership_status:'ACTIVE',disabled:0,technician_eligible:profileEnabled?1:0,technician_profile_active:profileEnabled?1:0,technician_profile_version:profileEnabled?1:0,technician_display_name:profileEnabled?'Mark Thompson':null },
            ];
        if (deferredMemberWorkspace === requestedWorkspace) return new Promise<Response>(resolve => {
          resolveDeferredMembers = () => resolve(Response.json({ members }));
        });
        return Response.json({ members });
      }
      if (url.pathname.endsWith('/user-management/pending')) return Response.json({ requests: [] });
      if (url.pathname.endsWith('/user-management/audit')) return Response.json({ events: [] });
      if (/\/user-management\/members\/target_staff$/.test(url.pathname) && request.method === 'POST') {
        const body = await request.json() as Record<string, unknown>;
        accountEvents.push({ path:url.pathname,body });
        return Response.json({ event_id:'account-event-fixture',account_status:body.operation==='ACCOUNT_ACTIVATE'?'ACTIVE':'SUSPENDED' });
      }
      if (/\/user-management\/technician-profiles\/target_super_admin$/.test(url.pathname) && request.method === 'POST') {
        const body = await request.json() as Record<string, unknown>;
        technicianProfileEvents.push({ path:url.pathname,body });
        profileEnabled = body.operation !== 'REVOKE';
        return Response.json({user_id:'target_super_admin',workspace_id:'solarcell',display_name:body.display_name || 'Fixture Admin',active:body.operation!=='REVOKE',version:Number(body.expected_version)+1});
      }
      return Response.json({ code: 'NOT_CONFIGURED' }, { status: 404 });
    },
  });
  setApiBase('http://localhost');
  setApiFetchHandler(async request => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/settings')) {
      if (request.method === 'PATCH') {
        Object.assign(settingsValue, await request.json() as Record<string, unknown>);
        if (typeof settingsValue.preferred_preset === 'string') appearanceSettings.preferredPreset = settingsValue.preferred_preset;
        settingsValue.version = Number(settingsValue.version) + 1;
      }
      return Response.json({
        workspace_id: 'solarcell', trading_name: 'Solarcell', tagline: null,
        primary_color: '#ffae14', accent_color: '#ffae14', logo_glyph: 'SC',
        preferred_preset: appearanceSettings.preferredPreset, contact_email: null, contact_phone: null,
        operational_address: null, operating_hours: null, holiday_region: 'brisbane',
        review_url: null, calendar_mapping_name: null, quote_template_name: null,
        invoice_template_name: null, ...settingsValue, transition_nonce: 'test-nonce', updated_at: '2026-01-01',
      }, { headers: { ETag: `"${settingsValue.version}"` } });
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
  let session: Session = {
    profile: {
      user: { id: 'user-system-settings', email: 'fixture@example.invalid', display_name: 'Fixture Admin' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role }, { workspace_id: 'smart_home', name: 'Smart Home', role }],
    },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: getToken,
    login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = async () => act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(SystemWorkspaceSettingsView))));
  });
  const switchWorkspace = async (nextWorkspace: 'solarcell'|'smart_home') => {
    session = { ...session, workspaceId: nextWorkspace };
    await render();
  };
  const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
  return {
    dom, container, render, settle, switchWorkspace,
    accountEvents, technicianProfileEvents, settingsValue,
    deferMemberWorkspace: (workspace: string) => { deferredMemberWorkspace = workspace; },
    resolveDeferredMembers: () => { resolveDeferredMembers?.(); resolveDeferredMembers = null; },
    deferNextToken: () => { deferNextToken = true; },
    resolveDeferredToken: () => { resolveDeferredToken?.(); resolveDeferredToken = null; },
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

test('authenticated appearance preset saves and is restored from the workspace on a fresh mount', async () => {
  const appearance: AppearanceSettingsFixture = { preferredPreset: 'dark_company', getCount: 0 };
  const mounted = mountSettings('super_admin', undefined, appearance);
  try {
    await mounted.render(); await mounted.settle();
    const preset = mounted.container.querySelector<HTMLSelectElement>('#ws-preset');
    assert.ok(preset);
    assert.deepEqual(Array.from(preset.options, option => option.value), [
      'dark_neutral', 'dark_company', 'light_neutral', 'light_company', 'high_visibility_dark',
    ], 'all five approved presets are available, including the two light themes');
    assert.equal(preset.value, 'dark_company');
    const setter = Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(preset, 'light_neutral');
    await act(async () => {
      const key = Object.keys(preset).find(item => item.startsWith('__reactProps$'));
      const props = key ? (preset as any)[key] as { onChange?: (event: { target: { value: string } }) => void } : undefined;
      props?.onChange?.({ target: { value: 'light_neutral' } });
    });
    await clickText(mounted.container, 'Save Workspace Settings'); await mounted.settle();
    assert.equal(appearance.preferredPreset, 'light_neutral', 'authenticated save updates the server-backed workspace preference');
    assert.equal(mounted.dom.window.document.documentElement.getAttribute('data-appearance'), 'high_visibility_light');
    assert.equal(mounted.dom.window.document.documentElement.getAttribute('data-branding'), 'neutral');
  } finally { await mounted.close(); }

  const refreshed = mountSettings('super_admin', undefined, appearance);
  try {
    await refreshed.render(); await refreshed.settle();
    assert.ok(appearance.getCount > 1, 'authenticated refresh performs a fresh workspace preference read');
    assert.equal(refreshed.container.querySelector<HTMLSelectElement>('#ws-preset')?.value, 'light_neutral');
    assert.equal(refreshed.dom.window.document.documentElement.getAttribute('data-appearance'), 'high_visibility_light');
    assert.equal(refreshed.dom.window.document.documentElement.getAttribute('data-branding'), 'neutral');
  } finally { await refreshed.close(); }
});

const clickText = async (container: HTMLElement, name: string) => {
  const buttons = Array.from(container.querySelectorAll('button'));
  const button = buttons.find(item => item.textContent?.trim() === name)
    ?? buttons.find(item => (item.textContent?.trim() || '').startsWith(name));
  assert.ok(button, `Expected button: ${name}`);
  await act(async () => { button.click(); });
};

const changeInput = async (dom: JSDOM, input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  await act(async () => {
    const key = Object.keys(input).find(item => item.startsWith('__reactProps$'));
    const props = key ? (input as any)[key] as {onChange?:(event:{target:{value:string}})=>void} : undefined;
    props?.onChange?.({target:{value}});
  });
};

test('Super Admin can opt in one workspace technician profile and select it as the saved default', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const nameInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(nameInput);
    const setter = Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(nameInput, 'Mark Thompson');
    await act(async () => {
      const key = Object.keys(nameInput).find(item => item.startsWith('__reactProps$'));
      const props = key ? (nameInput as any)[key] as {onChange?:(event:{target:{value:string}})=>void} : undefined;
      props?.onChange?.({target:{value:'Mark Thompson'}});
    });
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await new Promise(resolve => setTimeout(resolve,80)); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.length,1);
    assert.equal(mounted.technicianProfileEvents[0].body.operation,'CREATE');
    assert.equal(mounted.technicianProfileEvents[0].body.display_name,'Mark Thompson');

    await clickText(mounted.container, 'Edit profile');
    const activeName = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(activeName, 'active profile exposes an editable technician display name');
    const activeSetter = Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLInputElement.prototype, 'value')?.set;
    activeSetter?.call(activeName, 'Mark T. Thompson');
    await act(async () => {
      const key = Object.keys(activeName).find(item => item.startsWith('__reactProps$'));
      const props = key ? (activeName as any)[key] as {onChange?:(event:{target:{value:string}})=>void} : undefined;
      props?.onChange?.({target:{value:'Mark T. Thompson'}});
    });
    await clickText(mounted.container, 'Save profile'); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.length,2);
    assert.equal(mounted.technicianProfileEvents[1].body.operation,'UPDATE');
    assert.equal(mounted.technicianProfileEvents[1].body.expected_version,1);
    assert.equal(mounted.technicianProfileEvents[1].body.display_name,'Mark T. Thompson');

    const select = mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Default assigned technician"]');
    assert.ok(select);
    assert.ok(Array.from(select.options).some(option => option.value==='target_super_admin' && option.textContent==='Mark Thompson'));
    const selectSetter = Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLSelectElement.prototype, 'value')?.set;
    selectSetter?.call(select,'target_super_admin');
    await act(async () => {
      const key = Object.keys(select).find(item => item.startsWith('__reactProps$'));
      const props = key ? (select as any)[key] as {onChange?:(event:{target:{value:string}})=>void} : undefined;
      props?.onChange?.({target:{value:'target_super_admin'}});
    });
    await clickText(mounted.container,'Save default'); await mounted.settle();
    assert.equal(mounted.settingsValue.default_technician_user_id,'target_super_admin');
    assert.match(mounted.container.textContent || '',/does not change.*signing/i);
  } finally { await mounted.close(); }
});

test('technician profile draft and rows are isolated across workspace switches', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const label = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(label);
    await changeInput(mounted.dom, label, 'Mark Thompson');
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents[0].body.display_name, 'Mark Thompson');

    await clickText(mounted.container, 'Edit profile');
    const draft = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(draft);
    await changeInput(mounted.dom, draft, 'Workspace A unsaved draft');
    await mounted.switchWorkspace('smart_home'); await mounted.settle();
    assert.equal(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]'), null,
      'switching workspace closes the prior workspace editor');
    assert.equal(mounted.container.textContent?.includes('Workspace A unsaved draft'), false,
      'a draft from the prior workspace is not rendered in the new workspace');
    assert.ok(mounted.container.textContent?.includes('Technician profile: Smart Home Profile'),
      'the same technician user ID is loaded with its distinct Smart Home profile');
    await clickText(mounted.container, 'Edit profile');
    const smartHomeName = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.equal(smartHomeName?.value, 'Smart Home Profile', 'Solarcell’s dirty draft is not carried onto the same user ID in Smart Home');
    await changeInput(mounted.dom, smartHomeName!, 'Smart Home Saved');
    await clickText(mounted.container, 'Save profile'); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents[1].path.includes('/workspaces/smart_home/'), true,
      'the update is sent only to Smart Home');
    assert.equal(mounted.technicianProfileEvents[1].body.display_name, 'Smart Home Saved');
    await mounted.switchWorkspace('solarcell'); await mounted.settle();
    assert.equal(mounted.container.textContent?.includes('Workspace A unsaved draft'), false,
      'switching back does not resurrect the stale draft');
    assert.ok(mounted.container.textContent?.includes('Technician profile: Mark Thompson'),
      'Solarcell reloads its persisted technician profile');
  } finally { await mounted.close(); }
});

test('late user-management rows from a prior workspace cannot replace the current workspace list', async () => {
  const mounted = mountSettings('super_admin');
  try {
    mounted.deferMemberWorkspace('solarcell');
    await mounted.render(); await mounted.settle();
    assert.equal(mounted.container.textContent?.includes('Fixture Staff'), false, 'deferred Solarcell response has not arrived');
    await mounted.switchWorkspace('smart_home'); await mounted.settle();
    assert.equal(mounted.container.textContent?.includes('Smart Home User'), true);
    mounted.resolveDeferredMembers(); await mounted.settle();
    assert.equal(mounted.container.textContent?.includes('Smart Home User'), true, 'current workspace members remain rendered');
    assert.equal(mounted.container.textContent?.includes('Fixture Staff'), false, 'stale prior-workspace rows are discarded');
  } finally { mounted.resolveDeferredMembers(); await mounted.close(); }
});

test('workspace switch during deferred token retrieval prevents a stale technician-profile mutation', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const label = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(label);
    await changeInput(mounted.dom, label, 'Mark Thompson');
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.length, 1);

    await clickText(mounted.container, 'Edit profile');
    const draft = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(draft);
    await changeInput(mounted.dom, draft, 'Stale workspace update');
    mounted.deferNextToken();
    await clickText(mounted.container, 'Save profile');
    await new Promise(resolve => setTimeout(resolve, 0));
    await mounted.switchWorkspace('smart_home'); await mounted.settle();
    mounted.resolveDeferredToken(); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.length, 1, 'the old workspace update was stopped before POST');
    assert.equal(mounted.container.textContent?.includes('Smart Home User'), true);
    assert.equal(mounted.container.textContent?.includes('Stale workspace update'), false);
  } finally { mounted.resolveDeferredToken(); await mounted.close(); }
});

test('cancel technician-profile edit discards the draft without sending a mutation', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const label = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(label);
    await changeInput(mounted.dom, label, 'Mark Thompson');
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await mounted.settle();
    await clickText(mounted.container, 'Edit profile');
    const draft = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(draft);
    await changeInput(mounted.dom, draft, 'Unsaved Profile Draft');
    await clickText(mounted.container, 'Cancel');
    assert.equal(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]'), null);
    assert.equal(mounted.container.textContent?.includes('Unsaved Profile Draft'), false);
    assert.equal(mounted.technicianProfileEvents.length, 1, 'cancel does not send an UPDATE');
    await clickText(mounted.container, 'Edit profile');
    const reopened = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.equal(reopened?.value, 'Mark Thompson', 'reopening starts from the saved profile, not the cancelled draft');
  } finally { await mounted.close(); }
});

test('refreshing member rows retains a pending technician-profile edit without saving it', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const label = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(label);
    await changeInput(mounted.dom, label, 'Mark Thompson');
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.length, 1);

    await clickText(mounted.container, 'Edit profile');
    const draft = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(draft);
    await changeInput(mounted.dom, draft, 'Pending profile edit');
    await clickText(mounted.container, 'Refresh'); await mounted.settle();
    const retained = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.equal(retained?.value, 'Pending profile edit', "refreshing saved rows cannot replace the user's in-progress profile name");
    assert.equal(mounted.technicianProfileEvents.length, 1, 'refresh does not save or otherwise mutate the profile');
  } finally { await mounted.close(); }
});

test('technician-profile input is protected while its save is pending', async () => {
  const mounted = mountSettings('super_admin');
  try {
    await mounted.render(); await mounted.settle();
    const label = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile label for admin@example.invalid"]');
    assert.ok(label);
    await changeInput(mounted.dom, label, 'Mark Thompson');
    const enable = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Enable technician profile for admin@example.invalid"]');
    assert.ok(enable);
    await act(async () => { enable.click(); }); await mounted.settle();

    await clickText(mounted.container, 'Edit profile');
    const draft = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]');
    assert.ok(draft);
    await changeInput(mounted.dom, draft, 'Pending saved value');
    mounted.deferNextToken();
    await clickText(mounted.container, 'Save profile');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Technician profile name for admin@example.invalid"]')?.disabled, true,
      'the active profile field cannot accept edits while its save request is unresolved');
    mounted.resolveDeferredToken(); await mounted.settle();
    assert.equal(mounted.technicianProfileEvents.at(-1)?.body.display_name, 'Pending saved value');
  } finally { mounted.resolveDeferredToken(); await mounted.close(); }
});

test('Compliance photo limit survives a fresh mount by reading the saved workspace value', async () => {
  const persisted: PhotoSettingsFixture = { photoMaxBytes: null, version: 1, getCount: 0, patchIfMatch: [] };
  const first = mountSettings('super_admin', persisted);
  try {
    await first.render(); await first.settle();
    const input = first.container.querySelector<HTMLInputElement>('#workspace-photo-limit-mib');
    assert.ok(input, 'authorized admin sees the photo-limit control');
    assert.equal(input.value, '1', 'unsaved workspaces retain the existing 1 MiB fallback');
    const valueSetter = Object.getOwnPropertyDescriptor(first.dom.window.HTMLInputElement.prototype, 'value')?.set;
    valueSetter?.call(input, '2');
    await act(async () => {
      const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
      const props = propsKey ? (input as any)[propsKey] as { onChange?: (event: { target: { value: string } }) => void } : undefined;
      if (props?.onChange) props.onChange({ target: { value: '2' } });
      else {
        input.dispatchEvent(new first.dom.window.Event('input', { bubbles: true }));
        input.dispatchEvent(new first.dom.window.Event('change', { bubbles: true }));
      }
    });
    assert.equal(input.value, '2', 'the controlled input reflects the entered value before save');
    await clickText(first.container, 'Save photo limit'); await first.settle();
    assert.equal(persisted.photoMaxBytes, 2 * 1024 * 1024);
    assert.deepEqual(persisted.patchIfMatch, ['"1"'], 'save uses the strong ETag from the loaded workspace');
    assert.match(first.container.querySelector('[aria-labelledby="photo-upload-limit-heading"] [role="status"]')?.textContent || '', /saved and audited/i);
  } finally { await first.close(); }

  const beforeReloadGets = persisted.getCount;
  const reloaded = mountSettings('super_admin', persisted);
  try {
    await reloaded.render(); await reloaded.settle();
    assert.ok(persisted.getCount > beforeReloadGets, 'a new mount performs a fresh GET');
    assert.equal(reloaded.container.querySelector<HTMLInputElement>('#workspace-photo-limit-mib')?.value, '2');
    assert.match(reloaded.container.querySelector('[aria-labelledby="photo-upload-limit-heading"]')?.textContent || '', /Current: 2 MiB/);
  } finally { await reloaded.close(); }
});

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
    assert.match(hub.textContent || '', /Workspace Settings now provides explicit, workspace-scoped invoice policy settings/i);
    assert.match(mounted.container.querySelector('[data-testid="workspace-user-management"]')?.textContent || '', /Pending access requests/i);
    assert.match(mounted.container.querySelector('[data-testid="workspace-user-management"]')?.textContent || '', /Current members/i);
    const users = mounted.container.querySelector('[data-testid="workspace-user-management"]');
    assert.ok(users?.querySelector('table'), 'workspace users use the responsive member table');
    for (const heading of ['Name', 'Email', 'Role', 'Account status']) assert.ok(
      Array.from(users?.querySelectorAll('th') ?? []).some(cell => cell.textContent?.trim() === heading), `member table includes ${heading}`,
    );
    assert.ok(users?.querySelector('[aria-label="Search workspace users"]'));
    assert.ok(users?.querySelector('[aria-label="Filter workspace users by role"]'));
    assert.ok(users?.querySelector('[aria-label="Filter workspace users by status"]'));
    assert.doesNotMatch(hub.textContent || '', /Disconnect MYOB|Discover MYOB companies|Test live Calendar|Connect Gmail OAuth/i);
    assert.equal(hub.querySelectorAll('input').length, 0, 'the hub does not duplicate secret or provider inputs');
    assert.equal(mounted.container.querySelectorAll('#legal-legal_issuer_name').length, 1, 'the existing legal issuer form is reused once');

    await clickText(mounted.container, 'Open Workspace Settings for MYOB');
    await mounted.settle();
    assert.equal(mounted.container.querySelector('#workspace-settings-panel')?.hasAttribute('hidden'), false);
    assert.equal(mounted.container.querySelector('#system-integrations-panel')?.hasAttribute('hidden'), true);
    assert.equal(mounted.container.querySelector<HTMLInputElement>('#ws-trading-name')?.value, 'Solarcell');
    assert.match(mounted.container.querySelector('[aria-label="MYOB Shared Sandbox 04 connection"]')?.textContent || '', /Connected — Sandbox/);
    assert.match(mounted.container.querySelector('[aria-label="MYOB Shared Sandbox 04 connection"]')?.textContent || '', /Reconnect Account/);
    assert.match(mounted.container.querySelector('[aria-label="MYOB Shared Sandbox 04 connection"]')?.textContent || '', /Refresh Status/);

    await clickText(mounted.container, 'System & Integrations'); await mounted.settle();
    await clickText(mounted.container, 'Open Workspace Settings for calendar mapping'); await mounted.settle();
    assert.equal(mounted.container.querySelector('#workspace-settings-panel')?.hasAttribute('hidden'), false);
  } finally { await mounted.close(); }
});

test('Office Staff sees workspace MYOB status and refresh, but no shared-account reconnect control', async () => {
  const mounted = mountSettings('office_staff');
  try {
    await mounted.render(); await mounted.settle();
    const connection = mounted.container.querySelector<HTMLElement>('[aria-label="MYOB Shared Sandbox 04 connection"]');
    assert.ok(connection, 'authorized office staff can view the server-recorded connection state');
    assert.equal(mounted.container.querySelector('[data-testid="workspace-user-management"]'), null);
    assert.match(connection.textContent || '', /Connected — Sandbox/);
    assert.match(connection.textContent || '', /Refresh Status/);
    assert.match(connection.textContent || '', /Only this workspace's Owner Admin or a Super Admin/);
    assert.doesNotMatch(connection.textContent || '', /Reconnect MYOB|Connect MYOB/);
  } finally { await mounted.close(); }
});

test('Workspace Admin cannot open the Super Admin system hub', async () => {
  const mounted = mountSettings('owner_admin');
  try {
    await mounted.render(); await mounted.settle();
    assert.ok(mounted.container.querySelector('[data-testid="workspace-user-management"]'), 'Owner Admin can manage users in the selected workspace');
    await clickText(mounted.container, 'System & Integrations'); await mounted.settle();
    assert.equal(mounted.container.querySelector('[data-testid="system-integration-capability-hub"]'), null);
    assert.match(mounted.container.textContent || '', /Super Admin Only/);
  } finally { await mounted.close(); }
});

test('only Super Admin sees global account controls and actions use the audited API', async () => {
  const superAdmin = mountSettings('super_admin');
  try {
    await superAdmin.render(); await superAdmin.settle();
    await clickText(superAdmin.container, 'System & Integrations'); await superAdmin.settle();
    await clickText(superAdmin.container, 'Open Workspace Settings for MYOB'); await superAdmin.settle();
    const staffRow = Array.from(superAdmin.container.querySelectorAll('tbody tr')).find(row => row.textContent?.includes('staff@example.invalid'));
    assert.equal(staffRow?.querySelectorAll('td')[3]?.textContent?.trim(), 'Active');
    await clickText(superAdmin.container, 'Suspend account'); await superAdmin.settle();
    assert.equal(superAdmin.accountEvents.length,1);
    assert.equal(superAdmin.accountEvents[0].body.operation,'ACCOUNT_SUSPEND');
    assert.equal(superAdmin.accountEvents[0].body.expected_disabled,0);
  } finally { await superAdmin.close(); }

  const ownerAdmin = mountSettings('owner_admin');
  try {
    await ownerAdmin.render(); await ownerAdmin.settle();
    assert.doesNotMatch(ownerAdmin.container.textContent || '', /Suspend account|Reactivate account/);
  } finally { await ownerAdmin.close(); }
});
