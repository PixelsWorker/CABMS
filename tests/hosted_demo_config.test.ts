import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveConfiguredApiBase } from '../src/services/g01Client.ts';

test('demo API base is public build config and is ignored in production', () => {
  assert.equal(resolveConfiguredApiBase('demo', ' https://api-demo.invalid/ '), 'https://api-demo.invalid');
  assert.equal(resolveConfiguredApiBase('production', 'https://api-demo.invalid'), null);
  assert.equal(resolveConfiguredApiBase('demo', undefined), null);
});

test('Firebase Hosting serves dist and rewrites the OAuth callback and SPA paths', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../firebase.json', import.meta.url), 'utf8'));
  const firebaseRc = JSON.parse(fs.readFileSync(new URL('../.firebaserc', import.meta.url), 'utf8'));
  assert.equal(firebaseRc.projects.default, 'cabms-dev');
  assert.equal(config.hosting.public, 'dist');
  assert.ok(config.hosting.rewrites.some((rule: { source: string; destination: string }) =>
    rule.source === '**' && rule.destination === '/index.html'));
});
