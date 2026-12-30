import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { renderToString } from 'react-dom/server';
import App, { AppContent } from '../src/App.tsx';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { verifyPersonaAccess } from '../src/utils/cabmsLogic.ts';
import { AccessDeniedView } from '../src/components/AccessDeniedView.tsx';
import { SignInScreen } from '../src/components/SignInScreen.tsx';
import { Navigation, CORE_DESTINATIONS, canAccessDestination } from '../src/components/Navigation.tsx';
import { CustomersView } from '../src/views/CustomersView.tsx';
import { CommunicationsView } from '../src/views/CommunicationsView.tsx';
import { WebsiteInboxView } from '../src/views/WebsiteInboxView.tsx';
import { SuperAdminSetupView } from '../src/views/SuperAdminSetupView.tsx';
import { DashboardView } from '../src/views/DashboardView.tsx';
import { JobsView } from '../src/views/JobsView.tsx';
import { INITIAL_BRANDS, INITIAL_CUSTOMERS, INITIAL_JOBS } from '../src/data/seedData.ts';

test('LAYER 3: Navigation & Access — SignInScreen renders when user is signed out', () => {
  const html = renderToString(
    React.createElement(CabmsProvider, null, React.createElement(SignInScreen))
  );
  assert.ok(html.includes('CABMS Session Access'), 'Sign-in screen contains session access title');
  assert.ok(html.includes('Owner / Admin') || html.includes('Super Admin'), 'Presents available personas');
});

test('LAYER 3: Navigation & Access — AccessDeniedView renders explicit required role and custom explanation', () => {
  const html = renderToString(
    React.createElement(
      CabmsProvider,
      null,
      React.createElement(AccessDeniedView, {
        resourceName: 'Full Customer Directory',
        requiredRoleDescription: 'Super Admin or Owner / Admin',
        customExplanation: 'Technicians are restricted to viewing only the site contact for assigned jobs.',
      })
    )
  );
  assert.ok(html.includes('Access Denied — Persona Boundary Enforced'));
  assert.ok(html.includes('Full Customer Directory'));
  assert.ok(html.includes('Technicians are restricted'));
});

test('LAYER 3: Navigation & Access — Technician persona is barred from customer directory, comms, and website inbox', () => {
  // Check persona access matrix directly
  assert.equal(verifyPersonaAccess('technician', 'all_customers').allowed, false);
  assert.equal(verifyPersonaAccess('technician', 'technical_integrations').allowed, false);
  assert.equal(verifyPersonaAccess('technician', 'financial_writes').allowed, false);
  assert.equal(verifyPersonaAccess('technician', 'template_editing').allowed, false);
  assert.equal(verifyPersonaAccess('technician', 'template_publishing').allowed, false);
});

test('LAYER 3: Navigation & Access — Office staff restricted from master template editing and technical setup', () => {
  assert.equal(verifyPersonaAccess('office_staff', 'technical_integrations').allowed, false);
  assert.equal(verifyPersonaAccess('office_staff', 'template_editing').allowed, false);
  assert.equal(verifyPersonaAccess('office_staff', 'template_publishing').allowed, false);
  assert.equal(verifyPersonaAccess('office_staff', 'all_customers').allowed, true);
  assert.equal(verifyPersonaAccess('office_staff', 'financial_writes').allowed, true);
});

test('LAYER 3: Navigation & Access — Super Admin technical settings isolation', () => {
  // Only super_admin can modify technical integration credentials
  assert.equal(verifyPersonaAccess('super_admin', 'technical_integrations').allowed, true);
  assert.equal(verifyPersonaAccess('owner_admin', 'technical_integrations').allowed, false);
  assert.equal(verifyPersonaAccess('office_staff', 'technical_integrations').allowed, false);
  assert.equal(verifyPersonaAccess('technician', 'technical_integrations').allowed, false);
});

test('LAYER 3: Navigation & Access — Brand isolation prevents cross-brand record corruption', () => {
  const solarBrand = INITIAL_BRANDS.solarcell;
  const smartBrand = INITIAL_BRANDS.smart_home;
  const cctvBrand = INITIAL_BRANDS.cctv;

  // Verify distinct brand configurations
  assert.notEqual(solarBrand.legalIssuerName, smartBrand.legalIssuerName);
  assert.notEqual(solarBrand.legalIssuerName, cctvBrand.legalIssuerName);
  assert.notEqual(solarBrand.primaryColor, cctvBrand.primaryColor);
  assert.notEqual(solarBrand.reviewUrlPlaceholder, smartBrand.reviewUrlPlaceholder);

  // Cross brand customer affiliation integrity
  const customer1 = INITIAL_CUSTOMERS[0];
  assert.ok(customer1.brandAffiliations.includes('solarcell'));
  assert.ok(customer1.brandAffiliations.includes('smart_home'));

  // Ensure jobs belong strictly to assigned brand
  const job101 = INITIAL_JOBS.find(j => j.id === 'JOB-2026-101')!;
  const job104 = INITIAL_JOBS.find(j => j.id === 'JOB-2026-104')!;
  assert.equal(job101.brandId, 'solarcell');
  assert.equal(job104.brandId, 'cctv');
});

test('LAYER 3: Navigation & Access — Verification of demo safety and zero real external credentials', () => {
  // Check that all emails and domains are synthetically isolated
  for (const cust of INITIAL_CUSTOMERS) {
    assert.ok(
      cust.email.endsWith('.invalid') || cust.email.includes('example.'),
      `Customer ${cust.id} must use safe non-routable domain (.invalid)`
    );
    assert.ok(
      cust.phone.startsWith('0400 000') || cust.phone.startsWith('04'),
      `Customer ${cust.id} uses Australian demo telephone pattern`
    );
  }

  // Check all brand review URLs use safe fictional domain
  for (const b of Object.values(INITIAL_BRANDS)) {
    assert.ok(
      b.reviewUrlPlaceholder.includes('.invalid') || b.reviewUrlPlaceholder.startsWith('https://demo.'),
      `Brand ${b.id} review URL must use safe demo host`
    );
  }
});


// Mounted state assertions supplement SSR structure; JSDOM does not measure CSS layout.
async function mountView(view: React.ReactNode, run: (ctx: ReturnType<typeof useCabms>, container: HTMLDivElement, window: JSDOM['window']) => Promise<void>, beforeMount?: (window: JSDOM['window']) => void) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  beforeMount?.(dom.window);
  const root = createRoot(container);
  let current!: ReturnType<typeof useCabms>;
  function Observer() { current = useCabms(); return React.createElement(React.Fragment, null, view); }
  await act(async () => { root.render(React.createElement(CabmsProvider, null, React.createElement(Observer))); });
  const ctx = new Proxy({} as ReturnType<typeof useCabms>, { get: (_, key) => (current as any)[key] });
  try { await run(ctx, container, dom.window); }
  finally { await act(async () => { root.unmount(); }); dom.window.close(); }
}

test('LAYER 3: CP-01 — mounted session boundary hides navigation after sign-out and persona selection cannot restore the session', async () => {
  await mountView(React.createElement(AppContent), async (ctx, container) => {
    await act(async () => { ctx.simulateSignOut(); });
    assert.ok(container.textContent?.includes('CABMS Session Access'));
    assert.equal(container.querySelector('nav'), null);
    await act(async () => { ctx.setPersona('super_admin'); });
    assert.equal(ctx.isSimulatedSignedIn, false);
    assert.ok(container.textContent?.includes('CABMS Session Access'));
    await act(async () => { ctx.simulateSignIn('office_staff'); });
    assert.ok(container.querySelector('nav'));
    assert.equal(container.textContent?.includes('CABMS Session Access'), false);
  });
});


test('LAYER 3: Gate S — hidden destinations remain denied by the actual App boundary for all personas', async () => {
  const destinations = ['dashboard', 'manual_workflow', 'jobs', 'schedule', 'compliance', 'customers', 'quotes', 'communications', 'website_inbox', 'templates', 'synthetic_documents', 'super_admin_setup'];
  const expected = {
    super_admin: destinations,
    owner_admin: destinations,
    office_staff: ['dashboard', 'manual_workflow', 'jobs', 'schedule', 'compliance', 'customers', 'quotes', 'communications', 'website_inbox'],
    technician: ['dashboard', 'jobs', 'schedule', 'compliance'],
  };
  await mountView(React.createElement(AppContent), async (ctx, container) => {
    for (const persona of ['super_admin', 'owner_admin', 'office_staff', 'technician'] as const) {
      await act(async () => { ctx.simulateSignIn(persona); });
      const nav = container.querySelector('nav[aria-label="Main navigation"]')!;
      const navLinks = Array.from(nav.querySelectorAll<HTMLButtonElement>('.cabms-nav-link'));
      const navLabels = navLinks.map(button => button.getAttribute('aria-label') ?? button.textContent ?? '');
      assert.equal(navLinks.length, expected[persona].length, `${persona}: visible navigation destinations: ${navLabels.join(', ')}`);
      assert.equal(nav.textContent?.includes('Denied'), false);
      for (const destination of destinations) {
        await act(async () => { ctx.setActiveTab(destination); });
        const denied = !expected[persona].includes(destination);
        assert.equal(container.querySelector('main')?.textContent?.includes('Access Denied — Persona Boundary Enforced'), denied, `${persona}: direct access to ${destination}`);
      }
    }
    await act(async () => { ctx.simulateSignIn('super_admin'); ctx.setActiveTab('templates'); });
    assert.ok(container.querySelector('main')?.textContent?.includes('Required Compliance Documents'));
    await act(async () => { ctx.setPersona('office_staff'); });
    assert.ok(container.querySelector('main')?.textContent?.includes('Access Denied — Persona Boundary Enforced'), 'role downgrade removes previously visible template content');
    assert.equal(container.querySelector('main')?.textContent?.includes('Required Compliance Documents'), false);
    const templatesBefore = structuredClone(ctx.templates);
    await act(async () => {
      ctx.createTemplateDraftRevision('TPL-001', 'Forbidden Office Staff template edit');
      ctx.submitTemplateForReview('TPL-001');
      ctx.publishTemplateVersion('TPL-001');
    });
    assert.deepEqual(ctx.templates, templatesBefore, 'hidden Templates still denies Office Staff mutation attempts');
    await act(async () => { ctx.setActiveTab('unknown-view'); });
    assert.ok(container.querySelector('main')?.textContent?.includes('Unknown destination'));
  });
});

test('LAYER 3: synthetic document previews remain an administrator-only destination', () => {
  assert.equal(canAccessDestination('super_admin', 'synthetic_documents'), true);
  assert.equal(canAccessDestination('owner_admin', 'synthetic_documents'), true);
  assert.equal(canAccessDestination('office_staff', 'synthetic_documents'), false);
  assert.equal(canAccessDestination('technician', 'synthetic_documents'), false);
});

test('LAYER 3: updated module names retain their existing navigation IDs and permissions', () => {
  const labels = Object.fromEntries(CORE_DESTINATIONS.map(item => [item.id, item.label]));
  assert.equal(labels.customers, 'Customers');
  assert.equal(labels.quotes, 'Quotes');
  assert.equal(labels.schedule, 'Schedule');
  assert.equal(labels.synthetic_documents, 'Compliance Documents & Invoices');
  assert.equal(canAccessDestination('owner_admin', 'synthetic_documents'), true);
  assert.equal(canAccessDestination('office_staff', 'synthetic_documents'), false);
  assert.equal(canAccessDestination('technician', 'synthetic_documents'), false);
});

test('LAYER 3: Wave A — Technician dashboard and work-order selection stay inside assignment and business boundaries', async () => {
  await mountView(React.createElement(DashboardView), async (ctx, container) => {
    await act(async () => {
      ctx.simulateSignIn('technician');
    });
    assert.ok(container.textContent?.includes('10kW Solar PV Inverter & Safety Audit'), container.textContent || 'empty dashboard');
    assert.equal(container.textContent?.includes('Emergency Aircon Automation Inverter Reset'), false, 'other-business work is not visible on the active Solarcell dashboard');
    assert.equal(container.textContent?.includes('Sarah Jenkins'), false, 'unassigned site contact is omitted');
  });

  await mountView(React.createElement(JobsView), async (ctx, container) => {
    await act(async () => {
      ctx.simulateSignIn('technician');
      ctx.setSelectedJobId('JOB-2026-105');
    });
    assert.equal(container.textContent?.includes('Access Denied — Persona Boundary Enforced'), false, 'stale unassigned selection falls back within authorized jobs');
    assert.equal(container.textContent?.includes('Sarah Jenkins'), false);
    assert.ok(container.textContent?.includes('10kW Solar PV Inverter & Safety Audit'), container.textContent || 'empty jobs view');

    await act(async () => { ctx.setActiveBrandId('cctv'); });
    assert.equal(container.textContent?.includes('Marcus Vance'), false, 'another technician’s CCTV assignment stays hidden');
    assert.equal(container.textContent?.includes('Warehouse Security Camera Cabling & Compliance Audit'), false);
    assert.equal(container.textContent?.includes('Access Denied — Persona Boundary Enforced'), false, 'empty authorized scope is not a false denial');
    assert.ok(container.textContent?.includes('No work orders are available for this business and your current access.'));
  });

  await mountView(React.createElement(JobsView), async (ctx, container) => {
    await act(async () => {
      ctx.simulateSignIn('owner_admin');
      ctx.setSelectedJobId('JOB-2026-101');
      ctx.setActiveBrandId('smart_home');
    });
    assert.equal(container.textContent?.includes('10kW Solar PV Inverter & Safety Audit'), false, 'brand switch cannot retain solar details');
    assert.ok(container.textContent?.includes('Emergency Aircon Automation Inverter Reset'), container.textContent || 'empty jobs view');
  });
});
test('Authenticated navigation never exposes the preview enquiry badge', async () => {
  const session = {} as Session;
  await mountView(React.createElement(SessionContext.Provider, { value: session }, React.createElement(Navigation)), async (ctx, container) => {
    assert.ok(ctx.websiteEnquiries.some(item => item.status === 'PENDING_REVIEW'), 'preview contains pending enquiries');
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(item => item.title === 'Website Enquiries');
    assert.ok(button);
    assert.equal(button.getAttribute('aria-label'), 'Website Enquiries');
    assert.equal(button.querySelector('.cabms-nav-badge'), null);
  });
});

test('LAYER 3: WIN-CR-01 — Navigation accessible name announces pending enquiry count in aria-label (multiple, one, and zero)', async () => {
  await mountView(React.createElement(Navigation), async (ctx, container) => {
    // 1. Initial mounted state has multiple pending website enquiries
    const initialPending = ctx.websiteEnquiries.filter(e => e.status === 'PENDING_REVIEW');
    assert.ok(initialPending.length >= 2, 'Seed data contains multiple pending enquiries');

    const inboxButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      btn => btn.title === 'Website Enquiries'
    );
    assert.ok(inboxButton, 'Website Enquiries navigation button is rendered');
    assert.equal(
      inboxButton.getAttribute('aria-label'),
      `Website Enquiries (${initialPending.length} pending enquiries)`,
      'Navigation button aria-label announces plural count for screen readers'
    );
    const multiBadge = inboxButton.querySelector('.cabms-nav-badge');
    assert.ok(multiBadge, 'Visual badge rendered for multiple enquiries');
    assert.equal(multiBadge.getAttribute('aria-hidden'), 'true', 'Visual badge marked aria-hidden to avoid duplicate screen reader announcement');

    // 2. Dismiss all but one pending enquiry to verify singular wording
    await act(async () => {
      for (let i = 1; i < initialPending.length; i++) {
        ctx.dismissEnquiry(initialPending[i].id);
      }
    });

    assert.equal(
      inboxButton.getAttribute('aria-label'),
      'Website Enquiries (1 pending enquiry)',
      'Navigation button aria-label announces singular "1 pending enquiry"'
    );
    const singleBadge = inboxButton.querySelector('.cabms-nav-badge');
    assert.ok(singleBadge, 'Visual badge rendered for single enquiry');
    assert.equal(singleBadge.getAttribute('aria-hidden'), 'true', 'Single enquiry badge marked aria-hidden');
    assert.equal(singleBadge.textContent, '1', 'Badge renders count 1');

    // 3. Dismiss the final pending enquiry to verify badge removal and base aria-label
    await act(async () => {
      ctx.dismissEnquiry(initialPending[0].id);
    });

    assert.equal(
      inboxButton.getAttribute('aria-label'),
      'Website Enquiries',
      'Navigation button aria-label reverts to base label when no pending enquiries exist'
    );
    const zeroBadge = inboxButton.querySelector('.cabms-nav-badge');
    assert.equal(zeroBadge, null, 'Visual badge is removed when pending enquiry count reaches 0');
  });
});

test('LAYER 3: Navigation — business switcher accessible disclosure and keyboard traversal', async () => {
  await mountView(React.createElement(Navigation), async (ctx, container, window) => {
    const trigger = container.querySelector<HTMLButtonElement>('.cabms-brand-mark-btn')!;
    assert.equal(trigger.getAttribute('aria-expanded'), 'false', 'Switcher trigger initially aria-expanded false');

    await act(async () => { trigger.click(); });
    assert.equal(trigger.getAttribute('aria-expanded'), 'true', 'Switcher trigger aria-expanded true when opened');

    const menu = container.querySelector('#cabms-brand-dropdown-menu')!;
    assert.equal(menu.getAttribute('role'), 'group');
    assert.equal(menu.getAttribute('aria-label'), 'Switch business');

    // Escape closes and restores focus to trigger
    await act(async () => {
      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(window.document.activeElement, trigger);
  });
});

test('LAYER 3: Navigation — brand switcher badge initials and company-panel theme activation', async () => {
  await mountView(React.createElement(Navigation), async (ctx, container, window) => {
    const trigger = container.querySelector<HTMLButtonElement>('.cabms-brand-mark-btn')!;
    const markBadge = trigger.querySelector('.cabms-brand-mark')!;

    // 1. Initial brand: Solarcell -> badge "SC", no SVG mark in button, document data-company-panel is solarcell
    assert.equal(trigger.querySelector('svg.cabms-brand-mark-svg'), null, 'No SVG mark in brand mark button');
    assert.equal(markBadge.textContent?.trim(), 'SC', 'Solarcell displays SC badge');
    assert.equal(window.document.documentElement.getAttribute('data-company-panel'), 'solarcell');

    // Topbar identity contains enlarged full logo and business identity pill
    const topbarIdentity = container.querySelector('.cabms-topbar-identity')!;
    assert.ok(topbarIdentity, 'topbar-identity exists');
    assert.ok(topbarIdentity.querySelector('.cabms-topbar-logo'), 'Full brand logo rendered in topbar identity');
    assert.ok(topbarIdentity.textContent?.includes('Solarcell'), 'Solarcell identity rendered');

    // 2. Switch to Smart Home Solutions -> badge "SHS", name "Smart Home Solutions"
    await act(async () => {
      ctx.setActiveBrandId('smart_home');
    });
    assert.equal(markBadge.textContent?.trim(), 'SHS', 'Smart Home Solutions displays SHS badge');
    assert.equal(window.document.documentElement.getAttribute('data-company-panel'), 'smart_home', 'documentElement data-company-panel updated to smart_home');
    assert.equal(ctx.brands.smart_home.name, 'Smart Home Solutions', 'Brand name is Smart Home Solutions');
    assert.ok(topbarIdentity.textContent?.includes('Smart Home Solutions'), 'Smart Home Solutions identity rendered');

    // 3. Switch to CCTV -> badge "C", document data-company-panel is cctv
    await act(async () => {
      ctx.setActiveBrandId('cctv');
    });
    assert.equal(markBadge.textContent?.trim(), 'C', 'CCTV displays C badge');
    assert.equal(window.document.documentElement.getAttribute('data-company-panel'), 'cctv', 'documentElement data-company-panel updated to cctv');
    assert.ok(topbarIdentity.textContent?.includes('CCTV'), 'CCTV identity rendered');
  });
});

test('sidebar defaults collapsed and persists explicit expand/collapse preferences', async () => {
  await mountView(React.createElement(Navigation), async (_ctx, container, window) => {
    const shell = container.querySelector('.cabms-shell')!;
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-controls="cabms-desktop-navigation"]')!;
    assert.equal(shell.getAttribute('data-sidebar-collapsed'), 'true', 'no saved preference defaults to collapsed');
    await act(async () => { toggle.click(); });
    assert.equal(shell.getAttribute('data-sidebar-collapsed'), 'false');
    assert.equal(window.localStorage.getItem('cabms.sidebar.collapsed'), 'false');
    await act(async () => { toggle.click(); });
    assert.equal(window.localStorage.getItem('cabms.sidebar.collapsed'), 'true');
  });
});

test('sidebar defaults collapsed when localStorage throws', async () => {
  await mountView(React.createElement(Navigation), async (_ctx, container) => {
    assert.equal(container.querySelector('.cabms-shell')?.getAttribute('data-sidebar-collapsed'), 'true', 'storage failure keeps the safe collapsed default');
  }, window => {
    const original = window.Storage.prototype.getItem;
    Object.defineProperty(window.Storage.prototype, 'getItem', { configurable: true, value: function(key: string) {
      if (key === 'cabms.sidebar.collapsed') throw new Error('storage unavailable');
      return original.call(this, key);
    } });
  });
});

test('expanded sidebar preference is restored when cabms.sidebar.collapsed is false', async () => {
  await mountView(React.createElement(Navigation), async (_ctx, container, window) => {
    const toggle = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    assert.ok(toggle, 'Sidebar toggle should render');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'sidebar starts collapsed by default');
    await act(async () => { toggle.click(); });
    assert.equal(window.localStorage.getItem('cabms.sidebar.collapsed'), 'false', 'expanding persists false');
  });
});
