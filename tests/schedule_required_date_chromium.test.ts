import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

test('persistent Schedule validates a cleared visit date in local Chromium', { timeout: 90000 }, async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'cabms-schedule-date-vite-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server = await createServer({
      configFile: false,
      envDir: false,
      root,
      cacheDir,
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [react()],
      resolve: { alias: { '@': root } },
      server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, watch: null },
    });
    await server.listen();
    const scanProcessing = server.environments.client.depsOptimizer?.scanProcessing;
    if (scanProcessing) await scanProcessing;
    const address = server.httpServer?.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch(process.env.CABMS_CHROME_PATH ? { headless: true, executablePath: process.env.CABMS_CHROME_PATH } : { headless: true, channel: 'chrome' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    let writes = 0;
    const start = new Date();
    const startsAt = start.toISOString();
    const fixtureDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(startsAt));
    const job = {
      id: 'SYN-JOB-1', workspace_id: 'solarcell', title: 'Synthetic browser fixture', status: 'OPEN', version: 1,
      workflow_kind: 'TYPED', policy_id: null, assignee_id: 'SYN-TECH-1', technician: 'Synthetic Technician',
      photo_cap: 0, photo_count: 0,
    };
    await page.route('**/api/v1/workspaces/solarcell/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.endsWith('/visits') && request.method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{
          visit_id: 'SYN-VISIT-1', version: 1, job_id: job.id, technician_id: 'SYN-TECH-1', starts_at: startsAt,
          duration_minutes: 60, status: 'SCHEDULED', reason: '', title: job.title, technician: 'Synthetic Technician', job_status: 'OPEN',
        }]) });
      } else if (url.pathname.endsWith('/compliance-jobs') && !url.searchParams.has('view')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobs: [job], after: null }) });
      } else if (url.pathname.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'technicians') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'SYN-TECH-1', display_name: 'Synthetic Technician' }]) });
      } else if (url.pathname.endsWith('/calendar-config')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mapped: false, provider: null, enabled: false, syncEnabled: false, liveEnabled: false, writesEnabled: false, calendarId: null }) });
      } else {
        if (request.method() !== 'GET') writes++;
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ detail: 'Unexpected synthetic browser fixture request' }) });
      }
    });

    await page.goto(`${origin}/`);
    await page.evaluate(async () => {
      (window as unknown as { __name?: (fn: unknown) => unknown }).__name ??= fn => fn;
      const browserImport = new Function('path', 'return import(path)') as (path: string) => Promise<any>;
      const { React, createRoot } = await browserImport('/tests/support/browserReactRuntime.ts');
      const { SessionContext } = await browserImport('/src/context/G01Session.tsx');
      const { ScheduleView } = await browserImport('/src/views/ScheduleView.tsx');
      const R = React.default ?? React;
      const host = document.createElement('main');
      host.id = 'schedule-browser-fixture';
      document.body.append(host);
      const root = createRoot(host);
      const session = {
        profile: { user: { id: 'SYN-USER-1', email: 'synthetic@example.invalid', display_name: 'Synthetic Reviewer' }, memberships: [{ workspace_id: 'solarcell', name: 'Synthetic Workspace', role: 'office_staff' }] },
        workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'synthetic-local-token',
        login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
      };
      root.render(R.createElement(SessionContext.Provider, { value: session }, R.createElement(ScheduleView)));
      (window as any).__unmountSchedule = () => root.unmount();
    });

    await page.getByRole('heading', { name: 'Schedule' }).waitFor();
    await page.getByRole('heading', { name: 'CABMS Visits' }).waitFor();
    const calendarDate = page.locator('#schedule-calendar-date');
    await page.getByRole('button', { name: 'Choose calendar date' }).click();
    await page.locator(`[data-date="${fixtureDay}"]`).click();
    await page.getByText('Synthetic browser fixture', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Choose calendar date' }).click();
    const year = page.getByRole('spinbutton', { name: 'Jump to year' });
    await year.focus();
    await year.press('Control+A');
    for (const digit of '2034') await page.keyboard.press(digit);
    await page.keyboard.press('Enter');
    assert.match(await page.getByRole('grid').getAttribute('aria-label') ?? '', /2034$/, 'sequential keyboard entry commits the year in Schedule');
    await year.fill('10000');
    await year.blur();
    assert.match(await page.getByRole('grid').getAttribute('aria-label') ?? '', /2034$/, 'out-of-range year draft does not replace the committed calendar year');
    await year.focus();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Reschedule', exact: true }).click();
    const visitDate = page.locator('#visit-date');
    await page.getByRole('button', { name: 'Choose visit date' }).click();
    await page.getByRole('button', { name: 'Clear date' }).click();
    await page.getByRole('button', { name: 'Save visit' }).click();
    await page.getByRole('alert').filter({ hasText: 'Choose a valid visit date and time before saving.' }).waitFor();
    assert.equal(writes, 0, 'invalid empty date prevents any write request');
    assert.equal(await visitDate.inputValue(), '', 'cleared visit date remains empty after rejected save');

    await page.getByRole('button', { name: 'Discard changes' }).click();
    await page.getByRole('button', { name: 'Reschedule', exact: true }).click();
    assert.equal(await page.getByRole('alert').count(), 0, 'reopening the real Schedule editor does not retain stale date validation');
    await page.getByRole('button', { name: 'Choose visit date' }).click();
    await page.getByRole('button', { name: 'Next month' }).click();
    assert.match(await page.getByRole('grid').getAttribute('aria-label') ?? '', /\d{4}$/, 'bounded calendar can roll forward a month');

    await page.evaluate(() => (window as any).__unmountSchedule());
    await context.close();
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    }
  }
});
