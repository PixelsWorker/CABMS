/** Local test runner: verify the complete raw-byte inventory before any SQL. */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Database, isDisposableInMemoryD1 } from './d1.ts';

export const G01_MIGRATION_MANIFEST = [
  ['0001_g01_initial_schema.sql', 'ddce48e8ea761836feca5a7c784c4ec559eb890c4ce2225fce30f902c9edbcc1'],
  ['0002_g01_seed_synthetic_data.sql', 'd69af07fa96521858173b3515f7c7508d7b1ec6d4cabed8959a09742f6ba2375'],
  ['0003_g01_revoke_unauthorized_seed_super_admin.sql', 'f59a087f01d2d283dff1343470ba551ec59a6adef76b99659001e7dd0ea9052e'],
  ['0004_g01_user_account_status.sql', 'b05901576c55261a2ee08579c160bc1a1d31bea25e2562821e04002aa21e0727'],
  ['0005_g01_retire_synthetic_access.sql', 'c934b739d341955b4d47008a54057344974771e9f68463bc71c70f2733f5c964'],
  ['0006_g01_privileged_identity_approvals.sql', '944353e605c6d75076ac21ec6f5070fd806ecb68833fb3dfdc6f10e83ce121cc'],
  ['0007_g01_bootstrap_completion.sql', 'b72ced192b15c46efb5b5a77e2b763b00f27a37cc9ff8d5bddb074a76e59be4a'],
  ['0008_demo_enquiries_jobs.sql', '74ae5a38d9fa458950205828d43d3fbcbb591568cd4859133896c7a44250afba'],
  ['0009_demo_job_steps.sql', '2db1ce46db861185db0c0c1f3fd64ca0eb81cbb875b28436a2e4a8dfa9633344'],
  ['0010_g04_synthetic_appointments.sql', 'a66c18d6aba8f1238d196a3cd02ecf76a7a055998637385a1d5621541c76477d'],
  ['0011_paar_p0_bootstrap_audit.sql', 'df59f5cff0f9cfd47d4a30d10a50228210f8f24fc209d2ee078e916bd2f1a515'],
  ['0012_templates_and_content.sql', 'e32227d9fdaa208665da021f3961aafd33c2b87c757f7a5a0ff917514561d331'],
  ['0013_form_catalog_and_job_forms.sql', '042f0e13610c6d81d09f68839a3fe108d109917d9bbd4337ad0bdf252d7204a2'],
  ['0014_c1_null_safe_guards.sql', 'c8224d7a1397737b79611df6297a6af7f6dd17882739c71e0526ab1a600925d3'],
  ['0015_persistent_job_compliance.sql', '82f27061163723e14f14ea6d4fe29306538c786dbfb2d73015801c25ec961de7'],
  ['0016_compliance_visit_events.sql', '508ef5f96ac74cc5d5c7a5cbba1cdd5e07890e0bfbc7efa535c0aaf28ebd90bd'],
  ['0017_operational_job_details.sql', '047c5acf85f5fe8c9972fa302649fb47c57092103ca96d69bc8d16a4c69c40d4'],
  ['0018_independent_review_remediation.sql', '36dc2e12862ed0b0590c5340a03c42d9e1a9f4d463eb040dd428e33c20fb3fc2'],
  ['0019_settings_providers.sql', 'e089e1c29fb76abc3ba8390f557f31e855e03d9b9a2aca35d278b8f0b90c90e6'],
  ['0020_communications_email.sql', 'c4c5f58d3b7b7d635bdf53afb5ee96bbdc9818bb76734602dbfc41bbcaf16990'],
  ['0021_customers_myob.sql', '909406be523500aa82e1e48e96c3a1f59d197cb4f82f86639d9ca6bdaa09d6d0'],
  ['0022_quotations_terms.sql', '6363daa1d5772511c8dfd9aa66a72182fb7de471aa15453d03201b64323e769c'],
  ['0023_website_enquiries.sql', 'c64e672fec02e54440817e59e1ba6c72f25a7edd5d34400bd62dbacd57d6354f'],
  ['0024_quotation_dispatch_operations.sql', 'cd820e786ae9c318a9e0d620b2f0137564a86055fe1785f1503038464db5e8d0'],
  ['0025_customer_sync_investigations.sql', '9435891f5fa517884363f790a5c6cd172c9fe1d0ea9b5255d33b80942d4eb21f'],
  ['0026_enquiry_acknowledgement_operations.sql', '8b8c3c18f72939790d1c8ca0764ffc0d43585c733d321218971e3af6aed9d341'],
  ['0027_persistent_communications.sql', '5167c2cfd706f0aad09b295ec1d76a1ed2d1a84b6785ae1fe4694b7bbb6bb69b'],
  ['0028_myob_sandbox_accounting.sql', 'f8354f572927d60097157cd81da34eb0d8afec744414e86a038e05c8eb89f19b'],
  ['0029_persistent_invoice_workflow.sql', '70d032b8bcb053379daa286de1a8b3d5a721511c659773a0744a3f9a2716b96d'],
  ['0030_quotation_line_item_immutability.sql', 'c6a57ae9253ee2b4cf6fa14ba3cce623c3b342c5c31835059d69d9e23fdb455a'],
  ['0031_evidence_capacity_and_quotation_state.sql', 'e6cbeb9f802aa0223056db4f99080631034152291c1eb59822d802f3cd2534cc'],
  ['0032_accounting_invoice_draft_rebuild.sql', 'f4984d5a63231ae2d390d5ed74b8fdecdf4e2401d555adbc8ccec2e4d7f9ec5e'],
  ['0033_google_gmail_transport.sql', 'e5e752bdbde78731fc22ae8d70b9ebd03b1a51071a9dafc32e8526b6e9c8dd67'],
  ['0034_google_calendar_outbox.sql', 'cb56c8332ac8848adb9c51faff97a09adc4bb979e9b5c1e86bd0ee5f4865bb6c'],
  ['0035_synthetic_document_preview_receipts.sql', 'e99c371055e45f40646e347a215659305d1d277e7c37ad287da2ed846c2ff403'],
  ['0037_protected_user_management.sql', 'fa089a76cbaf1cfd33279dc96e70ef81cb63e0337e8d9918166b738e7340b845'],
  ['0038_single_person_visit_assignment.sql', 'ef77233e6ccb629a8fa9d3b2518a73969156c5c21d78e3c5c8d0d8f5e0a65dc3'],
  ['0039_quote_first_job_conversion.sql', '8fe43deec8fc3328ab27e086527435cf894f840befb3e1db4b5853da43f8eaa1'],
  ['0040_compliance_signing_sessions.sql', '0c6fde43c775d5369ae67bd23d9112411c760b4a44292006324f5d055882291c'],
  ['0041_synthetic_preview_job_record_retention.sql', '975c0f9c0bb314c7c2e31b67d625c8a86e51766d942fc2323b7e8f543e3844b6'],
  ['0042_allow_published_smoke_preview_retention.sql', 'aeab4594190cfd84e40837442d13c1d79ac268752e41e8940c9ca7aa28c143b5'],
  ['0043_manual_job_workflow.sql', 'dbff48a2755d6850be12032afdb14f3e0232c3c244d47d839cf8fa6fb0530dd5'],
  ['0044_asymmetric_pair_bootstrap_roles.sql', 'c617846fabda1502c3ce06093e778c37d6089b3692f23bd34fc2d68316d64df6'],
  ['0045_website_enquiry_lifecycle.sql', '07c3e30ebd876694f9b6cbfd889babb99ccbda5d60d868907b0ed8dd17c2372b'],
  ['0047_job_operational_data.sql', '7ebf8ad1d8389b7396b26eb2f58a2881b4899a6746d72e7d9af6e003e38e16b4'],
  ['0048_job_technician_attestations.sql', '975eaddd281aebf5bfd8f97af651e9e984e22b018f1b91d11f398f2a32f3dd85'],
  ['0049_compliance_document_issuance.sql', '1d8e3f8c831df5b4dded8dbf4ea21fa72ff44de4e5e779a171456b67607cfcd5'],
  ['0050_signer_grant_audit.sql', 'a96f6b66c38dd4af000ab30a091ff68d34a44739cdf2c8b9568a86f02c9aec87'],
  ['0051_cross_company_participation.sql', 'fcf4e32fab603963cfb8ac316e874cf4c115ba6066511c1b78337945deca4162'],
  ['0052_cross_company_visits_compliance.sql', '47454f381cf78fa414b2720e26782dbf222e0adda423667ba3d7aaa4c0eec15a'],
  ['0053_provider_secret_envelopes.sql', '91d082e30cefa9b6b87b06adb5dd0d35b937f1805bcd9c10f4f40df998498a18'],
  ['0054_compliance_performing_technician.sql', '6a9d54381c91c4620cff60576583eb78646271895c0a7a460955612cefbd7fce'],
] as const;

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Returns verified byte snapshots, not paths to be reread after validation. */
export function loadVerifiedMigrations(dir = migrationsDir): ReadonlyArray<{ name: string; bytes: Buffer }> {
  const names = readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  const expected = G01_MIGRATION_MANIFEST.map(([name]) => name);
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) {
    throw new Error('Unexpected G01 migration inventory; no SQL executed');
  }
  return G01_MIGRATION_MANIFEST.map(([name, digest]) => {
    const bytes = readFileSync(resolve(dir, name));
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error(`G01 migration hash mismatch: ${name}; no SQL executed`);
    }
    return { name, bytes };
  });
}

type VerifiedMigration = { name: string; bytes: Buffer };

/** Plan the dependent pair by name while preserving any later migrations. */
export function planLocalMigrations(verified: readonly VerifiedMigration[]): {
  before: readonly VerifiedMigration[];
  pair: readonly [VerifiedMigration, VerifiedMigration];
  after: readonly VerifiedMigration[];
} {
  const first = verified.findIndex(item => item.name === '0006_g01_privileged_identity_approvals.sql');
  const second = verified.findIndex(item => item.name === '0007_g01_bootstrap_completion.sql');
  if (first < 0 || second !== first + 1 ||
      verified.filter(item => item.name === '0006_g01_privileged_identity_approvals.sql').length !== 1 ||
      verified.filter(item => item.name === '0007_g01_bootstrap_completion.sql').length !== 1) {
    throw new Error('Expected adjacent, unique G01 migrations 0006 and 0007');
  }
  return { before: verified.slice(0, first), pair: [verified[first], verified[second]], after: verified.slice(second + 1) };
}

export async function runLocalMigrations(db: D1Database, options: { disposableTest: true; dir?: string }): Promise<void> {
  if (options?.disposableTest !== true || !isDisposableInMemoryD1(db)) {
    throw new Error('G01 migrations require explicit opt-in and a factory-created in-memory test database; no SQL executed');
  }
  const dir = options.dir ?? migrationsDir;
  const verified = loadVerifiedMigrations(dir);
  // The test-only in-memory adapter executes each exec synchronously on its
  // private SQLite connection. Install the dependent 0006/0007 pair in one
  // explicit transaction and one exec call; never use this as remote D1 proof.
  const { before, pair, after } = planLocalMigrations(verified);
  for (const migration of before) await db.exec(migration.bytes.toString('utf8'));
  try {
    await db.exec(`BEGIN TRANSACTION;\n${pair[0].bytes.toString('utf8')}\n${pair[1].bytes.toString('utf8')}\nCOMMIT;`);
  } catch (error) {
    try { await db.exec('ROLLBACK;'); } catch { /* preserve the original failure */ }
    throw error;
  }
  for (const migration of after) await db.exec(migration.bytes.toString('utf8'));
}
