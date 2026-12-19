import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToString } from 'react-dom/server';
import { DemoBanner } from '../src/components/DemoBanner.tsx';

const renderBanner = (props: React.ComponentProps<typeof DemoBanner> = {}) =>
  renderToString(React.createElement(DemoBanner, props));

test('authenticated workspace records are not labeled sample or local preview data', () => {
  const html = renderBanner({ operational: true, authenticated: true });
  assert.match(html, /Authenticated workspace/);
  assert.match(html, /Workspace records/);
  assert.match(html, /Staff session/);
  assert.doesNotMatch(html, /Sample Data|Local Preview Adapter/);
});

test('authenticated non-operational content is identified as preview content', () => {
  const html = renderBanner({ authenticated: true });
  assert.match(html, /Authenticated session/);
  assert.match(html, /Preview content/);
  assert.match(html, /Staff session/);
  assert.doesNotMatch(html, /Sample Data|Local Preview Adapter/);
});

test('synthetic document preview is labeled preview-only and private without implying production', () => {
  const html = renderBanner({ authenticated: true, syntheticPreview: true });
  assert.match(html, /Authenticated · Synthetic preview/);
  assert.match(html, /CABMS Operations Console · Preview only/);
  assert.match(html, /Private preview records/);
  assert.doesNotMatch(html, /Sample Data|Local Preview Adapter|Production|Live provider/);
});

test('unauthenticated preview keeps the sample-data label', () => {
  const html = renderBanner();
  assert.match(html, /Sample Data · Preview Mode/);
  assert.match(html, /Local Preview Adapter/);
  assert.match(html, /Local Session/);
});

test('persisted workspace tabs and private document preview receive distinct banner states', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /'customers','quotes','communications','website_inbox'\]\s*\.includes\(visibleTab\)/);
  assert.match(app, /syntheticPreview=\{visibleTab === 'synthetic_documents'\}/);
});
