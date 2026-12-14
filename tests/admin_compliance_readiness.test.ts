import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { DocumentTypeCatalog } from '../src/components/DocumentTypeCatalog.tsx';
import { CatalogPolicyEditor } from '../src/components/CatalogPolicyEditor.tsx';
import { resetApiFetchHandler, setApiFetchHandler } from '../src/services/g01Client.ts';

function makeSession(workspaceId: 'solarcell' | 'smart_home'): Session {
  return { profile: { user: { id: 'operator', email: 'operator@example.invalid', display_name: null }, memberships: [{ workspace_id: workspaceId, role: 'owner_admin', name: workspaceId }] }, loading: false, error: '', login: async () => {}, logout: async () => {}, token: async () => 'synthetic-token', workspaceId, selectWorkspace: () => {}, invalidate: () => {} };
}
function mountDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const previous = new Map(['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT']) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  return { dom, root: createRoot(dom.window.document.getElementById('root')!), container: dom.window.document.getElementById('root')!, restore: () => { dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; } } };
}

test('document type catalog discards an old workspace response after a workspace switch', async () => {
  const ui = mountDom();
  let release!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  let heldOnce = false;
  setApiFetchHandler(async request => {
    const workspace = new URL(request.url).pathname.split('/')[4];
    if (workspace === 'solarcell' && !heldOnce) { heldOnce = true; return held; }
    return Response.json([{ id: `${workspace}-type`, code: 'TEST', title: `${workspace} type`, status: 'PUBLISHED' }]);
  });
  try {
    await act(async () => { ui.root.render(React.createElement(SessionContext.Provider, { value: makeSession('solarcell') }, React.createElement(DocumentTypeCatalog))); });
    await act(async () => { ui.root.render(React.createElement(SessionContext.Provider, { value: makeSession('smart_home') }, React.createElement(DocumentTypeCatalog))); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(ui.container.textContent || '', /smart_home type/);
    release(Response.json([{ id: 'solar-type', code: 'TEST', title: 'stale Solarcell type', status: 'PUBLISHED' }]));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(ui.container.textContent || '', /smart_home type/);
    assert.doesNotMatch(ui.container.textContent || '', /stale Solarcell type/);
  } finally { release(Response.json([])); await act(async () => ui.root.unmount()); resetApiFetchHandler(); ui.restore(); }
});

test('catalog policy editor treats an absent exact code as conditional when predecessor mapping details are unavailable', async () => {
  const ui = mountDom();
  setApiFetchHandler(async () => Response.json([{ id: 'form-jsa', title: 'Job Safety Assessment', code: 'JSA', brand_id: 'solarcell', published_revision_id: 'rev-jsa' }]));
  const jobType = { id: 'jt-install', name: 'Solar Install', brandId: 'solarcell', formsRequired: ['JSA', 'TCA1'], catalogForms: [{ revision_id: 'rev-map-001', title: 'Mapped predecessor form', code: 'MAP-001', required: 1 }], directToInvoice: false, completionRule: 'ALL_FORMS', status: 'ACTIVE', activeStatus: 'PUBLISHED' } as any;
  try {
    await act(async () => { ui.root.render(React.createElement(SessionContext.Provider, { value: makeSession('solarcell') }, React.createElement(CatalogPolicyEditor, { jobType, close: () => {} }))); await new Promise(resolve => setTimeout(resolve, 0)); });
    const guidance = ui.container.querySelector('[role="status"]')?.textContent || '';
    assert.match(guidance, /TCA1/);
    assert.match(guidance, /may already have a valid approved predecessor mapping/);
    assert.match(guidance, /If review or approval reports LEGACY_MAPPING_REQUIRED/);
    assert.doesNotMatch(guidance, /server will keep approval blocked/);
    assert.match(ui.container.textContent || '', /Existing legacy requirements: JSA, TCA1/);
  } finally { await act(async () => ui.root.unmount()); resetApiFetchHandler(); ui.restore(); }
});
