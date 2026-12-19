import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BusinessScopeSelector } from '../src/components/BusinessScopeSelector.tsx';

test('business scope selector lists only supplied authorized memberships and defaults via controlled all value', () => {
  const html = renderToStaticMarkup(React.createElement(BusinessScopeSelector, {
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell' }, { workspace_id: 'cctv', name: 'Gold Coast CCTV' }],
    value: 'all', onChange: () => undefined,
  }));
  assert.match(html, /All Businesses/);
  assert.match(html, /Solarcell/);
  assert.match(html, /Gold Coast CCTV/);
  assert.doesNotMatch(html, /Smart Home Solutions/);
  assert.match(html, /Only authorized memberships are available/i);
  assert.match(html, /business data remains scoped to its workspace/i);
  assert.match(html, /aria-label="Switch business scope"/);
  assert.match(html, /<option value="all" selected="">All Businesses<\/option>/);
  assert.doesNotMatch(html, /<button/);
});

test('selector excludes invalid and duplicate membership workspace identifiers', () => {
  const html = renderToStaticMarkup(React.createElement(BusinessScopeSelector, {
    memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell' },
      { workspace_id: 'solarcell', name: 'Duplicate' },
      { workspace_id: 'unknown' as 'solarcell', name: 'Unauthorized' },
    ],
    value: 'solarcell', onChange: () => undefined,
  }));
  assert.match(html, /Solarcell/);
  assert.doesNotMatch(html, /Duplicate|Unauthorized/);
});

