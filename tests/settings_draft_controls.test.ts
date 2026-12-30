import { test } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { useSettingsResource, type SettingsResource } from '../src/services/useSettingsResource.ts';
import { WorkspaceSettingsView } from '../src/views/WorkspaceSettingsView.tsx';
import { setApiFetchHandler, resetApiFetchHandler, setApiBase, resetApiBase } from '../src/services/g01Client.ts';

const makeSession = (workspaceId: 'solarcell' | 'smart_home', userId = 'draft-owner'): Session => ({
  profile: {
    user: { id: userId, email: 'draft-owner@example.invalid', display_name: 'Draft Owner' },
    memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
      { workspace_id: 'smart_home', name: 'Smart Home', role: 'owner_admin' },
    ],
  },
  workspaceId,
  selectWorkspace: () => {}, token: async () => 'test-token', login: async () => {}, logout: async () => {},
  invalidate: () => {}, loading: false, error: '',
});

const serverSettings = (workspaceId: string, version = 1, phone = '0400000000', tagline = 'Original tagline', preset: 'dark_company' | 'light_neutral' = 'dark_company') => ({
  workspace_id: workspaceId, version, trading_name: `${workspaceId} Trading`, contact_phone: phone,
  contact_email: 'ops@example.invalid', operational_address: '1 Test Street', operating_hours: 'Mon-Fri',
  tagline, preferred_preset: preset, accent_color: '#123456', contract_threshold_cents: 50000,
});

const providerSettings = (workspaceId = 'solarcell', version = 1) => ({
  workspace_id: workspaceId, sender_name: 'CABMS', sender_email: null, reply_to_email: null,
  smtp_host: `${workspaceId}.smtp.example.invalid`, smtp_port: 587, smtp_username: 'mailer', smtp_use_tls: true,
  smtp_transport_mode: 'sandbox', has_smtp_secret: true, smtp_last_test_status: 'UNTESTED',
  smtp_last_test_at: null, smtp_last_test_message: null, myob_enabled: false, myob_environment: 'sandbox',
  myob_company_file_id: null, myob_company_file_name: null, myob_client_id: null, has_myob_secret: false,
  myob_connection_status: 'DISCONNECTED', myob_last_test_at: null, myob_last_test_message: null,
  calendar_provider: 'sandbox_local', primary_hub_calendar: null, fleet_calendar_name: null, fleet_calendar_id: null,
  holiday_region: 'brisbane', calendar_sync_status: 'UNCONFIGURED', calendar_last_test_at: null,
  calendar_last_test_message: null, version, updated_at: '2026-12-14T00:00:00.000Z',
});

test('settings draft discard is scoped and refuses to race a save', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const keys = ['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const root = createRoot(dom.window.document.getElementById('root')!);
  let resource!: SettingsResource;
  let resolvePatch: ((response: Response) => void) | undefined;
  const firstSession = makeSession('solarcell');
  const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
  try {
    setApiBase('http://localhost');
    setApiFetchHandler(async request => {
      const workspace = new URL(request.url).pathname.split('/').filter(Boolean).at(-2)!;
      if (request.method === 'PATCH') {
        return new Promise<Response>(resolve => { resolvePatch = resolve; });
      }
      return new Response(JSON.stringify(serverSettings(workspace)), { headers: { 'Content-Type': 'application/json', ETag: '"1"' } });
    });
    function Capture() { resource = useSettingsResource('settings'); return null; }
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: firstSession }, React.createElement(Capture))));
    await settle();
    await act(async () => resource.setField('contact_phone', 'solarcell draft'));
    const staleSolarcellDiscard = resource.discardDraft;

    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('smart_home') }, React.createElement(Capture))));
    await settle();
    await act(async () => resource.setField('contact_phone', 'smart home draft'));
    assert.equal(staleSolarcellDiscard(), false, 'a stale workspace action cannot discard the active workspace draft');
    assert.equal(resource.draft.contact_phone, 'smart home draft');

    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: firstSession }, React.createElement(Capture))));
    assert.equal(resource.draft.contact_phone, 'solarcell draft', 'switching back retains the original workspace draft');
    let saving!: Promise<void>;
    await act(async () => { saving = resource.save(); await Promise.resolve(); });
    assert.equal(resource.saving, true);
    assert.equal(resource.discardDraft(), false, 'discard is refused while the save is in flight');
    assert.equal(resource.draft.contact_phone, 'solarcell draft');
    assert.ok(resolvePatch);
    await act(async () => resolvePatch!(new Response(JSON.stringify(serverSettings('solarcell', 2, 'solarcell draft')), { headers: { 'Content-Type': 'application/json', ETag: '"2"' } })));
    await saving;
    assert.equal(resource.row?.version, 2);
    assert.deepEqual(resource.draft, {});
  } finally {
    await act(async () => root.unmount()); resetApiFetchHandler(); resetApiBase();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; }
    dom.window.close();
  }
});

test('workspace and provider forms confirm local-only discard; uncertain provider saves require reload first', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const root = createRoot(dom.window.document.getElementById('root')!);
  const originalFetch = globalThis.fetch;
  const patchRequests: Array<{ url: string; body: Record<string, unknown>; ifMatch: string | null }> = [];
  let providerPatchMode: 'success' | 'uncertain' = 'success';
  let workspaceConflict = false;
  let workspaceVersion = 1;
  let workspacePhoneValue = '0400000000';
  let workspaceTaglineValue = 'Original tagline';
  let workspacePresetValue: 'dark_company' | 'light_neutral' = 'dark_company';
  let workspaceThresholdValue = 50000;
  const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); };
  try {
    setApiBase('http://localhost');
    setApiFetchHandler(async request => {
      const workspace = new URL(request.url).pathname.split('/').filter(Boolean).at(-2)!;
      if (request.method === 'PATCH') {
        if (workspaceConflict) return new Response('', { status: 412 });
        return new Response(JSON.stringify({ ...serverSettings(workspace, 2), ...JSON.parse(await request.text()) }), { headers: { 'Content-Type': 'application/json', ETag: '"2"' } });
      }
      return new Response(JSON.stringify({ ...serverSettings(workspace, workspaceVersion, workspacePhoneValue, workspaceTaglineValue, workspacePresetValue), contract_threshold_cents: workspaceThresholdValue }), { headers: { 'Content-Type': 'application/json', ETag: `"${workspaceVersion}"` } });
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      if (url.pathname.endsWith('/provider-settings/audit')) return new Response(JSON.stringify({ events: [] }), { headers: { 'Content-Type': 'application/json' } });
      if (url.pathname.endsWith('/provider-settings') && request.method === 'GET') {
        const workspace = url.pathname.split('/').filter(Boolean).at(-2)!;
        return new Response(JSON.stringify(providerSettings(workspace)), { headers: { 'Content-Type': 'application/json', ETag: '"1"' } });
      }
      if (url.pathname.endsWith('/provider-settings') && request.method === 'PATCH') {
        const body = await request.json() as Record<string, unknown>;
        patchRequests.push({ url: url.pathname, body, ifMatch: request.headers.get('If-Match') });
        if (providerPatchMode === 'uncertain') throw new Error('connection lost after request');
        return new Response(JSON.stringify({ ...providerSettings('solarcell', 2), ...body, has_smtp_secret: true }), { headers: { 'Content-Type': 'application/json', ETag: '"2"' } });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    let session = makeSession('solarcell');
    const render = async () => act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(WorkspaceSettingsView)))));
    await render();
    await settle();

    const phone = dom.window.document.querySelector<HTMLInputElement>('#ws-phone')!;
    await act(async () => {
      const props = (phone as any)[Object.keys(phone).find(key => key.startsWith('__reactProps$'))!];
      props.onChange({ target: { value: 'unsaved phone' } });
    });
    const workspaceDiscard = dom.window.document.querySelector<HTMLButtonElement>('[data-testid="discard-workspace-draft"]')!;
    await act(async () => workspaceDiscard.click());
    const workspaceDialog = dom.window.document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    assert.ok(workspaceDialog);
    assert.match(workspaceDialog.textContent || '', /does not undo or roll back/);
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')!.click());
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#ws-phone')!.value, '0400000000');
    assert.equal(patchRequests.length, 0, 'discarding workspace edits sends no API request');

    const workspacePhone = dom.window.document.querySelector<HTMLInputElement>('#ws-phone')!;
    const workspacePhoneProps = (workspacePhone as any)[Object.keys(workspacePhone).find(key => key.startsWith('__reactProps$'))!];
    await act(async () => workspacePhoneProps.onChange({ target: { value: 'retained after conflict' } }));
    const tagline = dom.window.document.querySelector<HTMLInputElement>('#ws-tagline')!;
    const taglineProps = (tagline as any)[Object.keys(tagline).find(key => key.startsWith('__reactProps$'))!];
    await act(async () => taglineProps.onChange({ target: { value: 'local tagline draft' } }));
    const preset = dom.window.document.querySelector<HTMLSelectElement>('#ws-preset')!;
    const presetProps = (preset as any)[Object.keys(preset).find(key => key.startsWith('__reactProps$'))!];
    await act(async () => presetProps.onChange({ target: { value: 'light_neutral' } }));
    const threshold = dom.window.document.querySelector<HTMLInputElement>('input[type="number"]')!;
    const thresholdProps = (threshold as any)[Object.keys(threshold).find(key => key.startsWith('__reactProps$'))!];
    await act(async () => thresholdProps.onChange({ target: { value: '60000', valueAsNumber: 60000 } }));
    workspaceConflict = true;
    await act(async () => dom.window.document.querySelector<HTMLFormElement>('form.cabms-card')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    await settle();
    const reloadWorkspace = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('form.cabms-card button[type="button"]')).find(button => /Review latest server values/.test(button.textContent || ''));
    assert.ok(reloadWorkspace, '412 exposes an explicit latest-settings reload action');
    assert.match(dom.window.document.querySelector('form.cabms-card')?.textContent || '', /Review the latest version before saving/);
    workspaceVersion = 2;
    workspacePhoneValue = '0411111111';
    workspaceTaglineValue = 'Latest server tagline';
    workspacePresetValue = 'dark_company';
    workspaceThresholdValue = 72000;
    workspaceConflict = false;
    await act(async () => reloadWorkspace.click());
    await settle();
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#ws-phone')!.value, 'retained after conflict', 'reload preserves the local edit for deliberate comparison');
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#ws-tagline')!.value, 'local tagline draft', 'reload retains a local text-field edit');
    assert.equal(dom.window.document.querySelector<HTMLSelectElement>('#ws-preset')!.value, 'light_neutral', 'reload retains a local preset edit');
    assert.equal(threshold.value, '60000', 'reload retains the local numeric threshold draft');
    assert.match(dom.window.document.querySelector('[aria-label="Latest server contract threshold"]')?.textContent || '', /720\.00 AUD/, 'latest numeric threshold is shown distinctly from its retained draft');
    const comparisons = dom.window.document.querySelector('form.cabms-card details');
    assert.ok(comparisons, 'the shared feedback comparison is shown without adding duplicate controls');
    assert.match(comparisons.textContent || '', /Operational phone[\s\S]*0411111111/, 'latest server phone is distinguishable from the retained draft');
    assert.match(comparisons.textContent || '', /Tagline[\s\S]*Latest server tagline/, 'latest server text field is distinguishable from the retained draft');
    assert.match(comparisons.textContent || '', /Appearance preset[\s\S]*dark_company/, 'latest server preset is distinguishable from the retained draft');
    assert.doesNotMatch(dom.window.document.querySelector('form.cabms-card')?.textContent || '', /Review the latest version before saving/, 'successful review reload clears the conflict gate');

    const providerHost = dom.window.document.querySelector<HTMLInputElement>('#provider-smtp-host')!;
    const hostProps = (providerHost as any)[Object.keys(providerHost).find(key => key.startsWith('__reactProps$'))!];
    await act(async () => hostProps.onChange({ target: { value: 'draft.smtp.example.invalid' } }));
    assert.equal(dom.window.document.querySelector('#provider-smtp-secret'), null, 'SMTP password is not editable in workspace settings');
    assert.match(dom.window.document.querySelector('[data-testid="smtp-worker-secret-note"]')!.textContent || '', /Worker environment/);
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-testid="reset-provider-draft"]')!.click());
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')!.click());
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#provider-smtp-host')!.value, 'solarcell.smtp.example.invalid');
    assert.match(dom.window.document.querySelector('[data-testid="smtp-worker-secret-note"]')!.textContent || '', /Worker password is configured/);
    assert.equal(patchRequests.length, 0, 'resetting provider drafts sends no API request or secret clear');

    await act(async () => hostProps.onChange({ target: { value: 'uncertain.smtp.example.invalid' } }));
    providerPatchMode = 'uncertain';
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-testid="save-providers-btn"]')!.click());
    await settle();
    assert.match(dom.window.document.querySelector('[data-testid="provider-save-uncertain"]')!.textContent || '', /may have reached the server/);
    assert.match(dom.window.document.querySelector('[data-testid="provider-settings-form"] [role="status"]')!.textContent || '', /Save outcome is uncertain/);
    assert.equal(dom.window.document.querySelector<HTMLButtonElement>('[data-testid="reset-provider-draft"]')!.disabled, true);
    assert.equal(patchRequests.length, 1);
    assert.equal(patchRequests[0].ifMatch, '"1"');
    assert.equal(patchRequests[0].body.smtp_secret, undefined, 'SMTP password is never included in provider-settings requests');
    assert.equal(patchRequests[0].body.smtp_host, 'uncertain.smtp.example.invalid');
    session = makeSession('smart_home');
    await render();
    await settle();
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#provider-smtp-host')!.value, 'smart_home.smtp.example.invalid');
    assert.equal(dom.window.document.querySelector('[data-testid="provider-save-uncertain"]'), null, 'Solarcell uncertain-save state is not exposed in Smart Home');
    session = makeSession('solarcell');
    await render();
    await settle();
    assert.equal(dom.window.document.querySelector<HTMLInputElement>('#provider-smtp-host')!.value, 'uncertain.smtp.example.invalid', 'Solarcell unsaved payload is preserved');
    assert.match(dom.window.document.querySelector('[data-testid="provider-save-uncertain"]')!.textContent || '', /may have reached the server/, 'Solarcell uncertainty is restored');
    assert.equal(dom.window.document.querySelector<HTMLButtonElement>('[data-testid="reset-provider-draft"]')!.disabled, true);
    providerPatchMode = 'success';
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-testid="reload-provider-settings"]')!.click());
    await settle();
    assert.equal(dom.window.document.querySelector<HTMLButtonElement>('[data-testid="reset-provider-draft"]')!.disabled, false);
    assert.match(dom.window.document.querySelector('[data-testid="provider-settings-form"] [role="status"]')!.textContent || '', /local edits remain unsaved/);
  } finally {
    globalThis.fetch = originalFetch; resetApiFetchHandler(); resetApiBase();
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; }
    dom.window.close();
  }
});
