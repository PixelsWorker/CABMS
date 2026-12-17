/**
 * CABMS Templates & Content Management Repository
 * Scoped to authorized workspaces with per-query membership and privilege verification.
 */

import type { D1Database, D1PreparedStatement } from '../../db/d1.ts';
import type { AuthContext } from '../../types.ts';
import { approvedMembership } from '../../workers/privilegedApproval.ts';

const allowedStaff = `EXISTS (SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role IN ('super_admin','owner_admin','office_staff') AND ${approvedMembership})`;

const allowedApprover = `EXISTS (SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role IN ('super_admin','owner_admin') AND ${approvedMembership})`;

const who = (workspace: string, auth: AuthContext) => [workspace, auth.userId, auth.providerSubjectId];

export interface JobTypeRow {
  id: string;
  workspace_id: string;
  code: string;
  name: string;
  description: string | null;
  brand_id: string;
  status: 'ACTIVE' | 'ARCHIVED' | 'DRAFT';
  current_policy_version_id: string | null;
  version?: string;
  policy_status?: string;
  is_direct_to_invoice?: number;
  forms_required?: string[];
  catalog_forms?: Array<{revision_id:string;title:string;code:string;required:number}>;
  created_at: string;
  updated_at: string;
}

export interface DocumentTemplateRow {
  id: string;
  workspace_id: string;
  code: string;
  name: string;
  template_type: string;
  description: string | null;
  status: 'ACTIVE' | 'ARCHIVED' | 'DRAFT';
  current_revision_id: string | null;
  sample_file_name: string | null;
  mapping_status: string;
  current_version?: string;
  current_content?: string;
  revision_status?: string;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Job Types
// ---------------------------------------------------------------------------

export async function listJobTypes(db: D1Database, workspace: string, auth: AuthContext): Promise<JobTypeRow[]> {
  const sql = `SELECT jt.*, p.version, p.status AS policy_status, p.is_direct_to_invoice
   FROM job_types jt
   LEFT JOIN job_type_compliance_policies p ON p.id = jt.current_policy_version_id
   WHERE jt.workspace_id = ? AND ${allowedStaff}
   ORDER BY jt.created_at ASC, jt.id ASC`;
  const rows = (await db.prepare(sql).bind(workspace, ...who(workspace, auth)).all<JobTypeRow>()).results;
  const catalogAvailable = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='policy_catalog_form_rules'`).first();

  // Populate required forms for each job type's current policy
  for (const jt of rows) {
    if (jt.current_policy_version_id) {
      const forms = await db.prepare(
        `SELECT form_type FROM job_type_required_forms WHERE policy_version_id = ? ORDER BY display_order ASC`
      ).bind(jt.current_policy_version_id).all<{ form_type: string }>();
      jt.forms_required = forms.results.map(f => f.form_type);
      jt.catalog_forms = catalogAvailable ? (await db.prepare(`SELECT r.id AS revision_id,f.title,f.code,c.required FROM policy_catalog_form_rules c JOIN form_revisions r ON r.id=c.form_revision_id AND r.workspace_id=c.workspace_id JOIN form_definitions f ON f.id=r.form_definition_id AND f.workspace_id=r.workspace_id WHERE c.workspace_id=? AND c.policy_version_id=? ORDER BY c.display_order,c.id`).bind(workspace,jt.current_policy_version_id).all<{revision_id:string;title:string;code:string;required:number}>()).results : [];
    } else {
      jt.forms_required = [];
    }
  }
  return rows;
}

export async function getJobType(db: D1Database, workspace: string, auth: AuthContext, id: string) {
  const jt = await db.prepare(
    `SELECT jt.*, p.version, p.status AS policy_status, p.is_direct_to_invoice
     FROM job_types jt
     LEFT JOIN job_type_compliance_policies p ON p.id = jt.current_policy_version_id
     WHERE jt.workspace_id = ? AND jt.id = ? AND ${allowedStaff}`
  ).bind(workspace, id, ...who(workspace, auth)).first<JobTypeRow>();

  if (!jt) return null;

  const policies = await db.prepare(
    `SELECT * FROM job_type_compliance_policies WHERE job_type_id = ? ORDER BY created_at DESC`
  ).bind(id).all<{ id: string; version: string; status: string; is_direct_to_invoice: number; effective_at: string | null }>();
  const catalogTable = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='policy_catalog_form_rules'`).first();

  const policiesWithForms = [];
  for (const pol of policies.results) {
    const forms = await db.prepare(
      `SELECT form_type FROM job_type_required_forms WHERE policy_version_id = ? ORDER BY display_order ASC`
    ).bind(pol.id).all<{ form_type: string }>();
    policiesWithForms.push({
      ...pol,
      formsRequired: forms.results.map(f => f.form_type),
      form_rules: catalogTable ? (await db.prepare(`SELECT form_revision_id,required,display_order FROM policy_catalog_form_rules WHERE workspace_id=? AND policy_version_id=? ORDER BY display_order,id`).bind(workspace,pol.id).all()).results : [],
    });
  }

  return {
    ...jt,
    policies: policiesWithForms,
  };
}

export async function createJobType(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  data: {
    name: string;
    code?: string;
    description?: string;
    brandId: string;
    isDirectToInvoice?: boolean;
    formsRequired?: string[];
    formRules?: Array<{form_revision_id:string;required:boolean}>;
    status?: 'ACTIVE' | 'ARCHIVED' | 'DRAFT';
  }
): Promise<{ id: string; policyId: string } | null> {
  const jtId = `jt-${crypto.randomUUID()}`;
  const polId = `pol-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const code = data.code?.trim() || data.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const isDirectToInvoice = data.isDirectToInvoice ? 1 : 0;
  // All new job types start in DRAFT status with a DRAFT compliance policy
  const initialStatus = 'DRAFT';
  const initialPolicyStatus = 'DRAFT';

  const statements: D1PreparedStatement[] = [
    // 1. Insert Job Type in DRAFT status
    db.prepare(
      `INSERT INTO job_types (id, workspace_id, code, name, description, brand_id, status, current_policy_version_id, created_at, updated_at, created_by, updated_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${allowedStaff}`
    ).bind(jtId, workspace, code, data.name.trim(), data.description?.trim() || null, data.brandId, initialStatus, polId, now, now, auth.userId, auth.userId, ...who(workspace, auth)),

    // 2. Insert Initial Policy in DRAFT status with null approval metadata
    db.prepare(
      `INSERT INTO job_type_compliance_policies (id, job_type_id, version, status, is_direct_to_invoice, completion_rule, effective_at, created_at, updated_at, created_by, approved_by, approved_at)
       VALUES (?, ?, 'v1.0', ?, ?, 'ALL_MANDATORY_FORMS_SIGNED', NULL, ?, ?, ?, NULL, NULL)`
    ).bind(polId, jtId, initialPolicyStatus, isDirectToInvoice, now, now, auth.userId),
  ];

  // 3. Insert required forms if any
  if (!isDirectToInvoice && Array.isArray(data.formsRequired)) {
    for (let i = 0; i < data.formsRequired.length; i++) {
      const formType = data.formsRequired[i];
      statements.push(
        db.prepare(
          `INSERT INTO job_type_required_forms (id, policy_version_id, form_type, required, display_order)
           VALUES (?, ?, ?, 1, ?)`
        ).bind(`rf-${crypto.randomUUID()}`, polId, formType, i + 1)
      );
    }
  }

  for (const [i, rule] of (data.formRules || []).entries()) {
    statements.push(db.prepare(`INSERT INTO policy_catalog_form_rules (id,workspace_id,policy_version_id,form_revision_id,required,display_order) VALUES (?,?,?,?,?,?)`).bind(`pfr-${crypto.randomUUID()}`,workspace,polId,rule.form_revision_id,rule.required ? 1 : 0,i));
  }

  const results = await db.batch(statements);
  if (!results[0] || results[0].meta.changes !== 1) {
    return null;
  }

  return { id: jtId, policyId: polId };
}

export async function updateJobType(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  id: string,
  updates: { name?: string; description?: string; brandId?: string; code?: string }
): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db.prepare(
    `UPDATE job_types
     SET name = COALESCE(?, name),
         description = COALESCE(?, description),
         brand_id = COALESCE(?, brand_id),
         code = COALESCE(?, code),
         updated_at = ?,
         updated_by = ?
     WHERE workspace_id = ? AND id = ? AND ${allowedStaff}`
  ).bind(updates.name?.trim() || null, updates.description?.trim() || null, updates.brandId || null, updates.code?.trim() || null, now, auth.userId, workspace, id, ...who(workspace, auth)).run();

  return res.meta.changes === 1;
}

export async function setJobTypeStatus(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  id: string,
  status: 'ACTIVE' | 'ARCHIVED'
): Promise<boolean> {
  const now = new Date().toISOString();
  // Block premature activation: restoring to ACTIVE requires the current policy to be PUBLISHED
  const res = await db.prepare(
    `UPDATE job_types
     SET status = ?, updated_at = ?, updated_by = ?
     WHERE workspace_id = ? AND id = ? AND ${allowedStaff}
       AND (? != 'ACTIVE' OR EXISTS (
         SELECT 1 FROM job_type_compliance_policies p
         WHERE p.id = job_types.current_policy_version_id AND p.status = 'PUBLISHED'
       ))`
  ).bind(status, now, auth.userId, workspace, id, ...who(workspace, auth), status).run();

  return res.meta.changes === 1;
}

export async function deleteJobTypeDraft(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  id: string
): Promise<{ success: boolean; error?: string }> {
  const target = await db.prepare(
    `SELECT * FROM job_types WHERE workspace_id = ? AND id = ? AND ${allowedStaff}`
  ).bind(workspace, id, ...who(workspace, auth)).first<JobTypeRow>();

  if (!target) return { success: false, error: 'Job type not found' };
  if (target.status !== 'DRAFT') return { success: false, error: 'Only DRAFT job types can be deleted. Use Archive for active job types.' };

  const blockedPolicy = await db.prepare(
    `SELECT 1 FROM job_type_compliance_policies WHERE job_type_id = ? AND status <> 'DRAFT' LIMIT 1`
  ).bind(id).first();
  if (blockedPolicy) return { success: false, error: 'A job type with reviewed or published policy history cannot be deleted. Archive it instead.' };

  const referencedJob = await db.prepare(
    `SELECT 1 FROM compliance_jobs WHERE workspace_id = ? AND job_type_id = ? LIMIT 1`
  ).bind(workspace, id).first();
  if (referencedJob) return { success: false, error: 'Job type is referenced by existing jobs and cannot be deleted. Archive it instead.' };

  const eligible = `EXISTS (
    SELECT 1 FROM job_types jt
    WHERE jt.workspace_id = ? AND jt.id = ? AND jt.status = 'DRAFT'
      AND NOT EXISTS (SELECT 1 FROM compliance_jobs j WHERE j.workspace_id = jt.workspace_id AND j.job_type_id = jt.id)
      AND NOT EXISTS (SELECT 1 FROM job_type_compliance_policies p WHERE p.job_type_id = jt.id AND p.status <> 'DRAFT')
      AND ${allowedStaff}
  )`;
  try {
    const results = await db.batch([
      db.prepare(
        `DELETE FROM policy_catalog_form_rules
         WHERE workspace_id = ?
           AND policy_version_id IN (SELECT id FROM job_type_compliance_policies WHERE job_type_id = ? AND status = 'DRAFT')
           AND ${eligible}`
      ).bind(workspace, id, workspace, id, ...who(workspace, auth)),
      db.prepare(
        `DELETE FROM job_types WHERE workspace_id = ? AND id = ? AND status = 'DRAFT'
           AND NOT EXISTS (SELECT 1 FROM compliance_jobs j WHERE j.workspace_id = job_types.workspace_id AND j.job_type_id = job_types.id)
           AND NOT EXISTS (SELECT 1 FROM job_type_compliance_policies p WHERE p.job_type_id = job_types.id AND p.status <> 'DRAFT')
           AND ${allowedStaff}`
      ).bind(workspace, id, ...who(workspace, auth)),
    ]);
    return { success: results[1]?.meta.changes === 1 };
  } catch {
    return { success: false, error: 'Job type could not be deleted because it has protected or dependent records.' };
  }
}

export async function createJobTypePolicyDraft(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  jobTypeId: string,
  data: {
    isDirectToInvoice?: boolean;
    formsRequired?: string[];
    formRules?: Array<{form_revision_id:string; required:boolean}>;
    base_policy_id?: string;
    basePolicyId?: string;
    mode?: 'ADDITIVE' | 'REPLACE';
  }
): Promise<{ id: string; version: string } | { error: string; code?: string; detail?: string } | null> {
  const jt = await db.prepare(
    `SELECT * FROM job_types WHERE workspace_id = ? AND id = ? AND ${allowedStaff}`
  ).bind(workspace, jobTypeId, ...who(workspace, auth)).first<JobTypeRow>();

  if (!jt) return null;

  const basePolicyId = data.base_policy_id || data.basePolicyId;
  if (basePolicyId && jt.current_policy_version_id && basePolicyId !== jt.current_policy_version_id) {
    return { error: 'STALE_POLICY', code: 'VERSION_CONFLICT', detail: 'The policy draft is based on a policy that is no longer current.' };
  }

  const policies = await db.prepare(
    `SELECT version FROM job_type_compliance_policies WHERE job_type_id = ?`
  ).bind(jobTypeId).all<{ version: string }>();

  const nextVerNum = (policies.results.length + 1).toFixed(1);
  const version = `v${nextVerNum}-draft`;
  const polId = `pol-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const isDirectToInvoice = data.isDirectToInvoice ? 1 : 0;

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO job_type_compliance_policies (id, job_type_id, version, status, is_direct_to_invoice, completion_rule, effective_at, created_at, updated_at, created_by)
       SELECT ?, ?, ?, 'DRAFT', ?, 'ALL_MANDATORY_FORMS_SIGNED', NULL, ?, ?, ? WHERE EXISTS (SELECT 1 FROM job_types WHERE id=? AND workspace_id=?) AND ${allowedStaff}`
    ).bind(polId, jobTypeId, version, isDirectToInvoice, now, now, auth.userId,jobTypeId,workspace,...who(workspace,auth)),
  ];

  // Resolve legacy forms: if formsRequired is omitted, carry forward from predecessor policy
  let finalFormsRequired = data.formsRequired;
  if (finalFormsRequired === undefined && jt.current_policy_version_id) {
    const existingLegacy = await db.prepare(
      `SELECT form_type FROM job_type_required_forms WHERE policy_version_id=? ORDER BY display_order, id`
    ).bind(jt.current_policy_version_id).all<{ form_type: string }>();
    finalFormsRequired = existingLegacy.results.map(r => r.form_type);
  }

  if (!isDirectToInvoice && Array.isArray(finalFormsRequired)) {
    for (let i = 0; i < finalFormsRequired.length; i++) {
      const formType = finalFormsRequired[i];
      const newRuleId = `rf-${crypto.randomUUID()}`;
      statements.push(
        db.prepare(
          `INSERT INTO job_type_required_forms (id, policy_version_id, form_type, required, display_order)
           VALUES (?, ?, ?, 1, ?)`
        ).bind(newRuleId, polId, formType, i + 1)
      );
    }
  }

  // Resolve catalog form rules: preserve existing rules if omitted or in additive mode (F01)
  const catalogAvailable = !!await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='policy_catalog_form_rules'`).first();
  let finalCatalogRules: Array<{ form_revision_id: string; required: boolean }> = [];
  if (catalogAvailable) {
    if (data.formRules === undefined && jt.current_policy_version_id) {
      const existingRules = await db.prepare(
        `SELECT form_revision_id, required FROM policy_catalog_form_rules WHERE workspace_id=? AND policy_version_id=? ORDER BY display_order, id`
      ).bind(workspace, jt.current_policy_version_id).all<{ form_revision_id: string; required: number }>();
      finalCatalogRules = existingRules.results.map(r => ({ form_revision_id: r.form_revision_id, required: r.required === 1 }));
    } else if (data.mode === 'ADDITIVE' && jt.current_policy_version_id) {
      const existingRules = await db.prepare(
        `SELECT form_revision_id, required FROM policy_catalog_form_rules WHERE workspace_id=? AND policy_version_id=? ORDER BY display_order, id`
      ).bind(workspace, jt.current_policy_version_id).all<{ form_revision_id: string; required: number }>();
      const map = new Map<string, boolean>();
      for (const r of existingRules.results) {
        map.set(r.form_revision_id, r.required === 1);
      }
      for (const r of (data.formRules || [])) {
        map.set(r.form_revision_id, r.required);
      }
      finalCatalogRules = Array.from(map.entries()).map(([form_revision_id, required]) => ({ form_revision_id, required }));
    } else if (data.formRules !== undefined) {
      finalCatalogRules = data.formRules;
    }

    for (const [i, rule] of finalCatalogRules.entries()) {
      statements.push(db.prepare(`INSERT INTO policy_catalog_form_rules (id,workspace_id,policy_version_id,form_revision_id,required,display_order) VALUES (?,?,?,?,?,?)`).bind(`pfr-${crypto.randomUUID()}`,workspace,polId,rule.form_revision_id,rule.required ? 1 : 0,i));
    }
  }

  const results = await db.batch(statements);
  if (!results[0] || results[0].meta.changes !== 1) return null;

  return { id: polId, version };
}

export async function submitJobTypePolicyReview(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  jobTypeId: string,
  policyId: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db.prepare(
    `UPDATE job_type_compliance_policies
     SET status = 'REVIEW', updated_at = ?
     WHERE id = ? AND job_type_id = ? AND status = 'DRAFT'
       AND EXISTS (SELECT 1 FROM job_types jt WHERE jt.id = ? AND jt.workspace_id = ? AND ${allowedStaff})`
  ).bind(now, policyId, jobTypeId, jobTypeId, workspace, ...who(workspace, auth)).run();

  return res.meta.changes === 1;
}

export async function approveJobTypePolicy(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  jobTypeId: string,
  policyId: string
): Promise<{ success: boolean; code?: string; error?: string; blockers?: any[] }> {
  const now = new Date().toISOString();
  // Fail closed if catalog constraints are unavailable; do not publish an
  // incompletely understood policy against a partially initialized schema.
  if (!await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='policy_catalog_form_rules'`).first()) {
    return { success: false, code: 'CATALOG_NOT_READY', error: 'Catalog table policy_catalog_form_rules is unavailable.' };
  }

  // Policies with catalog rules can become selectable only where the job
  // creation and pinning guards are installed and every reference is eligible.
  const eligibleCatalog = `NOT EXISTS (
    SELECT 1 FROM policy_catalog_form_rules rule
    WHERE rule.policy_version_id=job_type_compliance_policies.id
      AND (
        NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_create_job')
        OR NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_snapshot')
        OR NOT EXISTS (
          SELECT 1 FROM job_types jt
          JOIN form_revisions r ON r.workspace_id=jt.workspace_id AND r.id=rule.form_revision_id AND r.status='PUBLISHED'
          JOIN form_definitions f ON f.workspace_id=r.workspace_id AND f.id=r.form_definition_id
            AND f.status='ACTIVE' AND f.brand_id=jt.brand_id
          WHERE jt.id=job_type_compliance_policies.job_type_id AND rule.workspace_id=jt.workspace_id
        )
      )
  )`;
  // Only owner_admin and super_admin are authorized to approve policies
  // Strictly require status = 'REVIEW'
  const pol = await db.prepare(
    `SELECT version FROM job_type_compliance_policies
     WHERE id = ? AND job_type_id = ? AND status = 'REVIEW'
       AND ${eligibleCatalog}
       AND EXISTS (SELECT 1 FROM job_types jt WHERE jt.id = ? AND jt.workspace_id = ? AND ${allowedApprover})`
  ).bind(policyId, jobTypeId, jobTypeId, workspace, ...who(workspace, auth)).first<{ version: string }>();

  if (!pol) {
    return { success: false, code: 'APPROVAL_FAILED', error: 'Policy approval requires a reviewed policy, eligible published forms and operational job enforcement for catalog rules.' };
  }

  // Resolve every required legacy code before approval can write. Successor
  // policies first carry forward an explicitly approved predecessor mapping,
  // but only while its revision remains the active form's current publication.
  // New rules without a predecessor mapping still require an exact-code match.
  const jobType = await db.prepare(
    `SELECT brand_id, current_policy_version_id FROM job_types WHERE workspace_id=? AND id=?`
  ).bind(workspace, jobTypeId).first<{ brand_id: string; current_policy_version_id: string | null }>();
  if (!jobType) return { success: false, code: 'APPROVAL_FAILED', error: 'The job type is no longer available.' };

  const requiredLegacyRules = await db.prepare(
    `SELECT l.id, l.form_type
     FROM job_type_required_forms l
     LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=?
     WHERE l.policy_version_id=? AND l.required=1 AND m.legacy_rule_id IS NULL
     ORDER BY l.display_order,l.id`
  ).bind(workspace, policyId).all<{ id: string; form_type: string }>();
  const legacyMappingPlan: Array<{ ruleId: string; formType: string; revisionId: string; predecessorRuleId?: string }> = [];
  const mappingBlockers: Array<{ code: 'LEGACY_MAPPING_REQUIRED'; form_type: string; rule_id: string; candidate_count: number }> = [];

  for (const rule of requiredLegacyRules.results) {
    const predecessor = jobType.current_policy_version_id ? await db.prepare(
      `SELECT old_rule.id AS rule_id, m.revision_id, r.status AS revision_status,
              f.status AS form_status, f.published_revision_id, f.workspace_id, f.brand_id,
              f.code
       FROM job_type_required_forms old_rule
       JOIN compliance_legacy_mappings m ON m.legacy_rule_id=old_rule.id AND m.workspace_id=?
       LEFT JOIN form_revisions r ON r.workspace_id=m.workspace_id AND r.id=m.revision_id
       LEFT JOIN form_definitions f ON f.workspace_id=r.workspace_id AND f.id=r.form_definition_id
       WHERE old_rule.policy_version_id=? AND old_rule.form_type=?
       ORDER BY old_rule.id`
    ).bind(workspace, jobType.current_policy_version_id, rule.form_type).all<{
      rule_id: string; revision_id: string; revision_status: string | null; form_status: string | null;
      published_revision_id: string | null; workspace_id: string | null; brand_id: string | null; code: string | null;
    }>() : { results: [] };
    if (predecessor.results.length > 0) {
      const valid = predecessor.results.length === 1 && predecessor.results[0].revision_status === 'PUBLISHED'
        && predecessor.results[0].form_status === 'ACTIVE'
        && predecessor.results[0].published_revision_id === predecessor.results[0].revision_id
        && predecessor.results[0].workspace_id === workspace
        && predecessor.results[0].brand_id === jobType.brand_id;
      if (!valid) {
        mappingBlockers.push({ code: 'LEGACY_MAPPING_REQUIRED', form_type: rule.form_type, rule_id: rule.id, candidate_count: 0 });
        continue;
      }
      legacyMappingPlan.push({ ruleId: rule.id, formType: rule.form_type, revisionId: predecessor.results[0].revision_id, predecessorRuleId: predecessor.results[0].rule_id });
      continue;
    }

    const candidates = await db.prepare(
      `SELECT r.id AS revision_id
       FROM form_definitions f
       JOIN form_revisions r ON r.workspace_id=f.workspace_id AND r.form_definition_id=f.id
         AND r.id=f.published_revision_id AND r.status='PUBLISHED'
       WHERE f.workspace_id=? AND f.brand_id=? AND f.code=? AND f.status='ACTIVE'
       ORDER BY r.id`
    ).bind(workspace, jobType.brand_id, rule.form_type).all<{ revision_id: string }>();
    if (candidates.results.length !== 1) {
      mappingBlockers.push({ code: 'LEGACY_MAPPING_REQUIRED', form_type: rule.form_type, rule_id: rule.id, candidate_count: candidates.results.length });
      continue;
    }
    legacyMappingPlan.push({ ruleId: rule.id, formType: rule.form_type, revisionId: candidates.results[0].revision_id });
  }

  if (mappingBlockers.length > 0) {
    return {
      success: false,
      code: 'LEGACY_MAPPING_REQUIRED',
      error: 'Every required legacy form code must match exactly one active, published form revision in this workspace and brand.',
      blockers: mappingBlockers,
    };
  }

  const publishedVer = pol.version.replace('-draft', '');
  const mappingPreflightValues: string[] = [];
  const mappingPreflightSql = legacyMappingPlan.map(mapping => {
    if (mapping.predecessorRuleId) {
      mappingPreflightValues.push(mapping.predecessorRuleId, workspace, jobTypeId, mapping.formType, mapping.revisionId, jobType.brand_id);
      return `EXISTS (SELECT 1 FROM compliance_legacy_mappings pm
        JOIN job_type_required_forms old_rule ON old_rule.id=pm.legacy_rule_id
        JOIN form_revisions pr ON pr.workspace_id=pm.workspace_id AND pr.id=pm.revision_id AND pr.status='PUBLISHED'
        JOIN form_definitions pf ON pf.workspace_id=pr.workspace_id AND pf.id=pr.form_definition_id
          AND pf.published_revision_id=pr.id AND pf.status='ACTIVE'
        WHERE pm.legacy_rule_id=? AND pm.workspace_id=?
          AND old_rule.policy_version_id=(SELECT current_policy_version_id FROM job_types WHERE id=?)
          AND old_rule.form_type=? AND pr.id=? AND pf.brand_id=?)`;
    }
    mappingPreflightValues.push(workspace, jobType.brand_id, mapping.formType);
    return `(SELECT count(*) FROM form_definitions f JOIN form_revisions r ON r.workspace_id=f.workspace_id
        AND r.form_definition_id=f.id AND r.id=f.published_revision_id AND r.status='PUBLISHED'
        WHERE f.workspace_id=? AND f.brand_id=? AND f.code=? AND f.status='ACTIVE')=1`;
  }).join(' AND ');

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE job_type_compliance_policies
       SET status = 'PUBLISHED',
           version = ?,
           effective_at = ?,
           approved_by = ?,
           approved_at = ?,
           updated_at = ?
       WHERE id = ? AND job_type_id = ? AND status = 'REVIEW'
         AND ${eligibleCatalog}
         AND EXISTS (SELECT 1 FROM job_types jt WHERE jt.id=job_type_compliance_policies.job_type_id AND jt.workspace_id=? AND jt.status<>'ARCHIVED' AND ${allowedApprover})
         AND (${mappingPreflightSql || '1=1'})`
    ).bind(publishedVer, now, auth.userId, now, now, policyId,jobTypeId,workspace,
      ...who(workspace,auth),
      ...mappingPreflightValues),
    ...legacyMappingPlan.map(mapping => db.prepare(
      `INSERT INTO compliance_legacy_mappings (legacy_rule_id,workspace_id,revision_id,approved_by,approved_at)
       SELECT ?,?,?,?,?
       WHERE EXISTS (SELECT 1 FROM job_type_compliance_policies p WHERE p.id=? AND p.job_type_id=?
         AND p.status='PUBLISHED' AND p.approved_by=? AND p.approved_at=?)
         AND EXISTS (SELECT 1 FROM form_definitions f JOIN form_revisions r ON r.workspace_id=f.workspace_id
           AND r.form_definition_id=f.id AND r.id=f.published_revision_id AND r.status='PUBLISHED'
           WHERE f.workspace_id=? AND f.brand_id=? AND f.status='ACTIVE' AND r.id=?
             ${mapping.predecessorRuleId ? '' : 'AND f.code=?'})
         AND ${mapping.predecessorRuleId
           ? `EXISTS (SELECT 1 FROM compliance_legacy_mappings pm
               JOIN job_type_required_forms old_rule ON old_rule.id=pm.legacy_rule_id
               WHERE pm.legacy_rule_id=? AND pm.workspace_id=? AND pm.revision_id=?
                 AND old_rule.policy_version_id=(SELECT current_policy_version_id FROM job_types WHERE id=?)
                 AND old_rule.form_type=?)`
           : `NOT EXISTS (SELECT 1 FROM job_type_required_forms old_rule
               JOIN compliance_legacy_mappings pm ON pm.legacy_rule_id=old_rule.id AND pm.workspace_id=?
               WHERE old_rule.policy_version_id=(SELECT current_policy_version_id FROM job_types WHERE id=?)
                 AND old_rule.form_type=?)`}`
    ).bind(mapping.ruleId,workspace,mapping.revisionId,auth.userId,now,
      policyId,jobTypeId,auth.userId,now,workspace,jobType.brand_id,mapping.revisionId,
      ...(mapping.predecessorRuleId ? [] : [mapping.formType]),
      ...(mapping.predecessorRuleId
        ? [mapping.predecessorRuleId,workspace,mapping.revisionId,jobTypeId,mapping.formType]
        : [workspace,jobTypeId,mapping.formType]))),
    db.prepare(
      `UPDATE job_types
       SET current_policy_version_id = ?,
           status = CASE WHEN status = 'DRAFT' THEN 'ACTIVE' ELSE status END,
           updated_at = ?,
           updated_by = ?
       WHERE id = ? AND workspace_id = ? AND status<>'ARCHIVED'
         AND EXISTS (SELECT 1 FROM job_type_compliance_policies p WHERE p.id=? AND p.job_type_id=job_types.id
           AND p.status='PUBLISHED' AND p.approved_by=? AND p.approved_at=?)
         AND NOT EXISTS (SELECT 1 FROM job_type_required_forms l
           LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=job_types.workspace_id
           WHERE l.policy_version_id=? AND l.required=1 AND m.legacy_rule_id IS NULL)
         AND ${allowedApprover}`
    ).bind(policyId, now, auth.userId, jobTypeId, workspace,policyId,auth.userId,now,policyId,...who(workspace,auth)),
  ];

  const results = await db.batch(statements);
  const ok = results.every(result => result?.meta.changes === 1);
  return ok ? { success: true } : { success: false, code: 'APPROVAL_FAILED', error: 'Failed to update policy and job type in database.' };
}

// ---------------------------------------------------------------------------
// Document Templates
// ---------------------------------------------------------------------------

export async function listTemplates(db: D1Database, workspace: string, auth: AuthContext): Promise<DocumentTemplateRow[]> {
  const sql = `SELECT t.*, r.version AS current_version, r.status AS revision_status, r.content AS current_content
   FROM document_templates t
   LEFT JOIN template_revisions r ON r.id = t.current_revision_id
   WHERE t.workspace_id = ? AND ${allowedStaff}
   ORDER BY t.created_at ASC, t.id ASC`;

  return (await db.prepare(sql).bind(workspace, ...who(workspace, auth)).all<DocumentTemplateRow>()).results;
}

export async function getTemplate(db: D1Database, workspace: string, auth: AuthContext, id: string) {
  const tpl = await db.prepare(
    `SELECT t.*, r.version AS current_version, r.status AS revision_status, r.content AS current_content
     FROM document_templates t
     LEFT JOIN template_revisions r ON r.id = t.current_revision_id
     WHERE t.workspace_id = ? AND t.id = ? AND ${allowedStaff}`
  ).bind(workspace, id, ...who(workspace, auth)).first<DocumentTemplateRow>();

  if (!tpl) return null;

  const revisions = await db.prepare(
    `SELECT * FROM template_revisions WHERE template_id = ? ORDER BY created_at DESC, rowid DESC`
  ).bind(id).all<{ id: string; version: string; status: string; content: string; sample_file_name: string | null; effective_at: string | null; created_at: string; updated_at: string }>();

  const hasOutput = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='template_revision_output'`).first();
  const outputByRevision = new Map<string, TemplateOutputConfig>();
  if (hasOutput) {
    const outputs = await db.prepare(`SELECT o.* FROM template_revision_output o JOIN template_revisions r ON r.id=o.revision_id WHERE o.workspace_id=? AND r.template_id=?`).bind(workspace,id).all<{revision_id:string; category:TemplateOutputConfig['category']; brand_id:string; linked_form_revision_id:string|null; document_type_id:string|null; layout_json:string; dynamic_fields_json:string}>();
    for (const output of outputs.results) outputByRevision.set(output.revision_id,{category:output.category,brand_id:output.brand_id,linked_form_revision_id:output.linked_form_revision_id,document_type_id:output.document_type_id,layout:JSON.parse(output.layout_json),dynamic_fields:JSON.parse(output.dynamic_fields_json)});
  }

  const hydratedRevisions = revisions.results.map(r => ({ ...r, output: outputByRevision.get(r.id) || null }));
  const activeRevision = hydratedRevisions.find(r => r.status === 'DRAFT' || r.status === 'REVIEW')
    || hydratedRevisions.find(r => r.id === tpl.current_revision_id)
    || hydratedRevisions[0];

  return {
    ...tpl,
    output: activeRevision?.output || null,
    revisions: hydratedRevisions,
  };
}

export async function createTemplate(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  data: {
    name: string;
    code?: string;
    templateType: 'QUOTE_TERMS' | 'INVOICE_TERMS' | 'COMPLIANCE_DISCLAIMER' | 'EMAIL_COVER';
    content: string;
    description?: string;
    sampleFileName?: string;
    mappingStatus?: 'Mapped' | 'Pending Review' | 'Unsupported';
    status?: 'ACTIVE' | 'ARCHIVED' | 'DRAFT';
    output?: { category:'Compliance'|'Terms'|'Email'|'Contract'; brand_id:string; linked_form_revision_id?:string|null; document_type_id?:string|null; layout:Record<string,unknown>; dynamic_fields:Record<string,unknown> };
  }
): Promise<{ id: string; revisionId: string; updated_at:string } | null> {
  const tplId = `tpl-${crypto.randomUUID()}`;
  const revId = `rev-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const code = data.code?.trim() || data.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const mappingStatus = data.mappingStatus || 'Mapped';
  // All new document templates start in DRAFT status with a DRAFT revision
  const initialStatus = 'DRAFT';
  const initialRevStatus = 'DRAFT';

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO document_templates (id, workspace_id, code, name, template_type, description, status, current_revision_id, sample_file_name, mapping_status, created_at, updated_at, created_by, updated_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${allowedStaff}`
    ).bind(tplId, workspace, code, data.name.trim(), data.templateType, data.description?.trim() || null, initialStatus, revId, data.sampleFileName || `${code}.docx`, mappingStatus, now, now, auth.userId, auth.userId, ...who(workspace, auth)),

    db.prepare(
      `INSERT INTO template_revisions (id, template_id, version, status, content, sample_file_name, effective_at, created_at, updated_at, created_by, approved_by, approved_at)
       VALUES (?, ?, 'v1.0', ?, ?, ?, NULL, ?, ?, ?, NULL, NULL)`
    ).bind(revId, tplId, initialRevStatus, data.content, data.sampleFileName || `${code}.docx`, now, now, auth.userId),
  ];

  if (data.output) statements.push(db.prepare(`INSERT INTO template_revision_output (revision_id,workspace_id,brand_id,category,linked_form_revision_id,document_type_id,layout_json,dynamic_fields_json) VALUES (?,?,?,?,?,?,?,?)`).bind(revId,workspace,data.output.brand_id,data.output.category,data.output.linked_form_revision_id || null,data.output.document_type_id || null,JSON.stringify(data.output.layout),JSON.stringify(data.output.dynamic_fields)));

  const results = await db.batch(statements);
  if (!results[0] || results[0].meta.changes !== 1) {
    return null;
  }

  return { id: tplId, revisionId: revId, updated_at: now };
}

export async function setTemplateStatus(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  id: string,
  status: 'ACTIVE' | 'ARCHIVED'
): Promise<boolean> {
  const now = new Date().toISOString();
  // Block premature activation: restoring to ACTIVE requires current revision to be PUBLISHED
  const res = await db.prepare(
    `UPDATE document_templates
     SET status = ?, updated_at = ?, updated_by = ?
     WHERE workspace_id = ? AND id = ? AND ${allowedStaff}
       AND (? != 'ACTIVE' OR EXISTS (
         SELECT 1 FROM template_revisions r
         WHERE r.id = document_templates.current_revision_id AND r.status = 'PUBLISHED'
       ))`
  ).bind(status, now, auth.userId, workspace, id, ...who(workspace, auth), status).run();

  return res.meta.changes === 1;
}

export async function deleteTemplateDraft(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  id: string
): Promise<{ success: boolean; error?: string }> {
  const target = await db.prepare(
    `SELECT * FROM document_templates WHERE workspace_id = ? AND id = ? AND ${allowedStaff}`
  ).bind(workspace, id, ...who(workspace, auth)).first<DocumentTemplateRow>();

  if (!target) return { success: false, error: 'Template not found' };
  if (target.status !== 'DRAFT') return { success: false, error: 'Only DRAFT templates can be deleted. Use Archive for active templates.' };

  const draftOnly = `NOT EXISTS (SELECT 1 FROM template_revisions r
    WHERE r.template_id = ? AND r.status <> 'DRAFT')`;
  const statements: D1PreparedStatement[] = [];
  const hasOutput = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='template_revision_output'`).first();
  if (hasOutput) statements.push(db.prepare(`DELETE FROM template_revision_output
      WHERE workspace_id = ? AND revision_id IN (SELECT r.id FROM template_revisions r
        JOIN document_templates t ON t.id = r.template_id
        WHERE t.workspace_id = ? AND t.id = ? AND t.status = 'DRAFT')
        AND ${draftOnly} AND ${allowedStaff}`)
      .bind(workspace, workspace, id, id, ...who(workspace, auth)));
  statements.push(db.prepare(`DELETE FROM document_templates WHERE workspace_id = ? AND id = ?
      AND status = 'DRAFT' AND ${draftOnly} AND ${allowedStaff}`)
      .bind(workspace, id, id, ...who(workspace, auth)));
  const results = await db.batch(statements);

  return { success: (results.at(-1)?.meta.changes ?? 0) > 0 };
}

let lastDraftUpdatedAtMs = 0;

function allocateDraftTimestamp(minAfterIso?: string): string | null {
  let minTime = 0;
  if (minAfterIso !== undefined) {
    const parsed = Date.parse(minAfterIso);
    if (!Number.isFinite(parsed)) return null;
    minTime = parsed + 1;
  }
  const nextTime = Math.max(Date.now(), minTime, lastDraftUpdatedAtMs + 1);
  const nextDate = new Date(nextTime);
  if (!Number.isFinite(nextDate.getTime())) return null;
  const ts = nextDate.toISOString();
  lastDraftUpdatedAtMs = nextTime;
  return ts;
}

export async function createTemplateRevisionDraft(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  templateId: string,
  content: string,
  options?: {
    sampleFileName?: string;
    mappingStatus?: 'Mapped' | 'Pending Review' | 'Unsupported';
    output?: TemplateOutputConfig;
    firstSaveBaseRevisionId?: string | null;
  }
): Promise<{ id: string; version: string; updated_at:string } | null> {
  if (options?.output && options.output.brand_id !== workspace) return null;
  const tpl = await db.prepare(
    `SELECT * FROM document_templates WHERE workspace_id = ? AND id = ? AND status <> 'ARCHIVED' AND ${allowedStaff}`
  ).bind(workspace, templateId, ...who(workspace, auth)).first<DocumentTemplateRow>();

  if (!tpl) return null;

  const revisions = await db.prepare(
    `SELECT version FROM template_revisions WHERE template_id = ?`
  ).bind(templateId).all<{ version: string }>();

  const nextVerNum = (revisions.results.length + 1).toFixed(1);
  const version = `v${nextVerNum}-draft`;
  const revId = `rev-${crypto.randomUUID()}`;
  const now = allocateDraftTimestamp()!;
  const sampleFileName = options?.sampleFileName?.trim() || null;
  const mappingStatus = options?.mappingStatus || null;
  const hasOutput = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='template_revision_output'`).first();

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO template_revisions (id, template_id, version, status, content, sample_file_name, effective_at, created_at, updated_at, created_by)
       SELECT ?, ?, ?, 'DRAFT', ?, ?, NULL, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM document_templates t WHERE t.id = ? AND t.workspace_id = ? AND t.status <> 'ARCHIVED' AND ${allowedStaff}
         AND (? = 0 OR (t.current_revision_id IS ? AND NOT EXISTS (SELECT 1 FROM template_revisions d WHERE d.template_id=t.id AND d.status='DRAFT'))))`
    ).bind(revId, templateId, version, content, sampleFileName ?? tpl.sample_file_name, now, now, auth.userId, templateId, workspace, ...who(workspace, auth), options && 'firstSaveBaseRevisionId' in options ? 1 : 0, options?.firstSaveBaseRevisionId ?? null),
  ];

  if (sampleFileName || mappingStatus) {
    statements.push(
      db.prepare(
        `UPDATE document_templates
         SET sample_file_name = COALESCE(?, sample_file_name),
             mapping_status = COALESCE(?, mapping_status),
             updated_at = ?,
             updated_by = ?
         WHERE id = ? AND workspace_id = ? AND status <> 'ARCHIVED'
           AND EXISTS (SELECT 1 FROM template_revisions r WHERE r.id = ? AND r.template_id = ? AND r.status = 'DRAFT' AND r.updated_at = ?)
           AND changes() = 1
           AND ${allowedStaff}`
      ).bind(sampleFileName, mappingStatus, now, auth.userId, templateId, workspace, revId, templateId, now, ...who(workspace, auth))
    );
  }

  if (hasOutput && options?.output) {
    statements.push(
      db.prepare(
        `INSERT INTO template_revision_output (revision_id, workspace_id, brand_id, category, linked_form_revision_id, document_type_id, layout_json, dynamic_fields_json)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM template_revisions r
           JOIN document_templates t ON t.id = r.template_id
           WHERE r.id = ? AND r.template_id = ? AND r.status = 'DRAFT' AND r.updated_at = ?
             AND t.workspace_id = ? AND t.status <> 'ARCHIVED' AND ${allowedStaff}
         )
           AND changes() = 1`
      ).bind(
        revId,
        workspace,
        options.output.brand_id,
        options.output.category,
        options.output.linked_form_revision_id || null,
        options.output.document_type_id || null,
        JSON.stringify(options.output.layout),
        JSON.stringify(options.output.dynamic_fields),
        revId,
        templateId,
        now,
        workspace,
        ...who(workspace, auth)
      )
    );
  } else if (hasOutput && tpl.current_revision_id) {
    statements.push(
      db.prepare(
        `INSERT INTO template_revision_output (revision_id, workspace_id, brand_id, category, linked_form_revision_id, document_type_id, layout_json, dynamic_fields_json)
         SELECT ?, workspace_id, brand_id, category, linked_form_revision_id, document_type_id, layout_json, dynamic_fields_json
         FROM template_revision_output
         WHERE workspace_id = ? AND revision_id = ? AND changes() = 1`
      ).bind(revId, workspace, tpl.current_revision_id)
    );
  }

  const results = await db.batch(statements);
  if (!results[0] || results[0].meta.changes !== 1) return null;

  return { id: revId, version, updated_at: now };
}

export interface TemplateOutputConfig {
  category: 'Compliance' | 'Terms' | 'Email' | 'Contract';
  brand_id: string;
  linked_form_revision_id?: string | null;
  document_type_id?: string | null;
  layout: Record<string, unknown>;
  dynamic_fields: Record<string, unknown>;
}

const DEFAULT_SIMULATED_SAMPLE_DATA: Record<string, string> = {
  'business.name': 'Solarcell Electrical & Solar',
  'business.abn': '12 345 678 901',
  'customer.name': 'Brisbane Commercial Properties Pty Ltd',
  'customer.email': 'facilities@brisbanecommercial.example',
  'job.id': 'JOB-2026-101',
  'job.title': '10kW Commercial Solar PV System',
  'site.address': '42 Creek Street, Brisbane QLD 4000',
  'technician.name': 'Alex Mercer',
  'quote.total': '$18,450.00 (incl. GST)',
  'date': '2026-11-28',
};

export function renderSimulatedTemplatePreview(
  content: string,
  dynamicFields: Record<string, unknown> = {},
  sampleData: Record<string, string> = {}
): {
  rendered_text: string;
  placeholders_found: string[];
  mapped_fields: Record<string, string>;
  unmapped_placeholders: string[];
  rendering_mode: 'SIMULATED_TEXT_PREVIEW';
  notice: string;
} {
  const placeholders = Array.from(new Set(Array.from(content.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g), m => m[1])));
  const mappedFields = Object.create(null) as Record<string, string>;
  const unmappedPlaceholders: string[] = [];

  for (const key of placeholders) {
    const mappedSource = Object.hasOwn(dynamicFields, key) && typeof dynamicFields[key] === 'string'
      ? (dynamicFields[key] as string)
      : undefined;
    const resolved =
      (Object.hasOwn(sampleData, key) ? sampleData[key] : undefined) ??
      (mappedSource && Object.hasOwn(sampleData, mappedSource) ? sampleData[mappedSource] : undefined) ??
      (mappedSource && Object.hasOwn(DEFAULT_SIMULATED_SAMPLE_DATA, mappedSource) ? DEFAULT_SIMULATED_SAMPLE_DATA[mappedSource] : undefined) ??
      (Object.hasOwn(DEFAULT_SIMULATED_SAMPLE_DATA, key) ? DEFAULT_SIMULATED_SAMPLE_DATA[key] : undefined);
    if (resolved !== undefined) {
      mappedFields[key] = resolved;
    } else {
      unmappedPlaceholders.push(key);
    }
  }

  const renderedText = content.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
    return mappedFields[key] !== undefined ? mappedFields[key] : match;
  });

  return {
    rendered_text: renderedText,
    placeholders_found: placeholders,
    mapped_fields: mappedFields,
    unmapped_placeholders: unmappedPlaceholders,
    rendering_mode: 'SIMULATED_TEXT_PREVIEW',
    notice: 'Simulated/synthetic document rendering — binary DOCX/PDF engine is not installed in this environment.',
  };
}

export async function updateTemplateDraftContent(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  templateId: string,
  revisionId: string,
  expectedUpdatedAt: string,
  content: string | undefined,
  options?: {
    sampleFileName?: string;
    mappingStatus?: 'Mapped' | 'Pending Review' | 'Unsupported';
    output?: TemplateOutputConfig;
  }
): Promise<string | null> {
  // A caller-supplied precondition must match a stored editable draft before
  // it can influence the isolate's monotonic timestamp allocator.
  const existing = await db.prepare(`SELECT r.updated_at FROM template_revisions r
    JOIN document_templates t ON t.id=r.template_id
    WHERE r.id=? AND r.template_id=? AND r.status='DRAFT' AND r.updated_at=?
      AND t.workspace_id=? AND t.status<>'ARCHIVED' AND ${allowedStaff}`)
    .bind(revisionId, templateId, expectedUpdatedAt, workspace, ...who(workspace, auth))
    .first<{updated_at:string}>();
  if (!existing) return null;
  const updatedAt = allocateDraftTimestamp(existing.updated_at);
  if (!updatedAt) return null;
  if (options?.output && options.output.brand_id !== workspace) return null;

  const contentValue = typeof content === 'string' ? content : null;
  const sampleFileName = options?.sampleFileName?.trim() || null;
  const mappingStatus = options?.mappingStatus || null;
  const hasOutput = options?.output
    ? Boolean(await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='template_revision_output'`).first())
    : false;

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE template_revisions
       SET content = COALESCE(?, content),
           sample_file_name = COALESCE(?, sample_file_name),
           updated_at = ?
       WHERE id = ? AND template_id = ? AND status = 'DRAFT' AND updated_at = ?
         AND EXISTS (
           SELECT 1 FROM document_templates t
           WHERE t.id = template_revisions.template_id
             AND t.workspace_id = ?
             AND t.status <> 'ARCHIVED'
             AND ${allowedStaff}
         )`
    ).bind(contentValue, sampleFileName, updatedAt, revisionId, templateId, expectedUpdatedAt, workspace, ...who(workspace, auth)),
  ];

  if (sampleFileName || mappingStatus) {
    statements.push(
      db.prepare(
        `UPDATE document_templates
         SET sample_file_name = COALESCE(?, sample_file_name),
             mapping_status = COALESCE(?, mapping_status),
             updated_at = ?,
             updated_by = ?
         WHERE id = ? AND workspace_id = ? AND status <> 'ARCHIVED'
           AND EXISTS (
             SELECT 1 FROM template_revisions r
             JOIN document_templates t ON t.id = r.template_id
             WHERE r.id = ? AND r.template_id = ? AND r.status = 'DRAFT' AND r.updated_at = ?
               AND (? IS NULL OR r.content = ?)
               AND t.workspace_id = ? AND t.status <> 'ARCHIVED' AND ${allowedStaff}
           )
           AND changes() = 1`
      ).bind(
        sampleFileName,
        mappingStatus,
        updatedAt,
        auth.userId,
        templateId,
        workspace,
        revisionId,
        templateId,
        updatedAt,
        contentValue,
        contentValue,
        workspace,
        ...who(workspace, auth)
      )
    );
  }

  if (options?.output && hasOutput) {
    statements.push(
      db.prepare(
        `INSERT INTO template_revision_output (
           revision_id, workspace_id, brand_id, category, linked_form_revision_id, document_type_id, layout_json, dynamic_fields_json
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM template_revisions r
           JOIN document_templates t ON t.id = r.template_id
           WHERE r.id = ? AND r.template_id = ? AND r.status = 'DRAFT' AND r.updated_at = ?
             AND (? IS NULL OR r.content = ?)
             AND t.workspace_id = ? AND t.status <> 'ARCHIVED' AND ${allowedStaff}
         )
           AND changes() = 1
         ON CONFLICT(revision_id) DO UPDATE SET
           category = excluded.category,
           linked_form_revision_id = excluded.linked_form_revision_id,
           document_type_id = excluded.document_type_id,
           layout_json = excluded.layout_json,
           dynamic_fields_json = excluded.dynamic_fields_json`
      ).bind(
        revisionId,
        workspace,
        options.output.brand_id,
        options.output.category,
        options.output.linked_form_revision_id || null,
        options.output.document_type_id || null,
        JSON.stringify(options.output.layout),
        JSON.stringify(options.output.dynamic_fields),
        revisionId,
        templateId,
        updatedAt,
        contentValue,
        contentValue,
        workspace,
        ...who(workspace, auth)
      )
    );
  }

  const batchResults = await db.batch(statements);
  if (!batchResults[0] || batchResults[0].meta.changes !== 1) return null;

  return updatedAt;
}

export async function previewTemplate(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  templateId: string,
  options?: {
    revisionId?: string;
    content?: string;
    dynamicFields?: Record<string, unknown>;
    sampleData?: Record<string, string>;
  }
) {
  const tpl = await getTemplate(db, workspace, auth, templateId);
  if (!tpl) return null;

  const targetRev = options?.revisionId
    ? tpl.revisions.find((r: any) => r.id === options.revisionId)
    : tpl.revisions.find((r: any) => r.id === tpl.current_revision_id) || tpl.revisions[0];
  if (options?.revisionId && !targetRev) return null;

  const content = typeof options?.content === 'string' ? options.content : (targetRev?.content ?? tpl.current_content ?? '');
  const revDynamicFields = (targetRev as any)?.output?.dynamic_fields || {};
  const mergedDynamicFields = { ...revDynamicFields, ...(options?.dynamicFields || {}) };

  return {
    template_id: tpl.id,
    template_name: tpl.name,
    revision_id: targetRev?.id || tpl.current_revision_id,
    version: targetRev?.version || tpl.current_version,
    status: targetRev?.status || tpl.revision_status,
    sample_file_name: (targetRev as any)?.sample_file_name || tpl.sample_file_name,
    mapping_status: tpl.mapping_status,
    ...renderSimulatedTemplatePreview(content, mergedDynamicFields, options?.sampleData || {}),
  };
}

export async function submitTemplateRevisionReview(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  templateId: string,
  revisionId: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db.prepare(
    `UPDATE template_revisions
     SET status = 'REVIEW', updated_at = ?
     WHERE id = ? AND template_id = ? AND status = 'DRAFT'
       AND EXISTS (SELECT 1 FROM document_templates t WHERE t.id = ? AND t.workspace_id = ? AND ${allowedStaff})`
  ).bind(now, revisionId, templateId, templateId, workspace, ...who(workspace, auth)).run();

  return res.meta.changes === 1;
}

export async function approveTemplateRevision(
  db: D1Database,
  workspace: string,
  auth: AuthContext,
  templateId: string,
  revisionId: string
): Promise<boolean> {
  const now = new Date().toISOString();
  // Only owner_admin and super_admin are authorized to approve revisions
  // Strictly require status = 'REVIEW'
  const rev = await db.prepare(
    `SELECT version FROM template_revisions
     WHERE id = ? AND template_id = ? AND status = 'REVIEW'
       AND EXISTS (SELECT 1 FROM document_templates t WHERE t.id = ? AND t.workspace_id = ? AND ${allowedApprover})`
  ).bind(revisionId, templateId, templateId, workspace, ...who(workspace, auth)).first<{ version: string }>();

  if (!rev) return false;

  const publishedVer = rev.version.replace('-draft', '');

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE template_revisions
       SET status = 'PUBLISHED',
           version = ?,
           effective_at = ?,
           approved_by = ?,
           approved_at = ?,
           updated_at = ?
       WHERE id = ? AND template_id=? AND status = 'REVIEW'
         AND EXISTS (SELECT 1 FROM document_templates t WHERE t.id=template_revisions.template_id AND t.workspace_id=? AND t.status<>'ARCHIVED' AND ${allowedApprover})`
    ).bind(publishedVer, now, auth.userId, now, now, revisionId,templateId,workspace,...who(workspace,auth)),
    db.prepare(
      `UPDATE document_templates
       SET current_revision_id = ?,
           sample_file_name = COALESCE((SELECT sample_file_name FROM template_revisions WHERE id = ?), sample_file_name),
           status = CASE WHEN status = 'DRAFT' THEN 'ACTIVE' ELSE status END,
           updated_at = ?,
           updated_by = ?
       WHERE id = ? AND workspace_id = ? AND status<>'ARCHIVED' AND changes()=1 AND ${allowedApprover}`
    ).bind(revisionId, revisionId, now, auth.userId, templateId, workspace,...who(workspace,auth)),
  ];

  const results = await db.batch(statements);
  return results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1;
}
