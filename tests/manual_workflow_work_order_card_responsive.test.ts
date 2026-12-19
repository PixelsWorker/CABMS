import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const explicitChromiumPath = process.env.CABMS_CHROMIUM_PATH ?? process.env.CABMS_CHROME_PATH;
const windowsChromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const chromiumExecutablePath = explicitChromiumPath || (process.platform === 'win32' && existsSync(windowsChromePath) ? windowsChromePath : undefined);

// Isolated browser fixture: applies the exact production compliance stylesheet to synthetic markup
// matching the existing embedded workflow ancestor and register card structure. It is not an app integration check.
test('embedded work-order directory cards wrap responsively without clipping', { timeout: 30_000 }, async () => {
  const css = readFileSync(new URL('../src/complianceWork.css', import.meta.url), 'utf8');
  const browser = await chromium.launch({ headless: true, ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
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
  } finally {
    await browser.close();
  }
});