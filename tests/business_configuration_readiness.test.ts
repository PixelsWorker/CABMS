import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readFixture = <T,>(name: string) => JSON.parse(readFileSync(resolve(root, 'src/data/fixtures', name), 'utf8')) as T;

type BrandId = 'solarcell' | 'smart_home' | 'cctv';
type JobTypeFixture = {
  id: string;
  name: string;
  brandId: BrandId;
  formsRequired: string[];
  isDirectToInvoice: boolean;
};
type JobFixture = { id: string; brandId: BrandId; jobType: string };
type BrandFixture = { id: BrandId; legalIssuerName: string; abnPlaceholder: string; electricalLicencePlaceholder: string };
type ComplianceRecord = { jobReference?: string; [key: string]: unknown };

const jobTypes = readFixture<JobTypeFixture[]>('jobTypes.json');
const jobs = readFixture<JobFixture[]>('jobs.json');
const brands = readFixture<Record<BrandId, BrandFixture>>('brands.json');
const compliance = readFixture<Record<string, Record<string, ComplianceRecord>>>('complianceForms.json');
const formFixtureByPolicyCode: Record<string, keyof typeof compliance> = {
  JSA: 'jsa', ELECTRICAL: 'electrical', SMOKE_ALARM: 'smokeAlarm', TCA1: 'tca1', TCA2: 'tca2',
};

test('each workspace has job types with every required compliance form backed by a fixture', () => {
  const workspaceIds: BrandId[] = ['solarcell', 'smart_home', 'cctv'];
  const ids = new Set<string>();
  for (const jobType of jobTypes) {
    assert.ok(!ids.has(jobType.id), `job type id ${jobType.id} must be unique`);
    ids.add(jobType.id);
    assert.ok(workspaceIds.includes(jobType.brandId), `${jobType.name} must belong to a known workspace`);
    for (const code of jobType.formsRequired) {
      const formFixture = formFixtureByPolicyCode[code];
      assert.ok(formFixture, `${jobType.name} has an unmapped required compliance code ${code}`);
      assert.ok(Object.keys(compliance[formFixture]).length > 0, `${code} must have a synthetic compliance fixture`);
    }
    if (jobType.isDirectToInvoice) assert.deepEqual(jobType.formsRequired, [], `${jobType.name} is a direct-service policy with no mandatory forms`);
  }
  for (const workspaceId of workspaceIds) {
    assert.ok(jobTypes.some(jobType => jobType.brandId === workspaceId), `${workspaceId} must have at least one configured job type`);
  }
});

test('sample jobs resolve to the matching workspace job type, and direct-service fixtures stay document-free', () => {
  const byName = new Map(jobTypes.map(jobType => [jobType.name, jobType]));
  const allFormJobReferences = new Set(Object.values(compliance).flatMap(records =>
    Object.values(records).flatMap(record => record.jobReference ? [record.jobReference] : [])));

  for (const job of jobs) {
    const jobType = byName.get(job.jobType);
    assert.ok(jobType, `${job.id} uses unknown job type ${job.jobType}`);
    assert.equal(jobType.brandId, job.brandId, `${job.id} cannot inherit another workspace's job policy`);
    if (jobType.isDirectToInvoice) assert.ok(!allFormJobReferences.has(job.id), `${job.id} direct-service fixture must not carry statutory documents`);
  }
});

test('sample legal identity and licence values are visibly synthetic, not production verification', () => {
  for (const workspaceId of ['solarcell', 'smart_home', 'cctv'] as const) {
    const brand = brands[workspaceId];
    assert.match(brand.legalIssuerName, /Sample Data/);
    assert.match(brand.abnPlaceholder, /Sample ABN/);
    assert.match(brand.electricalLicencePlaceholder, /Sample Licence/);
  }
});
