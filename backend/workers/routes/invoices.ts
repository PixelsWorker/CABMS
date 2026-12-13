import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { assertAccountingModeReady, createDraft, InvoiceProblem, invoiceRow, type InvoiceDependencies } from '../../modules/accounting/invoices/repository.ts';
import { invoiceResponse, issueInvoice, refreshInvoice } from '../../modules/accounting/invoices/operations.ts';
import { canRebuildStaleDraft, invoiceRecoveryReason, rebuildStaleDraft, recoverRejectedInvoice } from '../../modules/accounting/invoices/recovery.ts';

const browseRoles = new Set(['office_staff', 'owner_admin', 'super_admin']);
const mutationRoles = new Set(['owner_admin', 'super_admin']);

export async function handleInvoices(request: Request, env: Env, workspace: string, jobId: string, requestId: string,
  authentication: AuthenticationService, dependencies: InvoiceDependencies) {
  const reply = (body: unknown, status = 200) => Response.json(body, {
    status, headers: {'X-Request-Id': requestId, 'Cache-Control': 'no-store'},
  });
  const problem = (code: string, status: number) => reply({code, request_id: requestId}, status);
  try {
    const actor = await authentication.authenticateRequest(env.DB, request, env);
    if (!actor) return problem('AUTHENTICATION_REQUIRED', 401);
    const member = await authorizeWorkspaceAccess(env.DB, workspace, actor);
    if (!member || !browseRoles.has(member.role)) return problem('ACTION_DENIED', 403);
    if (request.method !== 'GET' && request.method !== 'POST') return problem('METHOD_NOT_ALLOWED', 405);
    if (request.method === 'POST' && !mutationRoles.has(member.role)) return problem('ACTION_DENIED', 403);
    if (request.method === 'POST') {
      try { assertAccountingModeReady(dependencies); }
      catch (error) { if (error instanceof InvoiceProblem) return problem(error.code, error.status); throw error; }
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) return problem('JOB_UNAVAILABLE', 404);
    const job = await env.DB.prepare('SELECT status FROM compliance_jobs WHERE workspace_id=? AND id=?')
      .bind(workspace, jobId).first<{status: string}>();
    if (!job) return problem('JOB_UNAVAILABLE', 404);
    if (!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounting_invoices'").first()) {
      return problem('INVOICE_STORAGE_NOT_READY', 503);
    }
    const who = {userId: actor.userId, providerSubjectId: actor.providerSubjectId, role: member.role};
    const now = dependencies.now?.() ?? new Date();
    const existing = await invoiceRow(env.DB, workspace, jobId);
    const view = async (row: NonNullable<typeof existing>) => invoiceResponse(row, now,
      mutationRoles.has(member.role) && await canRebuildStaleDraft(env.DB, row));
    if (request.method === 'GET') return reply({invoice: existing ? await view(existing) : null});

    const command = new URL(request.url).searchParams.get('action');
    if (command === 'recover') {
      if (!existing) return problem('INVOICE_DRAFT_REQUIRED', 409);
      if (request.headers.get('If-Match') !== '"' + existing.version + '"') return problem('INVOICE_VERSION_CHANGED', 412);
      const reason = await invoiceRecoveryReason(request);
      const saved = await recoverRejectedInvoice(env.DB, existing, who, dependencies, reason, now);
      return reply({invoice: await view(saved)});
    }
    if (command === 'rebuild') {
      if (!existing) return problem('INVOICE_DRAFT_REQUIRED', 409);
      if (request.headers.get('If-Match') !== '"' + existing.version + '"') return problem('INVOICE_VERSION_CHANGED', 412);
      const reason = await invoiceRecoveryReason(request);
      const saved = await rebuildStaleDraft(env.DB, existing, who, dependencies, reason, now);
      return reply({invoice: await view(saved)});
    }
    if (request.body) {
      const reader = request.body.getReader();
      if (!(await reader.read()).done) {
        void reader.cancel().catch(() => undefined);
        return problem('INVOICE_BODY_NOT_ACCEPTED', 400);
      }
    }
    if (command === 'draft') {
      const row = await createDraft(env.DB, workspace, jobId, who, dependencies, now);
      return reply({invoice: await view(row)});
    }
    if (command !== 'issue' && command !== 'refresh') return problem('INVOICE_ACTION_INVALID', 400);
    if (!existing) return problem('INVOICE_DRAFT_REQUIRED', 409);
    if (request.headers.get('If-Match') !== '"' + existing.version + '"') return problem('INVOICE_VERSION_CHANGED', 412);
    const saved = command === 'issue' ? await issueInvoice(env.DB, existing, who, dependencies, now) :
      await refreshInvoice(env.DB, existing, who, dependencies, now);
    return reply({invoice: await view(saved)});
  } catch (error) {
    if (error instanceof InvoiceProblem) return problem(error.code, error.status);
    // No credentials, provider response bodies or input values leave the Worker.
    return problem('INVOICE_SERVICE_UNAVAILABLE', 503);
  }
}
