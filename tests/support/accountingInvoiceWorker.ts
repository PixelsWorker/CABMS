import type { Env } from '../../backend/types.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import { handleInvoices } from '../../backend/workers/routes/invoices.ts';
import type { InvoiceDependencies } from '../../backend/modules/accounting/invoices/repository.ts';

type TestEnv = Env & {TEST_PUBLIC_JWKS: string};
import { COMPANY_GUID, CUSTOMER_UID } from './accountingInvoiceFixtures.ts';
let workerInstance: string | undefined;

export default {
  async fetch(request: Request, env: TestEnv) {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_PUBLIC_JWKS) return new Response(null, {status: 503});
    const match = /^\/api\/v1\/workspaces\/([a-z_]+)\/compliance-jobs\/([a-z0-9_-]+)\/invoice$/.exec(new URL(request.url).pathname);
    if (!match) return new Response(null, {status: 404});
    const identity = createAuthenticationService(async input => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target !== 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') throw new Error('Unexpected synthetic identity request');
      return Response.json(JSON.parse(env.TEST_PUBLIC_JWKS));
    });
    const dependencies: InvoiceDependencies = {
      now: () => new Date('2026-12-02T01:00:00Z'),
      resolveCustomerIdentity: async (workspaceId, customerId) =>
        workspaceId === 'solarcell' && customerId === 'invoice-test-customer' ? {companyGuid: COMPANY_GUID, customerUid: CUSTOMER_UID} : null,
      provider: {
        mode: 'synthetic',
        async createInvoice(workspaceId, id, input) {
          if (workspaceId !== 'solarcell' || input.companyGuid !== COMPANY_GUID) return {kind: 'rejected', code: 'CONNECTION_CHANGED'};
          if (input.lines.reduce((subtotal, line) => subtotal + line.lineTotalMinor, 0) !== input.subtotalMinor) {
            return {kind: 'rejected', code: 'INVALID_INVOICE'};
          }
          if (input.lines[0].description === 'Fixture provider rejected') {
            return {kind: 'rejected', code: 'INVALID_REQUEST', proof: 'MYOB_HTTP_400_REQUIRED'};
          }
          if (input.lines[0].description === 'Fixture not dispatched') {
            return {kind: 'not_dispatched', code: 'REFRESH_IN_PROGRESS'};
          }
          const receipt = {uid: id, customerUid: input.customerUid, number: 'FIXTURE-' + id.slice(0, 8),
            rowVersion: '1', reference: input.reference, dueDate: input.dueDate, subtotalMinor: input.subtotalMinor,
            taxMinor: input.taxMinor, totalMinor: input.totalMinor, balanceDueMinor: input.totalMinor, paymentState: 'unpaid' as const};
          await env.DB.prepare('INSERT INTO invoice_test_receipts(uid,reference,receipt_json) VALUES(?,?,?)')
            .bind(receipt.uid, receipt.reference, JSON.stringify(receipt)).run();
          if (input.lines[0].description === 'Fixture ambiguous') throw new Error('Synthetic response lost after receipt');
          return {kind: 'confirmed', receipt};
        },
        async lookupInvoice(workspaceId, expected) {
          if (workspaceId !== 'solarcell' || expected.companyGuid !== COMPANY_GUID) return {kind: 'rejected', code: 'CONNECTION_CHANGED'};
          const record = await (expected.uid ? env.DB.prepare('SELECT receipt_json FROM invoice_test_receipts WHERE uid=?').bind(expected.uid)
            : env.DB.prepare('SELECT receipt_json FROM invoice_test_receipts WHERE reference=?').bind(expected.reference)).first<{receipt_json: string}>();
          return record ? {kind: 'confirmed', receipt: JSON.parse(record.receipt_json)} : {kind: 'not_found'};
        },
      },
    };
    const response = await handleInvoices(request, env, match[1], match[2], crypto.randomUUID(), identity, dependencies);
    response.headers.set('X-Test-Worker-Instance', workerInstance ??= crypto.randomUUID());
    return response;
  },
};
