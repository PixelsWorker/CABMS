/**
 * CABMS Worker Route Handlers: Customers & MYOB Sandbox Integration
 *
 * Implements workspace-scoped, D1-backed customer management:
 * - GET    /api/v1/workspaces/:workspaceId/customers
 * - POST   /api/v1/workspaces/:workspaceId/customers
 * - POST   /api/v1/workspaces/:workspaceId/customers/check-duplicate
 * - GET    /api/v1/workspaces/:workspaceId/customers/:customerId
 * - PATCH  /api/v1/workspaces/:workspaceId/customers/:customerId
 * - POST   /api/v1/workspaces/:workspaceId/customers/:customerId/retry-sync
 * - POST   /api/v1/workspaces/:workspaceId/customers/:customerId/reconcile
 */

import type { Env } from '../../types.ts';
import type { D1Database } from '../../db/d1.ts';
import { authorizeWorkspaceAccess, type AuthenticationService, productionAuthenticationService } from '../auth.ts';
import {
  accessDeniedResponse,
  authenticationRequiredResponse,
  createProblemResponse,
  resourceNotFoundResponse,
  validationErrorResponse,
} from '../problem.ts';
import { StructuredLogger } from '../logger.ts';
import { approvedMembership } from '../privilegedApproval.ts';
import { SandboxMyobGateway, type MyobWriteThroughOutcome } from '../../../src/services/myobGateway.ts';

const VALID_BRANDS = new Set(['solarcell', 'smart_home', 'cctv']);
const VALID_OUTCOMES = new Set<MyobWriteThroughOutcome>(['SUCCESS', 'FAILURE', 'UNCERTAIN']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CustomerRow {
  id: string;
  workspace_id: string;
  myob_customer_id: string;
  name: string;
  contact_person: string;
  email: string;
  phone: string;
  billing_address: string;
  sync_status: 'SYNCED' | 'FAILED' | 'UNCERTAIN' | 'PENDING';
  is_recoverable_draft: number;
  notes: string | null;
  myob_sandbox_mode: number;
  myob_provider_kind?: 'SYNTHETIC' | 'SANDBOX';
  last_sync_error: string | null;
  last_synced_at: string | null;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface SyncLogRow {
  id: string;
  operation: string;
  outcome: string;
  myob_card_id: string | null;
  is_sandbox: number;
  actor_user_id: string;
  detail: string | null;
  created_at: string;
}

export interface CustomerApiRecord {
  id: string;
  workspace_id: string;
  myob_customer_id: string;
  name: string;
  contact_person: string;
  email: string;
  phone: string;
  billing_address: string;
  brand_affiliations: string[];
  sync_status: 'SYNCED' | 'FAILED' | 'UNCERTAIN' | 'PENDING';
  is_recoverable_draft: boolean;
  notes: string | null;
  myob_sandbox_mode: boolean;
  sandbox_label: 'SANDBOX_SYNTHETIC' | 'MYOB_SHARED_SANDBOX_04';
  last_sync_error: string | null;
  last_synced_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  activity_history?: Array<{
    timestamp: string;
    action: string;
    actor: string;
    notes?: string;
  }>;
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^0-9]/g, '');
}

async function loadBrandsForCustomers(
  db: D1Database,
  workspaceId: string,
  customerIds: string[]
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (customerIds.length === 0) return map;
  // One parameter is reserved for the workspace; D1 permits 100 in total.
  for (let offset = 0; offset < customerIds.length; offset += 99) {
    const chunk = customerIds.slice(offset, offset + 99);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await db
      .prepare(
        `SELECT customer_id, brand_id FROM customer_brand_affiliations
         WHERE workspace_id = ? AND customer_id IN (${placeholders})
         ORDER BY created_at ASC, brand_id ASC`
      )
      .bind(workspaceId, ...chunk)
      .all<{ customer_id: string; brand_id: string }>();
    for (const row of rows.results) {
      const list = map.get(row.customer_id) ?? [];
      list.push(row.brand_id);
      map.set(row.customer_id, list);
    }
  }
  return map;
}

function formatCustomer(
  row: CustomerRow,
  brands: string[],
  history?: SyncLogRow[]
): CustomerApiRecord {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    myob_customer_id: row.myob_customer_id,
    name: row.name,
    contact_person: row.contact_person,
    email: row.email,
    phone: row.phone,
    billing_address: row.billing_address,
    brand_affiliations: brands,
    sync_status: row.sync_status,
    is_recoverable_draft: row.is_recoverable_draft === 1,
    notes: row.notes,
    myob_sandbox_mode: row.myob_sandbox_mode === 1,
    sandbox_label: row.myob_provider_kind === 'SANDBOX' ? 'MYOB_SHARED_SANDBOX_04' : 'SANDBOX_SYNTHETIC',
    last_sync_error: row.last_sync_error,
    last_synced_at: row.last_synced_at,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(history
      ? {
          activity_history: history.map(h => ({
            timestamp: h.created_at,
            action: `${h.operation} (${h.outcome})${h.myob_card_id ? ` [${h.myob_card_id}]` : ''}`,
            actor: h.actor_user_id,
            ...(h.detail ? { notes: h.detail } : {}),
          })),
        }
      : {}),
  };
}

async function detectDuplicate(
  db: D1Database,
  workspaceId: string,
  candidate: { name?: string; email?: string; phone?: string },
  excludeCustomerId?: string
): Promise<{ isDuplicate: boolean; field?: 'email' | 'phone' | 'name'; matchedCustomer?: CustomerApiRecord }> {
  const normEmail = candidate.email ? candidate.email.trim().toLowerCase() : '';
  const normPhone = candidate.phone ? normalizePhone(candidate.phone.trim()) : '';
  const normName = candidate.name ? candidate.name.trim().toLowerCase() : '';

  const rows = await db
    .prepare('SELECT * FROM customers WHERE workspace_id = ? ORDER BY created_at DESC')
    .bind(workspaceId)
    .all<CustomerRow>();

  for (const row of rows.results) {
    if (excludeCustomerId && row.id === excludeCustomerId) continue;
    let matchedField: 'email' | 'phone' | 'name' | null = null;
    if (normEmail && row.email.trim().toLowerCase() === normEmail) {
      matchedField = 'email';
    } else if (normPhone && normPhone !== '0400000000') {
      const existingPhone = normalizePhone(row.phone);
      if (existingPhone && existingPhone !== '0400000000' && existingPhone === normPhone) {
        matchedField = 'phone';
      }
    } else if (normName && row.name.trim().toLowerCase() === normName) {
      matchedField = 'name';
    }

    if (matchedField) {
      const brands = await loadBrandsForCustomers(db, workspaceId, [row.id]);
      return {
        isDuplicate: true,
        field: matchedField,
        matchedCustomer: formatCustomer(row, brands.get(row.id) ?? []),
      };
    }
  }

  return { isDuplicate: false };
}

function validateBrandAffiliations(raw: unknown, fallbackBrand: string): { brands: string[]; error?: string } {
  if (raw === undefined) {
    return { brands: VALID_BRANDS.has(fallbackBrand) ? [fallbackBrand] : ['solarcell'] };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { brands: [], error: 'brand_affiliations must be a non-empty array of valid brand IDs' };
  }
  const unique: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_BRANDS.has(item)) {
      return { brands: [], error: `Invalid brand affiliation: ${String(item)}` };
    }
    if (!unique.includes(item)) unique.push(item);
  }
  return { brands: unique };
}

async function getCustomerWithDetails(
  db: D1Database,
  workspaceId: string,
  customerId: string
): Promise<CustomerApiRecord | null> {
  const row = await db
    .prepare('SELECT * FROM customers WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, customerId)
    .first<CustomerRow>();
  if (!row) return null;
  const [brandsMap, logs] = await Promise.all([
    loadBrandsForCustomers(db, workspaceId, [row.id]),
    db
      .prepare(
        'SELECT id, operation, outcome, myob_card_id, is_sandbox, actor_user_id, detail, created_at FROM customer_myob_sync_log WHERE workspace_id = ? AND customer_id = ? ORDER BY created_at ASC'
      )
      .bind(workspaceId, row.id)
      .all<SyncLogRow>(),
  ]);
  return formatCustomer(row, brandsMap.get(row.id) ?? [], logs.results);
}

export async function handleCustomers(
  request: Request,
  env: Env,
  workspaceId: string,
  customerId: string | undefined,
  action: string | undefined,
  requestId: string,
  authentication: AuthenticationService = productionAuthenticationService,
  gateway: SandboxMyobGateway = new SandboxMyobGateway()
): Promise<Response> {
  const logger = new StructuredLogger(requestId, workspaceId);
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) {
    return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  }

  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!membership || membership.role === 'technician') {
    return accessDeniedResponse(
      'Technicians are restricted to viewing only the site contact details for their assigned work orders.',
      requestId
    );
  }

  const url = new URL(request.url);
  const method = request.method;
  const reply = (data: unknown, status = 200, extraHeaders?: Record<string, string>) =>
    Response.json(data, { status, headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store', ...(extraHeaders ?? {}) } });

  // Collection routes: /customers and /customers/check-duplicate
  if (!customerId) {
    if (action === 'check-duplicate') {
      if (method !== 'POST') {
        return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only POST is allowed', requestId, undefined, undefined, { Allow: 'POST' });
      }
      let body: unknown;
      try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON payload', [], requestId); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return validationErrorResponse('Request body must be a JSON object', [], requestId);
      }
      const b = body as Record<string, unknown>;
      const dup = await detectDuplicate(
        env.DB,
        workspaceId,
        {
          name: typeof b.name === 'string' ? b.name : undefined,
          email: typeof b.email === 'string' ? b.email : undefined,
          phone: typeof b.phone === 'string' ? b.phone : undefined,
        },
        typeof b.exclude_customer_id === 'string' ? b.exclude_customer_id : undefined
      );
      return reply({
        is_duplicate: dup.isDuplicate,
        ...(dup.field ? { field: dup.field } : {}),
        ...(dup.matchedCustomer ? { matched_customer: dup.matchedCustomer } : {}),
      });
    }

    if (method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const brand = (url.searchParams.get('brand') || '').trim();
      const syncStatus = (url.searchParams.get('sync_status') || '').trim().toUpperCase();
      const paginated = url.searchParams.has('page') || url.searchParams.has('page_size');
      const pageRaw = url.searchParams.get('page');
      const pageSizeRaw = url.searchParams.get('page_size');
      const page = pageRaw === null ? 1 : Number(pageRaw);
      const pageSize = pageSizeRaw === null ? 10 : Number(pageSizeRaw);
      const offset = (page - 1) * pageSize;
      if (paginated && (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || !Number.isSafeInteger(offset))) {
        return validationErrorResponse('Invalid customer pagination', [
          { pointer: '/query/page', code: 'INVALID_PAGE', message: 'page must be a positive integer with a safe offset, and page_size must be between 1 and 100' },
        ], requestId);
      }

      const conditions = ['c.workspace_id = ?'];
      const params: unknown[] = [workspaceId];

      if (q) {
        conditions.push(
          '(LOWER(c.name) LIKE ? OR LOWER(c.email) LIKE ? OR LOWER(c.phone) LIKE ? OR LOWER(c.myob_customer_id) LIKE ? OR LOWER(c.contact_person) LIKE ? OR LOWER(c.id) LIKE ?)'
        );
        const like = `%${q}%`;
        params.push(like, like, like, like, like, like);
      }
      if (syncStatus && ['SYNCED', 'FAILED', 'UNCERTAIN', 'PENDING'].includes(syncStatus)) {
        conditions.push('c.sync_status = ?');
        params.push(syncStatus);
      }
      if (brand && brand !== 'all') {
        if (!VALID_BRANDS.has(brand)) {
          return validationErrorResponse('Invalid brand filter', [{ pointer: '/query/brand', code: 'INVALID_BRAND', message: 'Unknown brand filter' }], requestId);
        }
        conditions.push('EXISTS (SELECT 1 FROM customer_brand_affiliations cba WHERE cba.customer_id = c.id AND cba.workspace_id = c.workspace_id AND cba.brand_id = ?)');
        params.push(brand);
      }

      const rowQuery = paginated
        ? env.DB.prepare(`WITH filtered AS (
            SELECT c.* FROM customers c WHERE ${conditions.join(' AND ')}
          ), page_rows AS (
            SELECT * FROM filtered ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?
          )
          SELECT (SELECT COUNT(*) FROM filtered) AS total, page_rows.*
          FROM (SELECT 1) AS singleton LEFT JOIN page_rows ON 1=1
          ORDER BY page_rows.created_at DESC, page_rows.id ASC`)
            .bind(...params, pageSize, offset)
        : env.DB.prepare(`SELECT c.* FROM customers c WHERE ${conditions.join(' AND ')} ORDER BY c.created_at DESC, c.id ASC`)
            .bind(...params);
      const rows = await rowQuery.all<Omit<CustomerRow, 'id'> & { id: string | null; total?: number | null }>();
      const total = paginated ? Number(rows.results[0]?.total ?? 0) : null;
      const customerRows = rows.results.filter((row): row is CustomerRow & { total?: number | null } => row.id !== null);

      const brandsMap = await loadBrandsForCustomers(
        env.DB,
        workspaceId,
        customerRows.map(r => r.id)
      );

      return reply({
        customers: customerRows.map(r => formatCustomer(r, brandsMap.get(r.id) ?? [])),
        ...(paginated ? { pagination: { page, page_size: pageSize, total, total_pages: Math.ceil(total! / pageSize) } } : {}),
        myob_connection: {
          mode: 'sandbox',
          is_sandbox: true,
          status: 'CONNECTED',
          company_file: 'MYOB Business Sandbox — Shared Synthetic Company File',
        },
      });
    }

    if (method === 'POST') {
      let body: unknown;
      try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON payload', [], requestId); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return validationErrorResponse('Request body must be a JSON object', [], requestId);
      }
      const b = body as Record<string, unknown>;
      const idempotencyKey =
        request.headers.get('Idempotency-Key')?.trim() ||
        (typeof b.idempotency_key === 'string' ? b.idempotency_key.trim() : '') ||
        `create-${crypto.randomUUID()}`;

      const name = typeof b.name === 'string' ? b.name.trim() : '';
      const email = typeof b.email === 'string' ? b.email.trim() : '';
      const contactPerson = typeof b.contact_person === 'string' && b.contact_person.trim() ? b.contact_person.trim() : name;
      const phone = typeof b.phone === 'string' ? b.phone.trim() : '';
      const billingAddress = typeof b.billing_address === 'string' ? b.billing_address.trim() : '';
      const notes = typeof b.notes === 'string' ? b.notes.trim() : null;
      const forceDistinct = b.force_distinct === true;
      const simulatedOutcomeRaw = typeof b.simulated_outcome === 'string' ? b.simulated_outcome : 'SUCCESS';

      const errors: Array<{ pointer: string; code: string; message: string }> = [];
      if (!name || name.length > 160) {
        errors.push({ pointer: '/name', code: 'REQUIRED', message: 'Customer name is required (max 160 chars)' });
      }
      if (!email || !EMAIL_REGEX.test(email) || email.length > 160) {
        errors.push({ pointer: '/email', code: 'INVALID_EMAIL', message: 'A valid customer email is required' });
      }
      if (!VALID_OUTCOMES.has(simulatedOutcomeRaw as MyobWriteThroughOutcome)) {
        errors.push({ pointer: '/simulated_outcome', code: 'INVALID_ENUM', message: 'simulated_outcome must be SUCCESS, FAILURE, or UNCERTAIN' });
      }
      const { brands, error: brandError } = validateBrandAffiliations(b.brand_affiliations, workspaceId);
      if (brandError) {
        errors.push({ pointer: '/brand_affiliations', code: 'INVALID_BRANDS', message: brandError });
      }
      if (errors.length > 0) {
        return validationErrorResponse('Customer validation failed', errors, requestId);
      }

      const requestDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
        name, email, contactPerson, phone, billingAddress, notes, [...brands].sort(), forceDistinct, simulatedOutcomeRaw,
      ])));
      const claimDetail = 'create-v1:' + Array.from(new Uint8Array(requestDigest), byte => byte.toString(16).padStart(2, '0')).join('');
      const existingOperationResponse = async (): Promise<Response | null> => {
        const operation = await env.DB.prepare(
          'SELECT customer_id, operation, detail FROM customer_myob_sync_log WHERE workspace_id=? AND idempotency_key=?'
        ).bind(workspaceId, idempotencyKey).first<{ customer_id: string; operation: string; detail: string | null }>();
        if (!operation) return null;
        if (operation.operation !== 'CREATE' || operation.detail !== claimDetail) {
          return createProblemResponse(409, 'IDEMPOTENCY_KEY_REUSED', 'conflict', 'Conflict', 'The key is already bound to another operation or payload.', requestId);
        }
        const customer = await getCustomerWithDetails(env.DB, workspaceId, operation.customer_id);
        if (!customer || customer.sync_status === 'PENDING') {
          return createProblemResponse(409, 'OPERATION_IN_PROGRESS', 'conflict', 'Conflict', 'The customer operation has been claimed and its outcome is pending.', requestId);
        }
        return reply({ customer, idempotent_replay: true }, 200, { 'X-Idempotent-Replay': 'true' });
      };
      const existingOperation = await existingOperationResponse();
      if (existingOperation) return existingOperation;

      let duplicateSnapshotCount: number | null = null;
      let duplicateSnapshotVersions: number | null = null;
      if (!forceDistinct) {
        // Snapshot before the JS-normalized duplicate review. A concurrent
        // create invalidates it at the write boundary, including Unicode case
        // mappings that SQLite's built-in lower() does not implement.
        const snapshot = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(version),0) AS versions FROM customers WHERE workspace_id=?')
          .bind(workspaceId).first<{ n: number; versions: number }>();
        duplicateSnapshotCount = Number(snapshot?.n ?? 0);
        duplicateSnapshotVersions = Number(snapshot?.versions ?? 0);
        const dup = await detectDuplicate(env.DB, workspaceId, { name, email, phone });
        if (dup.isDuplicate && dup.matchedCustomer) {
          return createProblemResponse(
            409,
            'DUPLICATE_CUSTOMER',
            'duplicate-customer',
            'Potential Customer Duplicate Detected',
            `A customer matching ${dup.field} already exists (${dup.matchedCustomer.name} - ${dup.matchedCustomer.myob_customer_id}).`,
            requestId,
            undefined,
            [{ pointer: `/${dup.field}`, code: 'DUPLICATE_DETECTED', message: `Matches existing customer ${dup.matchedCustomer.id}` }],
            { 'Cache-Control': 'no-store' }
          );
        }
      }

      // Re-verify membership right before write boundary
      const currentMembership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
      if (!currentMembership || currentMembership.role === 'technician') {
        return accessDeniedResponse('Membership or role no longer permits customer writes', requestId);
      }
      const brandMemberships = await Promise.all(
        brands.map(brandId => authorizeWorkspaceAccess(env.DB, brandId, auth))
      );
      if (brandMemberships.some(brandMembership => !brandMembership || brandMembership.role === 'technician')) {
        return accessDeniedResponse('Membership or role does not permit one or more requested brand affiliations', requestId);
      }

      const nowIso = new Date().toISOString();
      const newCustomerId = `CUST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const logId = `SYNC-${crypto.randomUUID()}`;
      const normalizedPhone = normalizePhone(phone);
      const matchPhone = !!normalizedPhone && normalizedPhone !== '0400000000';
      // D1 serializes the batch, so this duplicate check and the insert share one
      // write boundary. The recursive expression applies the same digit-only
      // phone normalization as detectDuplicate, including unusual punctuation.
      const duplicateGuard = forceDistinct ? '' : `AND EXISTS (SELECT COUNT(*) FROM customers WHERE workspace_id=?
        HAVING COUNT(*)=? AND COALESCE(SUM(version),0)=?) AND NOT EXISTS (
        SELECT 1 FROM customers candidate WHERE candidate.workspace_id=? AND (
          lower(trim(candidate.email))=? OR ${matchPhone ? `EXISTS (
            WITH RECURSIVE phone_digits(pos,digits) AS (
              SELECT 1, '' UNION ALL
              SELECT pos+1, digits || CASE WHEN substr(candidate.phone,pos,1) GLOB '[0-9]'
                THEN substr(candidate.phone,pos,1) ELSE '' END
              FROM phone_digits WHERE pos<=length(candidate.phone)
            ) SELECT 1 FROM phone_digits WHERE pos>length(candidate.phone) AND digits=?
          )` : `lower(trim(candidate.name))=?`}
        ))`;
      const duplicateBindings = forceDistinct ? [] : [workspaceId, duplicateSnapshotCount!, duplicateSnapshotVersions!, workspaceId, email.toLowerCase(), matchPhone ? normalizedPhone : name.toLowerCase()];
      const brandWriteGuards = brands.map(() => `EXISTS (SELECT 1 FROM workspace_memberships brand_wm
        JOIN users brand_u ON brand_u.id=brand_wm.user_id AND brand_u.disabled=0
        JOIN user_identity_mappings brand_im ON brand_im.user_id=brand_u.id AND brand_im.provider_id='firebase'
        WHERE brand_wm.workspace_id=? AND brand_wm.user_id=? AND brand_im.provider_subject_id=?
          AND brand_wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership.replaceAll('wm.', 'brand_wm.').replaceAll('im.', 'brand_im.')})`);
      try {
        const [createdClaim] = await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO customers (
              id, workspace_id, myob_customer_id, name, contact_person, email, phone,
              billing_address, sync_status, is_recoverable_draft, notes, myob_sandbox_mode,
              version, created_by, created_at, updated_at
            ) SELECT ?, ?, 'PENDING_MYOB_SYNC', ?, ?, ?, ?, ?, 'PENDING', 1, ?, 1, 1, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
              JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
              WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership}) ${duplicateGuard} AND ${brandWriteGuards.join(' AND ')}`
          ).bind(newCustomerId, workspaceId, name, contactPerson, email, phone, billingAddress, notes, auth.userId, nowIso, nowIso,workspaceId,auth.userId,auth.providerSubjectId,...duplicateBindings,...brands.flatMap(brandId => [brandId,auth.userId,auth.providerSubjectId])),
          ...brands.map(brandId => env.DB.prepare(
            'INSERT INTO customer_brand_affiliations (customer_id, workspace_id, brand_id, created_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM customers WHERE id=? AND workspace_id=?)'
          ).bind(newCustomerId, workspaceId, brandId, nowIso,newCustomerId,workspaceId)),
          env.DB.prepare(
            `INSERT INTO customer_myob_sync_log (
              id, workspace_id, customer_id, idempotency_key, operation, outcome,
              is_sandbox, actor_user_id, request_id, detail, created_at
            ) SELECT ?, ?, ?, ?, 'CREATE', 'UNCERTAIN', 1, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM customers WHERE id=? AND workspace_id=?)`
          ).bind(logId, workspaceId, newCustomerId, idempotencyKey, auth.userId, requestId, claimDetail, nowIso,newCustomerId,workspaceId),
        ]);
        if (createdClaim.meta.changes !== 1) {
          if (!forceDistinct) {
            const dup = await detectDuplicate(env.DB, workspaceId, { name, email, phone });
            if (dup.isDuplicate && dup.matchedCustomer) return createProblemResponse(
              409, 'DUPLICATE_CUSTOMER', 'duplicate-customer', 'Potential Customer Duplicate Detected',
              `A customer matching ${dup.field} already exists (${dup.matchedCustomer.name} - ${dup.matchedCustomer.myob_customer_id}).`,
              requestId, undefined, [{ pointer: `/${dup.field}`, code: 'DUPLICATE_DETECTED', message: `Matches existing customer ${dup.matchedCustomer.id}` }],
              { 'Cache-Control': 'no-store' }
            );
            const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
            if (membership && membership.role !== 'technician') return createProblemResponse(
              409, 'CUSTOMER_DIRECTORY_CHANGED', 'conflict', 'Conflict',
              'The customer directory changed during duplicate review. Retry the request.', requestId
            );
          }
          return accessDeniedResponse('Membership or role no longer permits customer writes',requestId);
        }
      } catch (error) {
        const replay = await existingOperationResponse();
        if (replay) return replay;
        throw error;
      }

      const myobRes = await gateway.writeThroughCustomer(
        workspaceId,
        { name, contactPerson, email, phone, billingAddress, brandAffiliations: brands, notes: notes ?? undefined },
        { idempotencyKey, simulatedOutcome: simulatedOutcomeRaw as MyobWriteThroughOutcome, nowIso }
      ).catch(() => ({
        status: 'UNCERTAIN' as const, myobCustomerId: 'PENDING_MYOB_SYNC', isSandbox: true as const,
        sandboxLabel: 'SANDBOX_SYNTHETIC' as const, idempotencyKey,
        message: 'Sandbox customer outcome could not be confirmed.',
        error: 'Sandbox customer outcome could not be confirmed.', syncedAt: undefined,
      }));

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE customers SET myob_customer_id=?,sync_status=?,is_recoverable_draft=?,last_sync_error=?,last_synced_at=?,updated_at=?
           WHERE id=? AND workspace_id=? AND sync_status='PENDING'`
        ).bind(
          myobRes.myobCustomerId, myobRes.status, myobRes.status === 'SYNCED' ? 0 : 1,
          myobRes.error ?? null, myobRes.syncedAt ?? null, nowIso, newCustomerId, workspaceId
        ),
        env.DB.prepare('UPDATE customer_myob_sync_log SET outcome=?,myob_card_id=? WHERE id=? AND workspace_id=?')
          .bind(myobRes.status === 'PENDING' ? 'UNCERTAIN' : myobRes.status, myobRes.myobCustomerId, logId, workspaceId),
      ]);
      logger.info('CUSTOMER_CREATED', 'Customer persisted with MYOB sandbox write-through', {
        fields: { customer_id: newCustomerId, sync_status: myobRes.status, myob_customer_id: myobRes.myobCustomerId },
      });

      const created = await getCustomerWithDetails(env.DB, workspaceId, newCustomerId);
      return reply({ customer: created, myob_result: myobRes }, 201);
    }

    return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Method not allowed for customers collection', requestId, undefined, undefined, { Allow: 'GET, POST' });
  }

  // Item routes: /customers/:customerId and actions (/retry-sync, /reconcile)
  const existing = await getCustomerWithDetails(env.DB, workspaceId, customerId);
  if (!existing) {
    return resourceNotFoundResponse(`Customer '${customerId}' not found in workspace`, requestId);
  }

  if (action === 'investigations') {
    if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required',requestId);
    const currentAdmin = `EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role IN ('owner_admin','super_admin') AND ${approvedMembership})`;
    const who=[workspaceId,auth.userId,auth.providerSubjectId];
    if (method === 'GET') {
      if (!(await env.DB.prepare(`SELECT 1 WHERE ${currentAdmin}`).bind(...who).first())) return accessDeniedResponse('Permission changed',requestId);
      const [operations,investigations]=await Promise.all([
        env.DB.prepare(`SELECT id,operation,outcome,created_at FROM customer_myob_sync_log WHERE workspace_id=? AND customer_id=? AND outcome='UNCERTAIN' AND ${currentAdmin} ORDER BY created_at DESC`).bind(workspaceId,customerId,...who).all(),
        env.DB.prepare(`SELECT id,sync_log_id,outcome,evidence_reference,actor_user_id,created_at FROM customer_sync_investigations WHERE workspace_id=? AND customer_id=? AND ${currentAdmin} ORDER BY created_at DESC`).bind(workspaceId,customerId,...who).all(),
      ]);
      if (!(await env.DB.prepare(`SELECT 1 WHERE ${currentAdmin}`).bind(...who).first())) return accessDeniedResponse('Permission changed',requestId);
      return reply({customer_status:existing.sync_status,operations:operations.results,investigations:investigations.results});
    }
    if (method !== 'POST') return createProblemResponse(405,'METHOD_NOT_ALLOWED','method-not-allowed','Method Not Allowed','Only GET and POST are supported',requestId);
    let body:unknown;
    try { body=await request.json(); } catch { return validationErrorResponse('Invalid JSON payload',[],requestId); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return validationErrorResponse('A valid investigation is required',[],requestId);
    const data=body as Record<string,unknown>;
    const logId=typeof data.sync_log_id==='string' ? data.sync_log_id.trim() : '';
    const evidence=typeof data.evidence_reference==='string' ? data.evidence_reference.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(logId) || data.evidence_reference !== evidence || !/^CASE-[A-Z0-9][A-Z0-9_-]{0,63}$/.test(evidence) || /TOKEN|SECRET|PASSWORD|BEARER|API[_-]?KEY|QTOK/i.test(evidence)) {
      return validationErrorResponse('Use a non-secret case identifier in the form CASE-EXAMPLE-123',[],requestId);
    }
    const id=`cinv_${crypto.randomUUID()}`; const now=new Date().toISOString();
    const saved=await env.DB.prepare(`INSERT INTO customer_sync_investigations(id,workspace_id,customer_id,sync_log_id,actor_user_id,request_id,outcome,evidence_reference,created_at)
      SELECT ?,?,?,?,?,?,'UNRESOLVED',?,? WHERE EXISTS (SELECT 1 FROM customers c JOIN customer_myob_sync_log l ON l.customer_id=c.id AND l.workspace_id=c.workspace_id
        WHERE c.workspace_id=? AND c.id=? AND c.sync_status='PENDING' AND l.id=? AND l.outcome='UNCERTAIN' AND l.operation IN ('CREATE','RETRY_SYNC')) AND ${currentAdmin}`)
      .bind(id,workspaceId,customerId,logId,auth.userId,requestId,evidence,now,workspaceId,customerId,logId,...who).run();
    if (saved.meta.changes !== 1) return createProblemResponse(409,'INVESTIGATION_STATE_CHANGED','conflict','Conflict','Customer state, operation, or permission changed',requestId);
    return reply({investigation:{id,sync_log_id:logId,outcome:'UNRESOLVED',evidence_reference:evidence,created_at:now}},201);
  }

  if ((action === 'retry-sync' || action === 'reconcile') && existing.sandbox_label === 'MYOB_SHARED_SANDBOX_04') {
    return createProblemResponse(409, 'MYOB_OPERATION_MANAGED', 'conflict', 'Conflict',
      'Use the Shared Sandbox 04 operation controls for this customer.', requestId);
  }

  if (existing.sync_status === 'PENDING' && method !== 'GET') {
    return createProblemResponse(409, 'OPERATION_IN_PROGRESS', 'conflict', 'Conflict', 'The customer operation outcome is pending.', requestId);
  }

  if (!action) {
    if (method === 'GET') {
      return reply({ customer: existing });
    }

    if (method === 'PATCH') {
      let body: unknown;
      try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON payload', [], requestId); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return validationErrorResponse('Request body must be a JSON object', [], requestId);
      }
      const b = body as Record<string, unknown>;
      const nextName = typeof b.name === 'string' ? b.name.trim() : existing.name;
      const nextContact = typeof b.contact_person === 'string' ? b.contact_person.trim() : existing.contact_person;
      const nextEmail = typeof b.email === 'string' ? b.email.trim() : existing.email;
      const nextPhone = typeof b.phone === 'string' ? b.phone.trim() : existing.phone;
      const nextAddress = typeof b.billing_address === 'string' ? b.billing_address.trim() : existing.billing_address;
      const nextNotes = b.notes === undefined ? existing.notes : (typeof b.notes === 'string' ? b.notes.trim() : null);

      const errors: Array<{ pointer: string; code: string; message: string }> = [];
      if (!nextName || nextName.length > 160) {
        errors.push({ pointer: '/name', code: 'REQUIRED', message: 'Customer name is required (max 160 chars)' });
      }
      if (!nextEmail || !EMAIL_REGEX.test(nextEmail) || nextEmail.length > 160) {
        errors.push({ pointer: '/email', code: 'INVALID_EMAIL', message: 'A valid customer email is required' });
      }
      const brandsValidation =
        b.brand_affiliations === undefined
          ? { brands: existing.brand_affiliations }
          : validateBrandAffiliations(b.brand_affiliations, workspaceId);
      if (brandsValidation.error) {
        errors.push({ pointer: '/brand_affiliations', code: 'INVALID_BRANDS', message: brandsValidation.error });
      }
      if (errors.length > 0) {
        return validationErrorResponse('Customer update validation failed', errors, requestId);
      }

      const currentMembership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
      if (!currentMembership || currentMembership.role === 'technician') {
        return accessDeniedResponse('Membership or role no longer permits customer writes', requestId);
      }

      let effectiveBrands = brandsValidation.brands;
      let brandMembershipsToRecheck: string[] = [];
      if (b.brand_affiliations !== undefined) {
        const existingBrands = new Set(existing.brand_affiliations);
        const requestedBrandAdditions = brandsValidation.brands.filter(brandId => !existingBrands.has(brandId));
        const [additionMemberships, existingMemberships] = await Promise.all([
          Promise.all(requestedBrandAdditions.map(brandId => authorizeWorkspaceAccess(env.DB, brandId, auth))),
          Promise.all(existing.brand_affiliations.map(brandId => authorizeWorkspaceAccess(env.DB, brandId, auth))),
        ]);
        if (additionMemberships.some(brandMembership => !brandMembership || brandMembership.role === 'technician')) {
          return accessDeniedResponse('Membership or role does not permit one or more requested brand affiliations', requestId);
        }
        const inaccessibleExistingBrands = existing.brand_affiliations.filter((_, index) =>
          !existingMemberships[index] || existingMemberships[index]?.role === 'technician'
        );
        const authorizedBrandRemovals = existing.brand_affiliations.filter((brandId, index) =>
          !brandsValidation.brands.includes(brandId) &&
          !!existingMemberships[index] && existingMemberships[index]?.role !== 'technician'
        );
        brandMembershipsToRecheck = [...new Set([...requestedBrandAdditions, ...authorizedBrandRemovals])];
        // A caller may edit brands they are eligible for, but cannot discard an
        // existing affiliation owned by another workspace membership scope.
        effectiveBrands = [...new Set([...brandsValidation.brands, ...inaccessibleExistingBrands])];
      }

      if (b.expected_version === undefined) {
        return createProblemResponse(428, 'PRECONDITION_REQUIRED', 'precondition-required', 'Precondition Required',
          'expected_version from the loaded customer is required.', requestId);
      }
      const expectedVersion = b.expected_version;
      if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1) {
        return validationErrorResponse('expected_version must be a positive integer', [], requestId);
      }
      const nowIso = new Date().toISOString();
      const updateLogId = `SYNC-${crypto.randomUUID()}`;
      const staffGuard = `EXISTS (SELECT 1 FROM workspace_memberships wm
        JOIN users u ON u.id=wm.user_id AND u.disabled=0
        JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
        WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
          AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`;
      const brandWriteGuards = brandMembershipsToRecheck.map(() => `EXISTS (SELECT 1 FROM workspace_memberships brand_wm
        JOIN users brand_u ON brand_u.id=brand_wm.user_id AND brand_u.disabled=0
        JOIN user_identity_mappings brand_im ON brand_im.user_id=brand_u.id AND brand_im.provider_id='firebase'
        WHERE brand_wm.workspace_id=? AND brand_wm.user_id=? AND brand_im.provider_subject_id=?
          AND brand_wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership.replaceAll('wm.', 'brand_wm.').replaceAll('im.', 'brand_im.')})`);
      // Record the winning version and permission check inside the same batch.
      const updateStatements = [
        env.DB.prepare(`INSERT INTO customer_myob_sync_log
          (id,workspace_id,customer_id,idempotency_key,operation,outcome,myob_card_id,is_sandbox,actor_user_id,request_id,detail,created_at)
          SELECT ?,?,?,?,'UPDATE',?,?,1,?,?,?,?
          WHERE EXISTS (SELECT 1 FROM customers WHERE workspace_id=? AND id=? AND version=? AND sync_status<>'PENDING')
            AND ${staffGuard}${brandWriteGuards.length ? ` AND ${brandWriteGuards.join(' AND ')}` : ''}`)
          .bind(updateLogId,workspaceId,customerId,`update-${customerId}-${requestId}`,existing.sync_status,
            existing.myob_customer_id,auth.userId,requestId,'Updated customer record and brand affiliations',nowIso,
            workspaceId,customerId,expectedVersion,workspaceId,auth.userId,auth.providerSubjectId,
            ...brandMembershipsToRecheck.flatMap(brandId => [brandId,auth.userId,auth.providerSubjectId])),
        env.DB.prepare(`UPDATE customers
          SET name=?,contact_person=?,email=?,phone=?,billing_address=?,notes=?,version=version+1,updated_at=?
          WHERE workspace_id=? AND id=? AND version=? AND sync_status<>'PENDING'
            AND EXISTS (SELECT 1 FROM customer_myob_sync_log WHERE id=?)`)
          .bind(nextName,nextContact || nextName,nextEmail,nextPhone,nextAddress,nextNotes,nowIso,
            workspaceId,customerId,expectedVersion,updateLogId),
      ];

      if (b.brand_affiliations !== undefined) {
        updateStatements.push(env.DB.prepare(`DELETE FROM customer_brand_affiliations WHERE workspace_id=? AND customer_id=?
          AND EXISTS (SELECT 1 FROM customer_myob_sync_log WHERE id=?)`).bind(workspaceId,customerId,updateLogId));
        for (const brandId of effectiveBrands) {
          updateStatements.push(env.DB.prepare(`INSERT INTO customer_brand_affiliations (customer_id,workspace_id,brand_id,created_at)
            SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM customer_myob_sync_log WHERE id=?)`)
            .bind(customerId,workspaceId,brandId,nowIso,updateLogId));
        }
      }

      const updatedResults = await env.DB.batch(updateStatements);
      if (updatedResults[0]?.meta.changes !== 1 || updatedResults[1]?.meta.changes !== 1) {
        return createProblemResponse(409,'CUSTOMER_EDIT_CONFLICT','conflict','Conflict','Customer or permission changed; reload before editing.',requestId);
      }
      const updated = await getCustomerWithDetails(env.DB, workspaceId, customerId);
      return reply({ customer: updated });
    }

    return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Method not allowed for customer resource', requestId, undefined, undefined, { Allow: 'GET, PATCH' });
  }

  if (action === 'retry-sync') {
    if (method !== 'POST') {
      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only POST is allowed', requestId, undefined, undefined, { Allow: 'POST' });
    }
    let body: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return validationErrorResponse('Invalid JSON payload', [], requestId);
    }

    const idempotencyKey =
      request.headers.get('Idempotency-Key')?.trim() ||
      (typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '') ||
      `retry-${customerId}-${existing.version}`;

    const simulatedOutcome =
      typeof body.simulated_outcome === 'string' && VALID_OUTCOMES.has(body.simulated_outcome as MyobWriteThroughOutcome)
        ? (body.simulated_outcome as MyobWriteThroughOutcome)
        : 'SUCCESS';
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([
      customerId,simulatedOutcome,existing.name,existing.contact_person,existing.email,existing.phone,
      existing.billing_address,[...existing.brand_affiliations].sort(),existing.notes ?? null,
    ])));
    const retryFingerprint='retry-v2:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    const existingSync = await env.DB
      .prepare(`SELECT l.id,l.customer_id,l.operation,l.detail,l.outcome,l.myob_card_id,c.sync_status AS customer_status
        FROM customer_myob_sync_log l JOIN customers c ON c.id=l.customer_id AND c.workspace_id=l.workspace_id
        WHERE l.workspace_id=? AND l.idempotency_key=?`)
      .bind(workspaceId, idempotencyKey)
      .first<{ id: string;customer_id:string;operation:string;detail:string|null;outcome:string;myob_card_id:string|null;customer_status:string }>();
    if (existingSync) {
      if (existingSync.customer_id !== customerId || existingSync.operation !== 'RETRY_SYNC' || existingSync.detail !== retryFingerprint) return createProblemResponse(409,'IDEMPOTENCY_KEY_REUSED','conflict','Conflict','The key is already bound to another operation or payload',requestId);
      if (existingSync.customer_status === 'PENDING') return createProblemResponse(409,'OPERATION_IN_PROGRESS','conflict','Conflict','The customer operation is still unresolved',requestId);
      const current = await getCustomerWithDetails(env.DB,workspaceId,customerId);
      if (!current) return resourceNotFoundResponse('Customer not found',requestId);
      return reply({ customer: current, operation_outcome:existingSync.outcome, operation_myob_card_id:existingSync.myob_card_id, idempotent_replay: true }, 200, { 'X-Idempotent-Replay': 'true' });
    }

    if (existing.sync_status === 'SYNCED') {
      return createProblemResponse(409, 'ALREADY_SYNCED', 'already-synced', 'Conflict', 'Customer is already synced to MYOB sandbox', requestId);
    }

    if (existing.sync_status === 'UNCERTAIN' || existing.sync_status === 'PENDING') {
      return createProblemResponse(409, 'MYOB_RECONCILIATION_REQUIRED', 'conflict', 'Conflict', 'The previous customer sync is unresolved and must be reconciled before retrying', requestId);
    }

    const nowIso = new Date().toISOString();
    const logId=`SYNC-${crypto.randomUUID()}`;
    let claim;
    try {
      [claim] = await env.DB.batch([
      env.DB.prepare(`UPDATE customers SET sync_status='PENDING',version=version+1,updated_at=? WHERE workspace_id=? AND id=? AND sync_status='FAILED' AND version=?
        AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
          JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`)
        .bind(nowIso,workspaceId,customerId,existing.version,workspaceId,auth.userId,auth.providerSubjectId),
      env.DB.prepare(`INSERT INTO customer_myob_sync_log(id,workspace_id,customer_id,idempotency_key,operation,outcome,is_sandbox,actor_user_id,request_id,detail,created_at)
        SELECT ?,?,?,?,'RETRY_SYNC','UNCERTAIN',1,?,?,?,? WHERE changes()=1`)
        .bind(logId,workspaceId,customerId,idempotencyKey,auth.userId,requestId,retryFingerprint,nowIso),
      ]);
    } catch (error) {
      const collision=await env.DB.prepare('SELECT customer_id,operation,detail FROM customer_myob_sync_log WHERE workspace_id=? AND idempotency_key=?')
        .bind(workspaceId,idempotencyKey).first<{customer_id:string;operation:string;detail:string|null}>();
      if (collision) return createProblemResponse(409,collision.customer_id===customerId && collision.operation==='RETRY_SYNC' && collision.detail===retryFingerprint ? 'OPERATION_IN_PROGRESS' : 'IDEMPOTENCY_KEY_REUSED','conflict','Conflict','The operation key is already claimed',requestId);
      throw error;
    }
    if (claim.meta.changes !== 1) return createProblemResponse(409,'OPERATION_IN_PROGRESS','conflict','Conflict','Customer state or permission changed',requestId);
    const myobRes = await gateway.retryCustomerSync(
      workspaceId,
      customerId,
      {
        name: existing.name,
        contactPerson: existing.contact_person,
        email: existing.email,
        phone: existing.phone,
        billingAddress: existing.billing_address,
        brandAffiliations: existing.brand_affiliations,
        notes: existing.notes ?? undefined,
      },
      { idempotencyKey, simulatedOutcome, nowIso }
    ).catch(() => ({status:'UNCERTAIN' as const,myobCustomerId:'PENDING_MYOB_SYNC',isSandbox:true as const,sandboxLabel:'SANDBOX_SYNTHETIC' as const,idempotencyKey,message:'Synthetic customer outcome could not be confirmed.',error:'Synthetic customer outcome could not be confirmed.',syncedAt:undefined}));

    const isDraft = myobRes.status === 'SYNCED' ? 0 : 1;
    const [finishedCustomer, finishedLog] = await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE customers
           SET myob_customer_id = ?, sync_status = ?, is_recoverable_draft = ?,
               last_sync_error = ?, last_synced_at = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ? AND sync_status='PENDING' AND version=?
              AND EXISTS (SELECT 1 FROM customer_myob_sync_log WHERE id=? AND workspace_id=? AND outcome='UNCERTAIN')`
        )
        .bind(
          myobRes.myobCustomerId,
          myobRes.status === 'PENDING' ? 'UNCERTAIN' : myobRes.status,
          isDraft,
          myobRes.error ?? null,
          myobRes.syncedAt ?? existing.last_synced_at,
          nowIso,
          workspaceId,
          customerId,
          existing.version+1,
          logId,
          workspaceId
        ),
      env.DB
        .prepare(
          `UPDATE customer_myob_sync_log SET outcome=?,myob_card_id=? WHERE id=? AND workspace_id=? AND outcome='UNCERTAIN' AND changes()=1`
        )
        .bind(
          myobRes.status === 'PENDING' ? 'UNCERTAIN' : myobRes.status,
          myobRes.myobCustomerId,
          logId,
          workspaceId
        ),
    ]);

    if (finishedCustomer.meta.changes !== 1 || finishedLog.meta.changes !== 1) {
      return createProblemResponse(409,'CUSTOMER_RETRY_UNCERTAIN','conflict','Conflict','Customer state changed during retry; reconcile before continuing.',requestId);
    }

    const updated = await getCustomerWithDetails(env.DB, workspaceId, customerId);
    return reply({ customer: updated, myob_result: myobRes });
  }

  if (action === 'reconcile') {
    if (method !== 'POST') {
      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only POST is allowed', requestId, undefined, undefined, { Allow: 'POST' });
    }
    if (existing.sync_status !== 'UNCERTAIN') {
      return createProblemResponse(409, 'INVALID_STATE', 'invalid-state', 'Conflict', 'Only UNCERTAIN customer drafts can be reconciled', requestId);
    }

    let body: unknown;
    try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON payload', [], requestId); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { confirm_synced?: unknown }).confirm_synced !== 'boolean') {
      return validationErrorResponse('confirm_synced boolean is required', [{ pointer: '/confirm_synced', code: 'REQUIRED', message: 'confirm_synced must be boolean' }], requestId);
    }

    const b = body as { confirm_synced: boolean; myob_customer_id?: string };
    const nowIso = new Date().toISOString();
    const myobRes = await gateway.reconcileUncertainCustomer(
      workspaceId,
      customerId,
      b.confirm_synced,
      typeof b.myob_customer_id === 'string' ? b.myob_customer_id : undefined,
      nowIso
    );

    const idempotencyKey =
      request.headers.get('Idempotency-Key')?.trim() ||
      `reconcile-${customerId}-${existing.version}-${b.confirm_synced ? 'confirm' : 'reject'}`;

    const [reconciled] = await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE customers
           SET myob_customer_id = ?, sync_status = ?, is_recoverable_draft = ?,
               notes = ?, last_synced_at = ?, version = version + 1, updated_at = ?
           WHERE workspace_id = ? AND id = ? AND sync_status='UNCERTAIN' AND version=?
             AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
               JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
               WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`
        )
        .bind(
          myobRes.myobCustomerId,
          myobRes.status,
          b.confirm_synced ? 0 : 1,
          b.confirm_synced ? existing.notes : 'Reconciliation rejected draft as duplicate/unconfirmed.',
          b.confirm_synced ? myobRes.syncedAt ?? nowIso : existing.last_synced_at,
          nowIso,
          workspaceId,
          customerId,
          existing.version,workspaceId,auth.userId,auth.providerSubjectId
        ),
      env.DB
        .prepare(
          `INSERT INTO customer_myob_sync_log (
            id, workspace_id, customer_id, idempotency_key, operation, outcome,
            myob_card_id, is_sandbox, actor_user_id, request_id, detail, created_at
          ) SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE changes()=1`
        )
        .bind(
          `SYNC-${crypto.randomUUID().slice(0, 8)}`,
          workspaceId,
          customerId,
          idempotencyKey,
          b.confirm_synced ? 'RECONCILE_CONFIRM' : 'RECONCILE_REJECT',
          b.confirm_synced ? 'SYNCED' : 'REJECTED',
          myobRes.myobCustomerId,
          auth.userId,
          requestId,
          myobRes.message,
          nowIso
        ),
    ]);

    if (reconciled.meta.changes !== 1) return createProblemResponse(409,'CUSTOMER_STATE_CHANGED','conflict','Conflict','Customer state or permission changed',requestId);

    const updated = await getCustomerWithDetails(env.DB, workspaceId, customerId);
    return reply({ customer: updated, myob_result: myobRes });
  }

  return resourceNotFoundResponse(`Unknown customer action '${action}'`, requestId);
}
