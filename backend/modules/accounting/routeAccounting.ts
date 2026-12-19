import type { AuthenticationService } from '../../workers/auth.ts';
import { authorizeWorkspaceAccess } from '../../workers/auth.ts';
import { accessDeniedResponse, authenticationRequiredResponse, createProblemResponse } from '../../workers/problem.ts';
import { approvedMembership } from '../../workers/privilegedApproval.ts';
import { handleInvoices } from '../../workers/routes/invoices.ts';
import { InvoiceProblem } from './invoices/repository.ts';
import { MyobCustomerOperations } from './myob/customerOperations.ts';
import {
  beginProductionOAuth,
  beginProductionCompanyDiscovery,
  completeProductionOAuth,
  completeProductionCompanyDiscovery,
  confirmProductionCompanyIdentity,
  createProductionMyobReadTransport,
  createProductionReadOnlyProvider,
  getProductionStatus,
  ProductionMyobError,
  validateProductionOAuthConfig,
  validateProductionDiscoveryConfig,
  type ProductionMyobEnvironment,
} from './myob/production.ts';
import { createWorkspaceMyobConnection, handleMyobSandbox, type MyobSandboxEnvironment } from './myob/routes.ts';
import { MyobError } from './myob/security.ts';
import type { AccountingInvoiceProvider } from './provider.ts';

interface AccountingEnvironment extends MyobSandboxEnvironment, Omit<ProductionMyobEnvironment, 'MYOB_ACCOUNTING_MODE'> {
  MYOB_SANDBOX_TEST_INVOICE_JOB_IDS?: string;
}

const disconnectedProvider: AccountingInvoiceProvider = {
  mode: 'sandbox',
  async createInvoice() {
    return { kind: 'rejected', code: 'DISCONNECTED' };
  },
  async lookupInvoice() {
    return { kind: 'rejected', code: 'DISCONNECTED' };
  },
};

const customerActions = {
  status: 'customer-status',
  sync: 'customer-sync',
  reconcile: 'customer-reconcile',
  reference: 'customer-reference',
  'reference-grant': 'customer-reference-grant',
} as const;

function allowsTestInvoice(env: AccountingEnvironment, workspace: string, jobId: string) {
  if (env.MYOB_SANDBOX_WORKSPACE !== workspace || env.MYOB_SANDBOX_APPROVED_WRITES !== 'true') return false;
  const approved = env.MYOB_SANDBOX_TEST_INVOICE_JOB_IDS?.split(',').map(id => id.trim()) ?? [];
  return approved.includes(jobId);
}

async function handleProductionMyobRoute(
  request: Request,
  env: AccountingEnvironment,
  workspace: string,
  action: 'status' | 'authorize' | 'callback' | 'customer-status' | 'customer-write' | 'account-options' | 'tax-code-options' | 'policy-settings',
  requestId: string,
  authentication: AuthenticationService,
  customerId?: string,
): Promise<Response> {
  const auth = await authentication.authenticateRequest(env.DB, request, env,
    action === 'status' ? { requestId, route: 'myob/status' } : undefined);
  if (!auth) return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  const member = await authorizeWorkspaceAccess(env.DB, workspace, auth);
  if (!member || member.role === 'technician') {
    return accessDeniedResponse('MYOB access is restricted to authorized workspace staff', requestId);
  }
  if ((action === 'account-options' || action === 'tax-code-options' || action === 'policy-settings') && !['owner_admin', 'super_admin'].includes(member.role)) {
    return accessDeniedResponse('MYOB accounting option reads are restricted to workspace administrators', requestId);
  }
  if ((action === 'account-options' || action === 'tax-code-options') && request.method !== 'GET') {
    return createProblemResponse(403, 'WRITE_DISABLED', 'write-disabled', 'Write Disabled', 'Production MYOB writes are disabled.', requestId);
  }
  if (action === 'policy-settings' && request.method !== 'GET' && request.method !== 'PUT') {
    return new Response('Method Not Allowed', { status: 405, headers: { 'X-Request-Id': requestId } });
  }
  const config = validateProductionOAuthConfig(env);
  const discoveryConfig = validateProductionDiscoveryConfig(env);
  if (action === 'status' || action === 'customer-status' || action === 'account-options' || action === 'tax-code-options' || action === 'policy-settings') {
    try {
    if (action === 'policy-settings') {
      // Workspace invoice policy is a CABMS settings update. It never invokes MYOB writes.
      if (request.method === 'GET') {
        const [policy, issuers, company] = await Promise.all([
          env.DB.prepare(`SELECT workspace_id,company_guid,legal_issuer_id,legal_issuer_version,issuer_abn,timezone,due_days,
              sales_account_uid,gst_tax_code_uid,gst_free_tax_code_uid,version,enabled
            FROM accounting_invoice_policy WHERE workspace_id=?`).bind(workspace).first<Record<string, unknown>>(),
          env.DB.prepare(`SELECT id,legal_issuer_name,abn,version FROM legal_issuers WHERE workspace_id=? ORDER BY legal_issuer_name,id`)
            .bind(workspace).all<{id: string; legal_issuer_name: string; abn: string; version: number}>(),
          env.DB.prepare(`SELECT company_guid FROM accounting_production_company WHERE singleton_id=1`)
            .first<{company_guid: string}>(),
        ]);
        return Response.json({ policy: policy ?? null, legal_issuers: issuers.results, company_guid: company?.company_guid ?? null },
          { headers: { 'X-Request-Id': requestId } });
      }
      if (request.method !== 'PUT') return new Response('Method Not Allowed', { status: 405, headers: { 'X-Request-Id': requestId } });
      if (!config) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
      const status = await getProductionStatus(env.DB, config, workspace);
      if (!status.configured || !status.workspace_granted || !status.company_guid ||
          !['CONNECTED_PRODUCTION', 'EXPIRED'].includes(status.connection_status)) {
        throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'A confirmed company, workspace grant, and production connection are required.');
      }
      const input = await request.json().catch(() => null) as {
        expected_version?: unknown; legal_issuer_id?: unknown; sales_account_uid?: unknown;
        gst_tax_code_uid?: unknown; gst_free_tax_code_uid?: unknown; timezone?: unknown; due_days?: unknown; enabled?: unknown;
      } | null;
      if (!input || (input.expected_version !== null && !Number.isInteger(input.expected_version)) ||
          typeof input.legal_issuer_id !== 'string' || typeof input.sales_account_uid !== 'string' ||
          typeof input.gst_tax_code_uid !== 'string' ||
          (input.gst_free_tax_code_uid !== null && typeof input.gst_free_tax_code_uid !== 'string') ||
          typeof input.timezone !== 'string' || input.timezone.length > 100 ||
          !Number.isInteger(input.due_days) || Number(input.due_days) < 0 || Number(input.due_days) > 90 ||
          typeof input.enabled !== 'boolean') {
        throw new ProductionMyobError('INVALID_ACCOUNTING_POLICY', 400, 'Accounting settings are incomplete or invalid.');
      }
      try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }); }
      catch { throw new ProductionMyobError('INVALID_ACCOUNTING_POLICY', 400, 'Accounting timezone is invalid.'); }
      const legal = await env.DB.prepare(`SELECT id,legal_issuer_name,abn,version FROM legal_issuers WHERE workspace_id=? AND id=?`)
        .bind(workspace, input.legal_issuer_id).first<{id: string; legal_issuer_name: string; abn: string; version: number}>();
      const issuerAbn = legal?.abn.replaceAll(' ', '');
      if (!legal || !/^\d{11}$/.test(issuerAbn ?? '')) {
        throw new ProductionMyobError('INVALID_ACCOUNTING_POLICY', 400, 'Select a saved workspace legal issuer with a valid ABN.');
      }
      const testEnv = env.ENVIRONMENT === 'test' ? env as unknown as Record<string, string | undefined> : undefined;
      const transport = createProductionMyobReadTransport(
        env.DB, config, workspace, auth.userId, undefined,
        testEnv?.MYOB_TEST_OAUTH_BASE_URL || testEnv?.MYOB_TEST_API_BASE_URL
          ? { oauthBaseUrl: testEnv.MYOB_TEST_OAUTH_BASE_URL, apiBaseUrl: testEnv.MYOB_TEST_API_BASE_URL }
          : undefined,
      );
      const [accountsResponse, taxResponse] = await Promise.all([
        transport.fetchWithAutoRefresh('/GeneralLedger/Account?$top=1000'),
        transport.fetchWithAutoRefresh('/GeneralLedger/TaxCode'),
      ]);
      if (!accountsResponse.ok || !taxResponse.ok) throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB accounting options could not be verified.');
      const accounts = await accountsResponse.json() as {Items?: Array<Record<string, unknown>>};
      const taxCodes = await taxResponse.json() as {Items?: Array<Record<string, unknown>>};
      const accountUid = input.sales_account_uid.toLowerCase();
      const taxUid = input.gst_tax_code_uid.toLowerCase();
      const gstFreeUid = input.gst_free_tax_code_uid === null ? null : String(input.gst_free_tax_code_uid).toLowerCase();
      const validAccount = accounts.Items?.some(item => item.UID?.toString().toLowerCase() === accountUid && item.IsActive === true && item.Classification === 'Income');
      const taxUids = new Set((taxCodes.Items ?? []).filter(item => /^[\da-f-]{36}$/i.test(String(item.UID ?? ''))).map(item => String(item.UID).toLowerCase()));
      if (!validAccount || !taxUids.has(taxUid) || (gstFreeUid !== null && !taxUids.has(gstFreeUid))) {
        throw new ProductionMyobError('INVALID_ACCOUNTING_POLICY', 400, 'Choose account and tax code IDs returned by the current MYOB catalogs.');
      }
      const existing = await env.DB.prepare(`SELECT version FROM accounting_invoice_policy WHERE workspace_id=?`).bind(workspace).first<{version: number}>();
      const expectedVersion = input.expected_version === null ? null : Number(input.expected_version);
      if ((existing?.version ?? null) !== expectedVersion) throw new ProductionMyobError('ACCOUNTING_POLICY_CONFLICT', 409, 'Accounting settings changed. Reload before saving.');
      const nextVersion = (existing?.version ?? 0) + 1;
      const now = new Date().toISOString();
      if (!status.company_guid) throw new ProductionMyobError('COMPANY_IDENTITY_REQUIRED', 409, 'Confirm the production company before saving accounting settings.');
      if (existing) {
        await env.DB.prepare(`UPDATE accounting_invoice_policy SET company_guid=?,legal_issuer_id=?,legal_issuer_version=?,issuer_abn=?,
          timezone=?,due_days=?,sales_account_uid=?,gst_tax_code_uid=?,gst_free_tax_code_uid=?,version=?,enabled=?,approved_by=?,approved_at=?
          WHERE workspace_id=? AND version=?`)
          .bind(status.company_guid, legal.id, legal.version, issuerAbn, input.timezone, input.due_days, accountUid, taxUid, gstFreeUid,
            nextVersion, input.enabled ? 1 : 0, auth.userId, now, workspace, existing.version).run();
      } else {
        await env.DB.prepare(`INSERT INTO accounting_invoice_policy(workspace_id,company_guid,legal_issuer_id,legal_issuer_version,issuer_abn,
          timezone,due_days,sales_account_uid,gst_tax_code_uid,gst_free_tax_code_uid,version,enabled,approved_by,approved_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(workspace, status.company_guid, legal.id, legal.version, issuerAbn, input.timezone, input.due_days, accountUid, taxUid,
            gstFreeUid, nextVersion, input.enabled ? 1 : 0, auth.userId, now).run();
      }
      const saved = await env.DB.prepare(`SELECT workspace_id,company_guid,legal_issuer_id,legal_issuer_version,issuer_abn,timezone,due_days,
          sales_account_uid,gst_tax_code_uid,gst_free_tax_code_uid,version,enabled
        FROM accounting_invoice_policy WHERE workspace_id=?`).bind(workspace).first<Record<string, unknown>>();
      return Response.json({ policy: saved }, { headers: { 'X-Request-Id': requestId } });
    }
    } catch (err) {
      if (err instanceof ProductionMyobError) {
        return createProblemResponse(err.status, err.code, 'production-myob-error', 'Production MYOB Error', err.message, requestId);
      }
      throw err;
    }
    if (action === 'status' || action === 'customer-status' || action === 'account-options' || action === 'tax-code-options') {
    if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { 'X-Request-Id': requestId } });
    }
  } else if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { 'X-Request-Id': requestId } });
  }
  if (action === 'customer-write') {
    return createProblemResponse(403, 'WRITE_DISABLED', 'write-disabled', 'Write Disabled', 'Production MYOB writes are disabled.', requestId);
  }
  try {
    if (action === 'account-options' || action === 'tax-code-options') {
      if (!config) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
      const status = await getProductionStatus(env.DB, config, workspace);
      if (!status.configured || !status.workspace_granted) {
        throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not granted for production MYOB access.');
      }
      if (!['CONNECTED_PRODUCTION', 'EXPIRED'].includes(status.connection_status)) {
        throw new ProductionMyobError('REAUTH_REQUIRED', 409, 'Production MYOB connection requires Super Admin authorization.');
      }
      const testEnv = env.ENVIRONMENT === 'test' ? env as unknown as Record<string, string | undefined> : undefined;
      const transport = createProductionMyobReadTransport(
        env.DB, config, workspace, auth.userId, undefined,
        testEnv?.MYOB_TEST_OAUTH_BASE_URL || testEnv?.MYOB_TEST_API_BASE_URL
          ? { oauthBaseUrl: testEnv.MYOB_TEST_OAUTH_BASE_URL, apiBaseUrl: testEnv.MYOB_TEST_API_BASE_URL }
          : undefined,
      );
      const path = action === 'account-options' ? '/GeneralLedger/Account?$top=1000' : '/GeneralLedger/TaxCode';
      const response = await transport.fetchWithAutoRefresh(path);
      if (!response.ok) throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB accounting options could not be read.');
      const payload = await response.json() as { Items?: unknown };
      if (!Array.isArray(payload.Items)) throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB accounting options response was invalid.');
      if (action === 'account-options') {
        const items = (payload.Items as Array<Record<string, unknown>>).filter(item =>
          item.IsActive === true && item.Classification === 'Income' && typeof item.UID === 'string' && /^[\da-f-]{36}$/i.test(item.UID) &&
          typeof item.Name === 'string' && typeof item.DisplayID === 'string')
          .map(item => ({ uid: item.UID, name: item.Name, display_id: item.DisplayID, classification: item.Classification }));
        return Response.json({ items }, { headers: { 'X-Request-Id': requestId } });
      }
      const items = (payload.Items as Array<Record<string, unknown>>).filter(item =>
        typeof item.UID === 'string' && /^[\da-f-]{36}$/i.test(item.UID) &&
        typeof item.Code === 'string' && typeof item.Description === 'string' && typeof item.Type === 'string')
        .map(item => ({ uid: item.UID, code: item.Code, description: item.Description, type: item.Type, rate: item.Rate ?? null }));
      return Response.json({ items }, { headers: { 'X-Request-Id': requestId } });
    }
    if (action === 'status' || action === 'customer-status') {
      let status = await getProductionStatus(env.DB, config, workspace);
      if (action === 'status' && !status.configured && discoveryConfig) {
        return Response.json({ ...status, company_discovery_available: true }, { headers: { 'X-Request-Id': requestId } });
      }
      if (action === 'customer-status') {
        if (!config) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
        if (!customerId || !status.configured || !status.workspace_granted || !status.company_guid) {
          throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not granted for production MYOB access.');
        }
        if (!['CONNECTED_PRODUCTION', 'EXPIRED'].includes(status.connection_status)) {
          throw new ProductionMyobError('REAUTH_REQUIRED', 409, 'Production MYOB connection requires Super Admin authorization.');
        }
        const link = await env.DB.prepare(
          `SELECT l.provider_uid FROM myob_customer_links l
           JOIN customers c ON c.workspace_id = l.workspace_id AND c.id = l.customer_id
             AND c.version = l.customer_version AND c.sync_status = 'SYNCED' AND c.myob_customer_id = l.provider_uid
           WHERE l.workspace_id = ? AND l.customer_id = ? AND lower(l.company_guid) = lower(?)`,
        ).bind(workspace, customerId, status.company_guid).first<{ provider_uid: string }>();
        if (!link || !/^[\da-f-]{36}$/i.test(link.provider_uid)) {
          throw new ProductionMyobError('CUSTOMER_LINK_NOT_FOUND', 404, 'No verified MYOB customer link exists for this workspace customer.');
        }
        const testEnv = env.ENVIRONMENT === 'test' ? env as unknown as Record<string, string | undefined> : undefined;
        const transport = createProductionMyobReadTransport(
          env.DB,
          config,
          workspace,
          auth.userId,
          undefined,
          testEnv?.MYOB_TEST_OAUTH_BASE_URL || testEnv?.MYOB_TEST_API_BASE_URL
            ? { oauthBaseUrl: testEnv.MYOB_TEST_OAUTH_BASE_URL, apiBaseUrl: testEnv.MYOB_TEST_API_BASE_URL }
            : undefined,
        );
        const response = await transport.fetchWithAutoRefresh(`/Contact/Customer/${link.provider_uid}`);
        if (!response.ok) throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB customer read failed.');
        const providerCustomer = await response.json() as { UID?: unknown };
        if (String(providerCustomer.UID ?? '').toLowerCase() !== link.provider_uid.toLowerCase()) {
          throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB customer identity verification failed.');
        }
        status = await getProductionStatus(env.DB, config, workspace);
        return Response.json({
          mode: 'production',
          connection_status: status.connection_status,
          workspace_granted: status.workspace_granted,
          customer_linked: true,
          read_access_verified: true,
          writes_enabled: false,
        }, { headers: { 'X-Request-Id': requestId } });
      }
      if (action === 'status' && config && ['CONNECTED_PRODUCTION', 'EXPIRED'].includes(status.connection_status) && status.workspace_granted) {
        const testEnv = env.ENVIRONMENT === 'test' ? env as unknown as Record<string, string | undefined> : undefined;
        const transport = createProductionMyobReadTransport(
          env.DB,
          config,
          workspace,
          auth.userId,
          undefined,
          testEnv?.MYOB_TEST_OAUTH_BASE_URL || testEnv?.MYOB_TEST_API_BASE_URL
            ? { oauthBaseUrl: testEnv.MYOB_TEST_OAUTH_BASE_URL, apiBaseUrl: testEnv.MYOB_TEST_API_BASE_URL }
            : undefined,
        );
        const [companyResponse, customerResponse] = await Promise.all([
          transport.fetchWithAutoRefresh('/Company'),
          transport.fetchWithAutoRefresh('/Contact/Customer?$top=1'),
        ]);
        if (!companyResponse.ok || !customerResponse.ok) {
          throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB read access verification failed.');
        }
        const [company, customers] = await Promise.all([
          companyResponse.json() as Promise<{ CompanyName?: unknown }>,
          customerResponse.json() as Promise<{ Items?: unknown }>,
        ]);
        if (String(company.CompanyName ?? '').trim() !== status.company_name || !Array.isArray(customers.Items)) {
          throw new ProductionMyobError('PROVIDER_READ_FAILED', 502, 'MYOB read access verification failed.');
        }
        status = await getProductionStatus(env.DB, config, workspace);
        return Response.json({ ...status, read_access_verified: true }, { headers: { 'X-Request-Id': requestId } });
      }
      return Response.json(action === 'status' ? { ...status, read_access_verified: false } : status, { headers: { 'X-Request-Id': requestId } });
    }
    if (member.role !== 'super_admin') {
      return accessDeniedResponse('Only Super Admin may authorize or complete production MYOB OAuth.', requestId);
    }
    const superAdminRow = await env.DB.prepare(
      `SELECT 1 FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id AND u.disabled = 0
       JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
       JOIN g01_bootstrap_completion bc ON bc.singleton = 1
       JOIN g01_protected_super_admin p ON p.singleton = 1 AND p.user_id = wm.user_id AND p.provider_id = im.provider_id
       JOIN g01_effective_super_admin_uid e ON e.provider_subject_id = im.provider_subject_id
       WHERE wm.workspace_id = ? AND wm.user_id = ? AND im.provider_subject_id = ? AND wm.role = 'super_admin' AND ${approvedMembership}`,
    ).bind(workspace, auth.userId, auth.providerSubjectId).first();
    if (!superAdminRow) {
      return accessDeniedResponse('Protected Super Admin approval is required for production MYOB OAuth.', requestId);
    }
    if (!config && !discoveryConfig) {
      return createProblemResponse(503, 'PRODUCTION_MYOB_NOT_CONFIGURED', 'production-myob-not-configured', 'Production MYOB Not Configured', 'Production MYOB environment configuration is incomplete.', requestId);
    }
    if (action === 'authorize') {
      let authorizeBody: { company_confirmation_receipt?: unknown } = {};
      try { authorizeBody = await request.json() as { company_confirmation_receipt?: unknown }; } catch { authorizeBody = {}; }
      if (typeof authorizeBody.company_confirmation_receipt === 'string') {
        if (!discoveryConfig) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
        const confirmed = await confirmProductionCompanyIdentity(
          env.DB, discoveryConfig, workspace, auth.userId, authorizeBody.company_confirmation_receipt,
        );
        return Response.json(confirmed, { headers: { 'X-Request-Id': requestId } });
      }
      const company = await env.DB.prepare(`SELECT singleton_id FROM accounting_production_company WHERE singleton_id = 1`).first();
      if (!company && discoveryConfig) {
        const started = await beginProductionCompanyDiscovery(discoveryConfig, workspace, auth.userId);
        return Response.json(started, { headers: { 'X-Request-Id': requestId } });
      }
      if (!config) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
      const started = await beginProductionOAuth(env.DB, config, workspace, auth.userId);
      return Response.json(started, { headers: { 'X-Request-Id': requestId } });
    }
    let body: { callback_url?: string } = {};
    try { body = await request.json() as { callback_url?: string }; } catch { body = {}; }
    if (!body.callback_url || typeof body.callback_url !== 'string') {
      return createProblemResponse(400, 'INVALID_CALLBACK_URL', 'invalid-callback-url', 'Invalid Callback', 'callback_url is required.', requestId);
    }
    let cbUrl: URL;
    try {
      cbUrl = new URL(body.callback_url);
    } catch {
      return createProblemResponse(400, 'INVALID_CALLBACK_URL', 'invalid-callback-url', 'Invalid Callback', 'callback_url is malformed.', requestId);
    }
    const callbackUri = config?.callbackUri ?? discoveryConfig?.callbackUri;
    if (!callbackUri) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
    const expectedCb = new URL(callbackUri);
    if (cbUrl.origin !== expectedCb.origin || cbUrl.pathname !== expectedCb.pathname ||
        cbUrl.username || cbUrl.password || cbUrl.hash || cbUrl.searchParams.has('error')) {
      return createProblemResponse(400, 'INVALID_CALLBACK_URL', 'invalid-callback-url', 'Invalid Callback', 'callback_url does not match configured callback.', requestId);
    }
    const code = cbUrl.searchParams.get('code') ?? '';
    const state = cbUrl.searchParams.get('state') ?? '';
    const businessId = cbUrl.searchParams.get('businessId') ?? '';
    const businessName = cbUrl.searchParams.get('businessName') ?? '';
    if (discoveryConfig && state.split('.').length === 2) {
      const oauthBaseUrl = env.ENVIRONMENT === 'test' && (env as unknown as Record<string, string | undefined>).MYOB_TEST_OAUTH_BASE_URL
        ? (env as unknown as Record<string, string>).MYOB_TEST_OAUTH_BASE_URL
        : 'https://secure.myob.com';
      const apiBaseUrl = env.ENVIRONMENT === 'test' && (env as unknown as Record<string, string | undefined>).MYOB_TEST_API_BASE_URL
        ? (env as unknown as Record<string, string>).MYOB_TEST_API_BASE_URL
        : 'https://api.myob.com';
      const discovered = await completeProductionCompanyDiscovery(
        discoveryConfig, workspace, auth.userId, state, code, businessId, businessName,
        async authCode => {
          const res = await fetch(`${oauthBaseUrl}/oauth2/v1/authorize`, {
            method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: discoveryConfig.clientId,
              client_secret: discoveryConfig.clientSecret,
              grant_type: 'authorization_code',
              code: authCode,
              redirect_uri: discoveryConfig.callbackUri,
            }),
          });
          if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
            throw new ProductionMyobError('TOKEN_EXCHANGE_REDIRECT', 502, 'MYOB token exchange redirected unexpectedly.');
          }
          if (!res.ok) throw new ProductionMyobError('TOKEN_EXCHANGE_FAILED', 502, 'MYOB token exchange failed.');
          return res.json() as Promise<{ access_token: string; refresh_token: string; expires_in: number; scope?: string }>;
        },
        Date.now(),
        apiBaseUrl,
      );
      return Response.json(discovered, { headers: { 'X-Request-Id': requestId } });
    }
    if (!config) throw new ProductionMyobError('PRODUCTION_MYOB_NOT_CONFIGURED', 503, 'Production MYOB is not configured.');
    const oauthBaseUrl = env.ENVIRONMENT === 'test' && (env as unknown as Record<string, string | undefined>).MYOB_TEST_OAUTH_BASE_URL
      ? (env as unknown as Record<string, string>).MYOB_TEST_OAUTH_BASE_URL
      : 'https://secure.myob.com';
    const apiBaseUrl = env.ENVIRONMENT === 'test' && (env as unknown as Record<string, string | undefined>).MYOB_TEST_API_BASE_URL
      ? (env as unknown as Record<string, string>).MYOB_TEST_API_BASE_URL
      : 'https://api.myob.com';
    const completed = await completeProductionOAuth(
      env.DB,
      config,
      workspace,
      auth.userId,
      state,
      code,
      businessId,
      businessName,
      async (authCode) => {
        const res = await fetch(`${oauthBaseUrl}/oauth2/v1/authorize`, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            grant_type: 'authorization_code',
            code: authCode,
            redirect_uri: config.callbackUri,
          }),
        });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          throw new ProductionMyobError('TOKEN_EXCHANGE_REDIRECT', 502, 'MYOB token exchange redirected unexpectedly.');
        }
        if (!res.ok) throw new ProductionMyobError('TOKEN_EXCHANGE_FAILED', 502, 'MYOB token exchange failed.');
        return res.json() as Promise<{ access_token: string; refresh_token: string; expires_in: number; scope?: string }>;
      },
      undefined,
      Date.now(),
      apiBaseUrl,
    );
    return Response.json(completed, { headers: { 'X-Request-Id': requestId } });
  } catch (err) {
    if (err instanceof ProductionMyobError) {
      return createProblemResponse(err.status, err.code, 'production-myob-error', 'Production MYOB Error', err.message, requestId);
    }
    throw err;
  }
}

export function routeAccounting(
  request: Request,
  pathname: string,
  env: AccountingEnvironment,
  requestId: string,
  authentication: AuthenticationService,
  connectionFactory: typeof createWorkspaceMyobConnection = createWorkspaceMyobConnection,
): Promise<Response> | null {
  const connectionFor = (scope: AccountingEnvironment, workspace: string) =>
    scope.MYOB_ACCOUNTING_MODE === 'production' ? null : connectionFactory(scope, workspace);
  const connection = /^\/api\/v1\/workspaces\/([\w-]+)\/myob\/(status|authorize|callback)$/.exec(pathname);
  if (connection) {
    const action = connection[2] as 'status' | 'authorize' | 'callback';
    if (env.MYOB_ACCOUNTING_MODE === 'production') {
      return handleProductionMyobRoute(request, env, connection[1], action, requestId, authentication);
    }
    return handleMyobSandbox(request, env, connection[1], action, requestId, undefined, authentication, connectionFor);
  }
  const catalog = /^\/api\/v1\/workspaces\/([\w-]+)\/myob\/catalog\/(accounts|tax-codes)$/.exec(pathname);
  if (catalog && env.MYOB_ACCOUNTING_MODE === 'production') {
    const action = catalog[2] === 'accounts' ? 'account-options' : 'tax-code-options';
    return handleProductionMyobRoute(request, env, catalog[1], action, requestId, authentication);
  }
  const policy = /^\/api\/v1\/workspaces\/([\w-]+)\/myob\/accounting-policy$/.exec(pathname);
  if (policy && env.MYOB_ACCOUNTING_MODE === 'production') {
    return handleProductionMyobRoute(request, env, policy[1], 'policy-settings', requestId, authentication);
  }
  const customer = /^\/api\/v1\/workspaces\/([\w-]+)\/customers\/([\w-]+)\/myob\/(status|sync|reconcile|reference|reference-grant)$/.exec(pathname);
  if (customer) {
    if (env.MYOB_ACCOUNTING_MODE === 'production') {
      const prodAction = customer[3] === 'status' ? 'customer-status' : 'customer-write';
      return handleProductionMyobRoute(request, env, customer[1], prodAction, requestId, authentication, customer[2]);
    }
    const action = customerActions[customer[3] as keyof typeof customerActions];
    return handleMyobSandbox(request, env, customer[1], action, requestId, customer[2], authentication, connectionFor);
  }
  const invoice = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/invoice$/.exec(pathname);
  if (!invoice) return null;

  const [, workspace, jobId] = invoice;
  if (env.MYOB_ACCOUNTING_MODE === 'production') {
    return (async () => {
      const auth = await authentication.authenticateRequest(env.DB, request, env);
      const company = await env.DB.prepare(`SELECT company_guid FROM accounting_production_company WHERE singleton_id = 1`).first<{ company_guid: string }>();
      const grant = await env.DB.prepare(`SELECT enabled FROM accounting_production_workspaces WHERE workspace_id = ?`).bind(workspace).first<{ enabled: number }>();
      const conn = await env.DB.prepare(`SELECT connection_status FROM myob_production_connection WHERE singleton_id = 1`).first<{ connection_status: string }>();
      const config = validateProductionOAuthConfig(env);
      const productionReadiness = {
        schema: Boolean(company),
        identity: Boolean(company?.company_guid),
        mappings: Boolean(grant?.enabled === 1 && conn?.connection_status === 'CONNECTED'),
        writeAuthorization: false as const,
      };
      return handleInvoices(request, env, workspace, jobId, requestId, authentication, {
        executionMode: 'production',
        productionReadiness,
        provider: config ? createProductionReadOnlyProvider(env.DB, config, workspace, auth?.userId ?? '') : disconnectedProvider,
        resolveCustomerIdentity: async (workspaceId, customerId) => {
          if (!company?.company_guid || grant?.enabled !== 1) return null;
          const link = await env.DB.prepare(
            `SELECT myob_customer_uid, myob_display_id FROM myob_customer_links
             WHERE workspace_id = ? AND customer_id = ? AND lower(company_guid) = lower(?)`,
          ).bind(workspaceId, customerId, company.company_guid).first<{ myob_customer_uid: string; myob_display_id: string | null }>();
          if (!link) return null;
          return { customerUid: link.myob_customer_uid, displayId: link.myob_display_id ?? undefined, companyGuid: company.company_guid };
        },
      });
    })();
  }
  let sandbox: ReturnType<typeof createWorkspaceMyobConnection> = null;
  if (env.MYOB_SANDBOX_WORKSPACE === workspace) {
    try {
      sandbox = connectionFor(env, workspace);
    } catch {
      // Safe disconnected state for unconfigured or invalid optional settings.
    }
  }
  const customers = sandbox ? new MyobCustomerOperations(env.DB, sandbox) : null;
  return handleInvoices(request, env, workspace, jobId, requestId, authentication, {
    provider: sandbox?.transport ?? disconnectedProvider,
    executionMode: 'sandbox',
    allowSandboxMutation: (workspaceId, operationJobId) => allowsTestInvoice(env, workspaceId, operationJobId),
    resolveCustomerIdentity: (workspaceId, customerId) =>
      customers?.resolveCustomerIdentity(workspaceId, customerId) ?? Promise.resolve(null),
    prepareIssue: async () => {
      if (!sandbox) throw new InvoiceProblem('DISCONNECTED', 409);
      try {
        await sandbox.accessToken();
      } catch (error) {
        if (!(error instanceof MyobError)) throw error;
        const status = error.code === 'RATE_LIMITED' ? 429 : error.code === 'PROVIDER_UNAVAILABLE' ? 503 : 409;
        throw new InvoiceProblem(error.code, status);
      }
    },
  });
}
