import { createWorker } from '../../backend/index.ts';
import { routeAccounting } from '../../backend/modules/accounting/routeAccounting.ts';
import type { MyobSandboxEnvironment } from '../../backend/modules/accounting/myob/routes.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';

const TEST_COMPANY = '11111111-1111-4111-8111-111111111111';
const TEST_CUSTOMER = '22222222-2222-4222-8222-222222222222';
const TEST_INVOICE = '44444444-4444-4444-8444-444444444444';
type FixtureEnv = MyobSandboxEnvironment & { TEST_PUBLIC_JWKS: string; TEST_SETUP_SECRET: string };
let card: Record<string, unknown> | undefined;
let invoice: Record<string, unknown> | undefined;
let customerCreates = 0;
let invoiceCreates = 0;
let refreshAttempts = 0;
let workerInstance: string | undefined;

const providerFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.href === 'https://secure.myob.com/oauth2/v1/authorize' && init?.method === 'POST') {
    const grant = new URLSearchParams(String(init.body)).get('grant_type');
    if (grant === 'refresh_token' && ++refreshAttempts === 1) {
      return new Response(null, {status: 429, headers: {'Retry-After': '1'}});
    }
    return Response.json({access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600,
      scope: 'sme-company-file sme-contacts-customer sme-sales'});
  }
  if (url.origin !== 'https://api.myob.com') throw new Error('Unexpected provider destination');
  const bank = '/accountright/' + TEST_COMPANY;
  const customerPath = bank + '/Contact/Customer';
  const invoicePath = bank + '/Sale/Invoice/Service';
  if (url.pathname === customerPath && init?.method === 'POST') {
    customerCreates++;
    card = {...JSON.parse(String(init.body)), UID: TEST_CUSTOMER, RowVersion: '1'};
    return Response.json(card, {status: 201});
  }
  if (url.pathname === customerPath) return Response.json({Items: card ? [card] : []});
  if (url.pathname === customerPath + '/' + TEST_CUSTOMER && card) return Response.json(card);
  if (url.pathname === invoicePath && init?.method === 'POST') {
    invoiceCreates++;
    const body = JSON.parse(String(init.body));
    const due = new Date(body.Date + 'Z');
    due.setUTCDate(due.getUTCDate() + body.Terms.BalanceDueDate);
    const subtotal = body.Lines.reduce((total: number, line: {Total: number}) => total + line.Total, 0);
    invoice = {
      UID: TEST_INVOICE, Number: 'QA-TEST-0001', Customer: body.Customer, RowVersion: '1',
      CustomerPurchaseOrderNumber: body.CustomerPurchaseOrderNumber, Terms: {DueDate: due.toISOString()},
      Subtotal: subtotal, TotalTax: 0, TotalAmount: subtotal, BalanceDueAmount: subtotal, Status: 'Open',
    };
    return Response.json(invoice, {status: 201});
  }
  if (url.pathname === invoicePath + '/' + TEST_INVOICE && invoice) {
    return Response.json({...invoice, RowVersion: '2', BalanceDueAmount: 0, Status: 'Closed'});
  }
  throw new Error('Unexpected company or provider operation');
};

export default {
  async fetch(request: Request, env: FixtureEnv) {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_SETUP_SECRET ||
      request.headers.get('X-Test-Setup') !== env.TEST_SETUP_SECRET) return new Response(null, {status: 403});
    if (new URL(request.url).pathname === '/test/accounting-receipt-counts') {
      return Response.json({customerCreates, invoiceCreates});
    }
    const auth = createAuthenticationService(async (input) => {
      if (String(input) !== 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
        throw new Error('Unexpected identity destination');
      }
      return Response.json(JSON.parse(env.TEST_PUBLIC_JWKS));
    });
    const response = await createWorker(auth, Date.now, (req, path, scope, id, service) =>
      routeAccounting(req, path, scope, id, service, providerFetch)).fetch(request, env);
    const result = new Response(response.body, response);
    result.headers.set('X-Test-Worker-Instance', workerInstance ??= crypto.randomUUID());
    return result;
  },
};
