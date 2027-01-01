import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFormDefinition } from '../backend/modules/forms/formSchema.ts';

const path = new URL('../proposals/client-form-revisions-2026-12-31/r02-candidate-drafts.json', import.meta.url);
const packet = JSON.parse(readFileSync(path, 'utf8')) as {
  status: string;
  source_traceability: string;
  candidates: Array<{ target: string; sections: Array<{ title: string; fields: unknown[] }>; unresolved: string[] }>;
};

type PrivateSourceMap = {
  format: string;
  source_root: string;
  entries: Array<{ target: string; locator: string; file: string; sha256: string }>;
};

function verifyPrivateMapText(raw: string, expectedSha256: string, targets: Set<string>): PrivateSourceMap {
  assert.match(expectedSha256, /^[a-f\d]{64}$/i, 'independently preserved map digest is valid');
  const actualDigest = createHash('sha256').update(raw, 'utf8').digest('hex');
  assert.equal(actualDigest, expectedSha256.toLowerCase(), 'private source map matches independent digest anchor');
  const sourceMap = JSON.parse(raw) as PrivateSourceMap;
  assert.equal(sourceMap.format, 'cabms-private-form-source-map-v1');
  assert.ok(sourceMap.source_root, 'private source root is configured in the map');
  assert.ok(Array.isArray(sourceMap.entries), 'private map has entries');
  assert.deepEqual(new Set(sourceMap.entries.map(entry => entry.target)), targets,
    'private source map covers exactly the public candidate targets');
  for (const target of targets) {
    assert.ok(sourceMap.entries.some(entry => entry.target === target), `${target} has private source mapping`);
  }
  return sourceMap;
}

function verifyOriginals(sourceMap: PrivateSourceMap): void {
  for (const entry of sourceMap.entries) {
    assert.ok(entry.locator && entry.file, `${entry.target} private locator/file mapping`);
    assert.match(entry.sha256, /^[a-f\d]{64}$/i, `${entry.target} expected source hash is valid`);
    const bytes = readFileSync(join(sourceMap.source_root, entry.locator, entry.file));
    const actual = createHash('sha256').update(bytes).digest('hex');
    assert.equal(actual, entry.sha256.toLowerCase(), `${entry.target} private source hash matches`);
  }
}

test('draft packet independently covers all 13 source-backed target slots', () => {
  assert.match(packet.source_traceability, /kept outside the repository/);
  assert.equal(packet.candidates.length, 13);
  assert.equal(new Set(packet.candidates.map(c => c.target)).size, 13);
  for (const c of packet.candidates) {
    assert.ok(c.unresolved.length, `${c.target} preserves review blockers`);
    if (c.sections.length) assert.deepEqual(validateFormDefinition({ sections: c.sections }), [], `${c.target} schema`);
  }
});

// Source originals and their mapping remain private. Set this explicitly to enable
// local verification; a configured but invalid/missing map must fail, never skip.
test('authorized private source map resolves every proposed original exactly', { skip: !process.env.CABMS_FORM_SOURCE_MAP }, () => {
  const mapPath = process.env.CABMS_FORM_SOURCE_MAP!;
  const expectedDigest = process.env.CABMS_FORM_SOURCE_MAP_SHA256;
  assert.ok(expectedDigest, 'independent CABMS_FORM_SOURCE_MAP_SHA256 trust anchor is configured');
  const targets = new Set(packet.candidates.map(c => c.target));
  const sourceMap = verifyPrivateMapText(readFileSync(mapPath, 'utf8'), expectedDigest, targets);
  verifyOriginals(sourceMap);
});

test('private source trust anchor rejects omitted or reassigned source pairs', () => {
  const map = { format: 'cabms-private-form-source-map-v1', source_root: 'private-root', entries: [
    { target: 'candidate-a', locator: 'loc-a', file: 'file-a', sha256: 'a'.repeat(64) },
    { target: 'candidate-a', locator: 'loc-a2', file: 'file-a2', sha256: 'b'.repeat(64) },
    { target: 'candidate-b', locator: 'loc-b', file: 'file-b', sha256: 'c'.repeat(64) },
  ] } satisfies PrivateSourceMap;
  const raw = JSON.stringify(map);
  const anchor = createHash('sha256').update(raw, 'utf8').digest('hex');
  const targets = new Set(['candidate-a', 'candidate-b']);
  assert.equal(verifyPrivateMapText(raw, anchor, targets).entries.length, 3);
  assert.throws(() => verifyPrivateMapText(raw, 'not-a-digest', targets), /digest is valid/);
  const malformed = '{not-json';
  const malformedAnchor = createHash('sha256').update(malformed, 'utf8').digest('hex');
  assert.throws(() => verifyPrivateMapText(malformed, malformedAnchor, targets), SyntaxError);

  const omitted = JSON.stringify({ ...map, entries: map.entries.slice(1) });
  const reassigned = JSON.stringify({ ...map, entries: map.entries.map((entry, i) => i === 0
    ? { ...entry, locator: 'different-locator' } : entry) });
  const targetReassigned = JSON.stringify({ ...map, entries: map.entries.map((entry, i) => i === 0
    ? { ...entry, target: 'candidate-b' } : entry) });
  assert.throws(() => verifyPrivateMapText(omitted, anchor, targets), /independent digest anchor/);
  assert.throws(() => verifyPrivateMapText(reassigned, anchor, targets), /independent digest anchor/);
  assert.throws(() => verifyPrivateMapText(targetReassigned, anchor, targets), /independent digest anchor/);
});

test('private source verification rejects a missing map or missing mapped original', () => {
  const root = mkdtempSync(join(tmpdir(), 'cabms-r02-private-map-'));
  try {
    assert.throws(() => readFileSync(join(root, 'missing-map.json'), 'utf8'), { code: 'ENOENT' });
    const map: PrivateSourceMap = { format: 'cabms-private-form-source-map-v1', source_root: root,
      entries: [{ target: 'candidate-a', locator: 'missing-locator', file: 'missing-file', sha256: 'a'.repeat(64) }] };
    assert.throws(() => verifyOriginals(map), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only exact evidenced customer/client and site address labels use approved sources', () => {
  const fields = packet.candidates.flatMap(c => c.sections.flatMap(s => s.fields as Array<{ label: string; type: string; autofill_source?: string }>));
  for (const f of fields) {
    if (f.autofill_source === 'customer.name') assert.ok(['Customer name', 'Client name'].includes(f.label));
    else if (f.autofill_source === 'site.address') assert.equal(f.label, 'Site address');
    else assert.fail(`unsupported autofill ${f.autofill_source}`);
  }
  assert.equal(fields.some(f => f.label === 'Site address (if different)' && f.autofill_source), false);
  assert.equal(fields.some(f => /signer|signature/i.test(f.label) && f.autofill_source), false);
});

test('missing Solarcell TCA originals are not fabricated as candidates', () => {
  assert.equal(packet.candidates.some(c => /Solarcell TCA[12]/i.test(c.target)), false);
  assert.match(packet.status, /NOT SAVED TO CATALOGUE/);
});
