import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

test('client review date picker and customer pagination in local Chromium', { timeout: 90000 }, async (t) => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'cabms-client-review-vite-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server = await createServer({
      configFile: false,
      envDir: false,
      root: path.resolve(import.meta.dirname, '..'),
      cacheDir,
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [react()],
      resolve: { alias: { '@': path.resolve(import.meta.dirname, '..') } },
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

    await page.goto(`${origin}/tests/support/wp03-browser.html?view=customers`);
    const today = '2024-03-15';
    const yesterday = '2024-03-14';
    await page.evaluate(async (todayIso) => {
      (window as unknown as { __name?: (fn: unknown) => unknown }).__name ??= fn => fn;
      const browserImport = new Function('path', 'return import(path)') as (path: string) => Promise<any>;
      const { React, createRoot } = await browserImport('/tests/support/browserReactRuntime.ts');
      const { DatePicker } = await browserImport('/src/components/DatePicker.tsx');
      const R = React.default ?? React;
      const host = document.createElement('section');
      host.id = 'client-review-date-fixture';
      document.body.append(host);
      const root = createRoot(host);
      let value = todayIso;
      let minimum: string | undefined = todayIso;
      let maximum: string | undefined = todayIso;
      const render = () => root.render(R.createElement(DatePicker, {
        id: 'review-date', label: 'Review date', value, allowClear: true,
        min: minimum, max: maximum,
        onChange: (next: string) => { value = next; render(); },
      }));
      (window as any).__setReviewBounds = (min?: string, max?: string) => { minimum = min; maximum = max; render(); };
      (window as any).__setReviewValue = (next: string) => { value = next; render(); };
      render();
    }, today);

    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const input = page.locator('#review-date');
      await input.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Review date calendar' });
      await dialog.waitFor();
      assert.equal(await dialog.getAttribute('role'), 'dialog');
      assert.equal(await page.locator(`[data-date="${yesterday}"]`).isDisabled(), true, 'dates before min are disabled');
      await page.keyboard.press('Tab');
      assert.equal(await dialog.isVisible(), true, 'Tab keeps the popup available while traversing its controls');
      assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.textContent?.trim()), 'Clear date', 'Tab moves actual focus to the next enabled action (Today is disabled for this fixed-date fixture)');
      await page.locator(`[data-date="${today}"]`).click();
      assert.equal(await input.inputValue(), `${today.slice(8, 10)}-${today.slice(5, 7)}-${today.slice(0, 4)}`);
      await page.getByRole('button', { name: 'Choose review date' }).click();
      await page.getByRole('button', { name: 'Clear date' }).click();
      assert.equal(await input.inputValue(), '');
    }
    await page.evaluate(() => (window as any).__setReviewBounds(undefined, undefined));
    const actualDateInput = page.locator('#review-date');
    await actualDateInput.focus();
    await page.keyboard.press('Enter');
    const yearInput = page.getByRole('spinbutton', { name: 'Jump to year' });
    await yearInput.focus();
    await yearInput.fill('2035');
    assert.equal(await yearInput.evaluate(element => element === document.activeElement), true, 'typing a year keeps actual browser focus on the year field');
    await page.keyboard.press('Enter');
    assert.match(await page.getByRole('grid').getAttribute('aria-label') ?? '', /2035$/, 'Enter commits typed year in the actual browser');
    const committedMonth = await page.getByRole('grid').getAttribute('aria-label');
    await yearInput.fill('10000');
    await yearInput.blur();
    assert.equal(await page.getByRole('grid').getAttribute('aria-label'), committedMonth, 'blur clamps an out-of-range year draft');
    await yearInput.focus();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Review date calendar' }).waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as any).__setReviewValue('2040-07-20'));
    await page.getByRole('button', { name: 'Choose review date' }).click();
    await page.getByRole('spinbutton', { name: 'Jump to year' }).waitFor();
    assert.equal(await page.getByRole('spinbutton', { name: 'Jump to year' }).inputValue(), '2040', 'reopening after a changed value refreshes the year input in Chromium');
    await page.keyboard.press('Escape');

    const requestedPages: string[] = [];
    await page.route('**/api/v1/workspaces/solarcell/customers**', async route => {
      const url = new URL(route.request().url());
      requestedPages.push(url.searchParams.get('page') ?? '1');
      const pageNumber = Number(url.searchParams.get('page') ?? 1);
      const customers = pageNumber === 1 ? [
        { id: 'SYN-C-1', workspace_id: 'solarcell', myob_customer_id: 'SYN-MYOB-1', name: 'Synthetic Customer One', contact_person: 'Fixture One', email: 'one@example.invalid', phone: '', billing_address: 'Synthetic address', brand_affiliations: ['solarcell'], sync_status: 'SYNCED', is_recoverable_draft: false, myob_sandbox_mode: true, sandbox_label: 'SANDBOX_SYNTHETIC', created_at: '2026-01-01' },
      ] : [
        { id: 'SYN-C-2', workspace_id: 'solarcell', myob_customer_id: 'SYN-MYOB-2', name: 'Synthetic Customer Two', contact_person: 'Fixture Two', email: 'two@example.invalid', phone: '', billing_address: 'Synthetic address', brand_affiliations: ['solarcell'], sync_status: 'SYNCED', is_recoverable_draft: false, myob_sandbox_mode: true, sandbox_label: 'SANDBOX_SYNTHETIC', created_at: '2026-01-02' },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ customers, pagination: { page: pageNumber, page_size: 10, total: 20, total_pages: 2 }, myob_connection: { mode: 'sandbox', is_sandbox: true } }) });
    });
    await page.reload();
    await page.getByText('Synthetic Customer One', { exact: true }).waitFor();
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.getByRole('button', { name: 'Page 2' }).click();
      await page.getByText('Synthetic Customer Two', { exact: true }).waitFor();
      assert.equal(requestedPages.at(-1), '2', `server request uses page two at ${viewport.width}px`);
      await page.getByRole('button', { name: 'Page 1' }).click();
      await page.getByText('Synthetic Customer One', { exact: true }).waitFor();
    }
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
