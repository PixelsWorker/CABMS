import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type BrowserServer } from 'playwright-core';

const explicitChromiumPath = process.env.CABMS_CHROMIUM_PATH ?? process.env.CABMS_CHROME_PATH;
const windowsChromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const chromiumExecutablePath = explicitChromiumPath || (process.platform === 'win32' && existsSync(windowsChromePath) ? windowsChromePath : undefined);

type OwnedBrowserServer = Pick<BrowserServer, 'close'> & { process: () => Pick<ChildProcess, 'kill' | 'exitCode' | 'signalCode'> };

async function waitForOwnedProcessExit(process: Pick<ChildProcess, 'exitCode' | 'signalCode'>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (process.exitCode === null && process.signalCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
  }
  return process.exitCode !== null || process.signalCode !== null;
}

async function closeOwnedBrowserServer(
  server: OwnedBrowserServer,
  browser?: Pick<Browser, 'close'>,
  page?: Pick<Awaited<ReturnType<Browser['newPage']>>, 'close'>,
  gracefulTimeoutMs = 5_000,
  exitTimeoutMs = 2_000,
): Promise<AggregateError | undefined> {
  const process = server.process();
  const errors: unknown[] = [];
  const attemptClose = async (close: (() => Promise<unknown>) | undefined) => {
    if (!close) return;
    try { await close(); } catch (error) { errors.push(error); }
  };
  const closes = Promise.all([
    attemptClose(page ? () => page.close() : undefined),
    attemptClose(browser ? () => browser.close() : undefined),
    attemptClose(() => server.close()),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gracefulFinished = await Promise.race([
    closes.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), gracefulTimeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (!gracefulFinished) errors.push(new Error(`Owned browser close did not settle within ${gracefulTimeoutMs}ms`));

  if (process.exitCode === null && process.signalCode === null) {
    try {
      const pid = (process as Partial<ChildProcess>).pid;
      if (globalThis.process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
        try {
          execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
            stdio: 'ignore',
            timeout: Math.max(500, Math.min(exitTimeoutMs, 2_000)),
          });
        } catch {
          if (!process.kill('SIGKILL')) errors.push(new Error('Could not signal the owned browser process to exit'));
        }
      } else if (!process.kill('SIGKILL')) {
        errors.push(new Error('Could not signal the owned browser process to exit'));
      }
    } catch (error) {
      errors.push(error);
    }
    if (!await waitForOwnedProcessExit(process, exitTimeoutMs)) {
      errors.push(new Error(`Owned browser process did not exit within ${exitTimeoutMs}ms after termination was requested`));
    }
  }
  return errors.length ? new AggregateError(errors, 'Owned Chromium cleanup failed') : undefined;
}

test('owned Chromium cleanup kills its server when close stalls', async () => {
  const server = await chromium.launchServer({ headless: true, ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}) });
  const stubbornServer: OwnedBrowserServer = {
    close: () => new Promise<void>(() => undefined),
    process: () => server.process(),
  };
  const cleanupError = await closeOwnedBrowserServer(stubbornServer, undefined, undefined, 20, 2_000);
  assert.ok(cleanupError, 'a stalled close is surfaced');
  assert.ok(server.process().exitCode !== null || server.process().signalCode !== null, 'watchdog confirms the owned browser server exited');
});

test('owned Chromium cleanup reports kill failure and an unreaped process', async () => {
  const fakeProcess = { exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, kill: () => false };
  await closeOwnedBrowserServer({
    close: () => new Promise<void>(() => undefined),
    process: () => fakeProcess as ChildProcess,
  }, undefined, undefined, 10, 20).then((cleanupError) => {
    assert.ok(cleanupError);
    assert.ok(cleanupError.errors.some((error) => String(error).includes('Could not signal')));
    assert.ok(cleanupError.errors.some((error) => String(error).includes('did not exit')));
  });
});

test('owned Chromium cleanup reports all close rejections and continues through server close', async () => {
  const calls: string[] = [];
  const cleanupError = await closeOwnedBrowserServer({
    close: async () => { calls.push('server'); throw new Error('server close rejected'); },
    process: () => ({ exitCode: 0, signalCode: null, kill: () => false }) as ChildProcess,
  }, { close: async () => { calls.push('browser'); throw new Error('browser close rejected'); } }, { close: async () => { calls.push('page'); throw new Error('page close rejected'); } });
  assert.deepEqual(calls, ['page', 'browser', 'server']);
  assert.ok(cleanupError);
  assert.equal(cleanupError.errors.length, 3);
});

test('owned Chromium cleanup closes the server when browser connection fails', async () => {
  const server = await chromium.launchServer({ headless: true, ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}) });
  let connectFailed = false;
  try {
    await chromium.connect('ws://127.0.0.1:1/invalid-playwright-endpoint');
  } catch {
    connectFailed = true;
  }
  const cleanupError = await closeOwnedBrowserServer(server);
  assert.equal(connectFailed, true, 'invalid endpoint exercises failure before browser ownership is established');
  assert.equal(cleanupError, undefined);
  assert.ok(server.process().exitCode !== null || server.process().signalCode !== null, 'the launched server is confirmed exited');
});

test('cleanup failure does not replace an existing assertion failure', async () => {
  const originalError = new Error('original layout assertion');
  let caughtError: unknown;
  try { throw originalError; } catch (error) { caughtError = error; }
  const cleanupError = await closeOwnedBrowserServer({
    close: async () => { throw new Error('server close failure'); },
    process: () => ({ exitCode: 0, signalCode: null, kill: () => false }) as ChildProcess,
  });
  assert.ok(cleanupError, 'cleanup failure remains visible to test code');
  assert.equal(caughtError, originalError, 'the original assertion error remains available and unchanged');
});

// Isolated browser fixture: applies the exact production compliance stylesheet to synthetic markup
// matching the existing embedded workflow ancestor and register card structure. It is not an app integration check.
test('embedded work-order directory cards wrap responsively without clipping', { timeout: 30_000 }, async () => {
  const css = readFileSync(new URL('../src/complianceWork.css', import.meta.url), 'utf8');
  const browserServer = await chromium.launchServer({ headless: true, ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}) });
  let browser: Browser | undefined;
  let page: Awaited<ReturnType<Browser['newPage']>> | undefined;
  let testError: unknown;
  try {
    browser = await chromium.connect(browserServer.wsEndpoint());
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
      * { box-sizing: border-box; } body { margin: 0; font: 16px Arial, sans-serif; }
      #manual-work-order-section { width: 100%; padding: 16px; }
      .cw { width: 100%; }
      .directory-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; }
      @media (min-width: 1024px) { .directory-grid { grid-template-columns: repeat(12, minmax(0, 1fr)); } .directory-grid > aside { grid-column: span 5; } }
      .cw-panel { width: 100%; padding: 12px; }
      .cw .cw-row { display: flex; align-items: center; gap: 14px; width: 100%; padding: 15px 2px; border: 0; border-top: 1px solid #aaa; text-align: left; }
      .cw .cw-row > span:first-child { flex: 1; min-width: 0; }
      .cw-row strong, .cw-row small { display: block; }
      .cw-brand { display: flex; align-items: center; gap: 7px; }
      .cw-pill { display: inline-block; border: 1px solid #888; border-radius: 20px; padding: 2px 9px; }
      .flex { display: flex; } .flex-wrap { flex-wrap: wrap; } .justify-end { justify-content: flex-end; } .gap-1 { gap: 4px; }
    </style><style>${css}</style></head><body>
      <section id="manual-work-order-section"><div class="cw"><div class="directory-grid"><aside aria-label="Job directory"><div class="cw-panel">
        <button class="cw-row" type="button"><span><span class="cw-brand">Gold Coast Smart Home Solutions</span><strong>Long work order title with anunbrokensegmentthatmustwrapwhenitcannotfit</strong><small>Technician: Technician With A Very Long Name</small></span><span class="flex flex-wrap justify-end gap-1"><span class="cw-pill">Scheduled</span><span class="cw-pill">Awaiting customer confirmation with a long status label</span><span class="cw-pill">In progress</span></span><span aria-hidden="true">&gt;</span></button>
      </div></aside></div></div></section>
      <div class="cw"><button class="cw-row" type="button"><span>Unrelated form row</span><span class="cw-pill">Unchanged</span><span>&gt;</span></button></div>
    </body></html>`);
    type CardGeometry = Record<string, number | string | boolean> & {
      width: number; documentWidth: number; buttonWidth: number; buttonScrollWidth: number; buttonClientWidth: number;
      metadataWidth: number; statusWidth: number; chevronRight: number; buttonRight: number; statusRows: number;
      allInButton: boolean; mobile: boolean; mobileStacked: boolean; unrelatedDirection: string; buttonHeight: number; statusHeight: number;
    };
    const results: CardGeometry[] = [];
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const result = await page.evaluate(`(() => {
        const section = document.querySelector('#manual-work-order-section');
        const button = section.querySelector('aside[aria-label="Job directory"] .cw-row');
        const spans = Array.from(button.children);
        const metadata = spans[0]; const statuses = spans[1]; const chevron = spans[2];
        const rect = element => element.getBoundingClientRect();
        const br = rect(button), mr = rect(metadata), sr = rect(statuses), cr = rect(chevron);
        const pills = Array.from(statuses.querySelectorAll('.cw-pill'));
        const pillRects = pills.map(rect);
        const mobile = innerWidth <= 620;
        const elements = [button, metadata, statuses, chevron, ...pills];
        return {
          width: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          buttonWidth: br.width,
          buttonScrollWidth: button.scrollWidth,
          buttonClientWidth: button.clientWidth,
          metadataWidth: mr.width,
          statusWidth: sr.width,
          chevronRight: cr.right,
          buttonRight: br.right,
          statusRows: new Set(pillRects.map(r => Math.round(r.top))).size,
          allInButton: elements.every(el => { const r = rect(el); return r.left >= br.left - 1 && r.right <= br.right + 1; }),
          mobile,
          mobileStacked: getComputedStyle(button).flexDirection === 'column',
          unrelatedDirection: getComputedStyle(document.body.lastElementChild.querySelector('.cw-row')).flexDirection,
          buttonHeight: br.height,
          statusHeight: sr.height,
        };
      })()`) as CardGeometry;
      results.push(result);
      assert.equal(result.documentWidth, width, `document overflow at ${width}px`);
      assert.equal(result.buttonScrollWidth, result.buttonClientWidth, `card content overflows at ${width}px`);
      assert.equal(result.allInButton, true, `card descendants clip at ${width}px`);
      assert.ok(Number(result.metadataWidth) > 0 && Number(result.statusWidth) > 0, `metadata/status width at ${width}px`);
      assert.equal(result.mobileStacked, result.mobile, `mobile stack breakpoint at ${width}px`);
      assert.equal(result.unrelatedDirection, 'row', `unrelated row changed at ${width}px`);
      assert.ok(Number(result.statusRows) >= (width < 1024 ? 2 : 1), `status labels should wrap when constrained at ${width}px`);
      if (result.mobile) {
        assert.ok(Number(result.chevronRight) <= Number(result.buttonRight) + 1, `mobile chevron must stay within card at ${width}px`);
      }
    }
    assert.ok(Number(results[0].metadataWidth) > 0 && Number(results[0].buttonHeight) > 0);
    console.log('Isolated CSS fixture geometry:', JSON.stringify(results));
  } catch (error) {
    testError = error;
  }
  const cleanupError = await closeOwnedBrowserServer(browserServer, browser, page);
  if (testError !== undefined) {
    if (cleanupError) console.error('Chromium cleanup also failed after test error:', cleanupError);
    throw testError;
  }
  if (cleanupError) throw cleanupError;
});
