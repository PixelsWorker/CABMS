import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const runBrowser = process.env.CABMS_RUN_UIUX_BROWSER === '1';
const chromiumPath = process.env.CABMS_CHROMIUM_PATH;
type LayoutResult = {
  workspace: string | null;
  documentWidth: number;
  viewportWidth: number;
  bodyWidth: number;
  unlabeled: string[];
};
type FocusResult = { name: string | undefined; outline: string | undefined; width: string | undefined };

test('UIUX responsive, keyboard, and accessible-control matrix across three workspaces', {
  skip: !runBrowser ? 'Set CABMS_RUN_UIUX_BROWSER=1 to run the local Chromium matrix.' : !chromiumPath && 'Set CABMS_CHROMIUM_PATH to a provisioned Chromium executable.',
  timeout: 120_000,
}, async () => {
  assert.ok(chromiumPath, 'CABMS_CHROMIUM_PATH is required for browser acceptance.');
  const previousDemoFlag = process.env.VITE_CABMS_DEMO;
  process.env.VITE_CABMS_DEMO = 'true';
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'cabms-uiux-vite-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];
  try {
    server = await createServer({
      configFile: 'vite.config.ts',
      cacheDir,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    });
    await server.listen();
    const address = server.httpServer?.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true, executablePath: chromiumPath });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) await route.continue();
      else { externalRequests.push(url.origin); await route.abort(); }
    });
    const page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('.cabms-demo-controls').waitFor();
    await page.getByRole('button', { name: /Current business:/ }).waitFor();
    assert.match(await page.locator('body').innerText(), /Sample Data/);

    const viewportCases = [
      { width: 1440, height: 900, label: 'desktop' },
      { width: 1024, height: 768, label: 'tablet-wide' },
      { width: 768, height: 1024, label: 'tablet' },
      { width: 390, height: 844, label: 'mobile' },
      { width: 320, height: 800, label: 'small-mobile' },
    ];
    for (const viewport of viewportCases) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const workspaces: string[] = [];
      for (let index = 0; index < 3; index++) {
        await page.getByRole('button', { name: /Current business:/ }).click();
        const option = page.locator('.cabms-brand-dropdown-option').nth(index);
        workspaces.push((await option.getAttribute('aria-label')) ?? '');
        await option.click();
        const layout = await page.evaluate<LayoutResult>(`(() => {
          const root = document.documentElement;
          const body = document.body;
          const controls = Array.from(document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea'))
            .filter(element => element.checkVisibility() && !element.closest('[aria-hidden="true"]'));
          const named = element => Boolean(
            element.getAttribute('aria-label') || element.getAttribute('aria-labelledby') || element.getAttribute('title') ||
            element.textContent?.trim() || element.closest('label')?.textContent?.trim() ||
            (element.id && document.querySelector('label[for="' + CSS.escape(element.id) + '"]'))
          );
          return {
            workspace: document.querySelector('[data-company-panel]')?.getAttribute('data-company-panel'),
            documentWidth: root.scrollWidth,
            viewportWidth: root.clientWidth,
            bodyWidth: body.scrollWidth,
            unlabeled: controls.filter(element => !named(element)).map(element => element.tagName + '.' + element.className),
          };
        })()`);
        assert.equal(layout.documentWidth, viewport.width, `${viewport.label}/${layout.workspace}: document must not overflow horizontally`);
        assert.equal(layout.bodyWidth, viewport.width, `${viewport.label}/${layout.workspace}: body must not overflow horizontally`);
        assert.deepEqual(layout.unlabeled, [], `${viewport.label}/${layout.workspace}: visible controls need accessible names`);
        assert.ok(layout.workspace, `${viewport.label}: selected workspace must remain identified`);
      }
      assert.equal(workspaces.length, 3);

      if (viewport.width === 1440) {
        await page.keyboard.press('Tab');
        const focus = await page.evaluate<FocusResult>(`(() => {
          const active = document.activeElement;
          const style = active ? getComputedStyle(active) : null;
          return { name: active?.getAttribute('aria-label') ?? active?.textContent?.trim(), outline: style?.outlineStyle, width: style?.outlineWidth };
        })()`);
        assert.equal(focus.outline, 'solid', 'keyboard focus must have a visible outline');
        assert.equal(focus.width, '3px');
        const trigger = page.getByRole('button', { name: /Current business:/ });
        await trigger.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('ArrowDown');
        assert.equal(await page.evaluate(`document.activeElement?.classList.contains('cabms-brand-dropdown-option')`), true,
          'brand selector keyboard navigation must move focus to an option');
        await page.keyboard.press('Escape');
      }

      if (viewport.width < 1024) {
        const opener = page.getByRole('button', { name: 'Open navigation' });
        await opener.click();
        const drawer = page.locator('#cabms-mobile-drawer');
        assert.equal(await drawer.isVisible(), true);
        assert.equal(await page.evaluate(`document.activeElement?.getAttribute('aria-label') === 'Close navigation'`), true);
        assert.equal(await page.evaluate(`document.body.style.overflow === 'hidden'`), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(`document.querySelector('#cabms-mobile-drawer')?.contains(document.activeElement)`), true, 'Tab stays inside the modal drawer');
        await page.keyboard.press('Escape');
        assert.equal(await drawer.count(), 0, 'Escape closes the drawer');
        assert.equal(await page.evaluate(`document.activeElement?.getAttribute('aria-label') === 'Open navigation'`), true, 'focus returns to the drawer opener');
      }
    }
    await context.close();
    assert.deepEqual(consoleErrors, [], 'browser console must remain free of errors');
    assert.deepEqual(pageErrors, [], 'page must not throw runtime errors');
    assert.deepEqual(externalRequests, [], 'the synthetic browser journey makes no external requests');
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      try {
        await server?.close();
      } finally {
        try {
          await rm(cacheDir, { recursive: true, force: true });
        } finally {
          if (previousDemoFlag === undefined) delete process.env.VITE_CABMS_DEMO;
          else process.env.VITE_CABMS_DEMO = previousDemoFlag;
        }
      }
    }
  }
});

test('Jobs Business and Status selects fit their filter columns at narrow widths', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile(new URL('../src/views/ComplianceWork.tsx', import.meta.url), 'utf8'));
  assert.match(source, /<label>Business<select className="w-full"/, 'Business select should stay within its responsive filter column');
  assert.match(source, /<label>Status<select className="w-full"/, 'Status select should stay within its responsive filter column');
});
