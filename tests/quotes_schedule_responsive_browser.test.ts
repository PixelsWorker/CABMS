import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const enabled = process.env.CABMS_RUN_UIUX_BROWSER === '1';
const chromiumPath = process.env.CABMS_CHROMIUM_PATH;

test('Quotes, Schedule, and Jobs search stay within 390px and 320px viewports', {
  skip: !enabled ? 'Set CABMS_RUN_UIUX_BROWSER=1 for browser acceptance.' : !chromiumPath && 'Set CABMS_CHROMIUM_PATH to a provisioned Chromium executable.',
  timeout: 120_000,
}, async () => {
  assert.ok(chromiumPath);
  const previousDemoFlag = process.env.VITE_CABMS_DEMO;
  process.env.VITE_CABMS_DEMO = 'true';
  const requestedScreenshotDir = process.env.CABMS_SCREENSHOT_DIR;
  const evidenceRoot = path.resolve(import.meta.dirname, '..', '..', '..', 'evidence');
  const screenshotDir = requestedScreenshotDir
    ? path.resolve(requestedScreenshotDir)
    : await mkdtemp(path.join(evidenceRoot, `quotes-schedule-responsive-${new Date().toISOString().slice(0, 10)}-`));
  if (requestedScreenshotDir) {
    assert.equal(existsSync(screenshotDir), false, `screenshot output path must be new to avoid overwriting evidence: ${screenshotDir}`);
    mkdirSync(screenshotDir, { recursive: true });
  }
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'cabms-quotes-schedule-vite-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server = await createServer({
      configFile: 'vite.config.ts',
      cacheDir,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    });
    await server.listen();
    const scanProcessing = server.environments.client.depsOptimizer?.scanProcessing;
    if (scanProcessing) await scanProcessing;
    const address = server.httpServer?.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true, executablePath: chromiumPath });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('.cabms-demo-controls').waitFor();

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      for (const target of [
        { label: 'Jobs & Operations', file: 'jobs' },
        { label: 'Quotes', file: 'quotes' },
        { label: 'Schedule', file: 'schedule' },
      ]) {
        await page.getByRole('button', { name: 'Open navigation' }).click();
        await page.locator('#cabms-mobile-drawer').getByRole('button', { name: target.label, exact: true }).click();
        await page.waitForTimeout(100);
        const layout = await page.evaluate(() => ({
          documentWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        }));
        assert.equal(layout.documentWidth, width, `${target.file}/${width}: document horizontal overflow`);
        assert.equal(layout.bodyWidth, width, `${target.file}/${width}: body horizontal overflow`);
        let searchGap: number | undefined;
        let quoteTableScroll: { clientWidth: number; scrollWidth: number } | undefined;
        if (target.file === 'jobs') {
          const search = page.getByRole('textbox', { name: 'Search jobs' });
          const overlap = await search.evaluate(input => {
            const icon = input.parentElement?.querySelector('svg');
            const iconRect = icon?.getBoundingClientRect();
            const inputRect = input.getBoundingClientRect();
            const paddingLeft = Number.parseFloat(getComputedStyle(input).paddingLeft);
            return { iconRight: iconRect?.right ?? Number.NaN, textStart: inputRect.left + paddingLeft, paddingLeft, mainClass: input.closest('main')?.className, matched: Boolean(input.closest('.cabms-main')) };
          });
          assert.ok(overlap.textStart >= overlap.iconRight + 4, `jobs/${width}: search text overlaps icon (${JSON.stringify(overlap)})`);
          searchGap = overlap.textStart - overlap.iconRight;
        }
        if (target.file === 'quotes') {
          const lineItems = page.getByRole('region', { name: /Quote line items/ });
          if (await lineItems.count()) {
            const scroll = await lineItems.evaluate(region => ({
              clientWidth: region.clientWidth,
              scrollWidth: region.scrollWidth,
              overflowX: getComputedStyle(region).overflowX,
            }));
            assert.ok(['auto', 'scroll'].includes(scroll.overflowX), `quotes/${width}: wide line items must remain in an explicitly scrollable region`);
            assert.ok(scroll.scrollWidth >= scroll.clientWidth, `quotes/${width}: line-item content remains available in its scroll region`);
            quoteTableScroll = { clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth };
          }
        }
        console.log(JSON.stringify({ view: target.file, width, documentWidth: layout.documentWidth, bodyWidth: layout.bodyWidth, searchGap, quoteTableScroll }));
        await page.screenshot({ path: path.join(screenshotDir, `${target.file}-${width}.png`), fullPage: true, animations: 'disabled' });
      }
    }
    await context.close();
    console.log(`Responsive screenshots: ${screenshotDir}`);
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
