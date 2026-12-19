export interface FakeMyobConfig {
  companyGuid: string;
  clientId: string;
  clientSecret: string;
  companyFileToken: string;
  enableSalesScope?: boolean;
}

export interface FakeMyobReceipts {
  exchanges: number;
  refreshes: number;
  customerReads: number;
  customerWrites: number;
  invoiceReads: number;
  invoiceWrites: number;
}

export class FakeMyobProvider {
  private readonly cfg: FakeMyobConfig;
  private activeAccessToken: string | null = null;
  private activeRefreshToken: string | null = null;
  private tokenGeneration = 0;
  private customers = new Map<string, Record<string, unknown>>();
  private invoices = new Map<string, Record<string, unknown>>();
  private nextId = 1;

  public nextCustomerCreate503AfterPersist = false;
  public nextInvoiceStatusOverride: string | null = null;
  public nextCustomerReadOverride: (() => Response) | null = null;
  public readonly receipts: FakeMyobReceipts = {
    exchanges: 0,
    refreshes: 0,
    customerReads: 0,
    customerWrites: 0,
    invoiceReads: 0,
    invoiceWrites: 0,
  };

  constructor(cfg: FakeMyobConfig) {
    this.cfg = cfg;
  }

  async handle(url: URL, method: string, headers: Headers, bodyText: string): Promise<Response> {
    if (url.origin === 'https://secure.myob.com' && url.pathname === '/oauth2/v1/authorize') {
      if (method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
      const params = new URLSearchParams(bodyText);
      const grantType = params.get('grant_type');
      if (params.get('client_id') !== this.cfg.clientId || params.get('client_secret') !== this.cfg.clientSecret) {
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      }
      const scope = this.cfg.enableSalesScope
        ? 'sme-company-file sme-contacts-customer sme-sales openid offline_access'
        : 'sme-company-file sme-contacts-customer openid offline_access';
      if (grantType === 'authorization_code') {
        this.receipts.exchanges++;
        this.tokenGeneration++;
        this.activeAccessToken = `access-tok-${this.tokenGeneration}`;
        this.activeRefreshToken = `refresh-tok-${this.tokenGeneration}`;
        return Response.json({
          access_token: this.activeAccessToken,
          refresh_token: this.activeRefreshToken,
          expires_in: 60,
          scope,
        });
      }
      if (grantType === 'refresh_token') {
        const provided = params.get('refresh_token');
        if (!this.activeRefreshToken || provided !== this.activeRefreshToken) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        this.receipts.refreshes++;
        this.tokenGeneration++;
        this.activeAccessToken = `access-tok-${this.tokenGeneration}`;
        this.activeRefreshToken = `refresh-tok-${this.tokenGeneration}`;
        return Response.json({
          access_token: this.activeAccessToken,
          refresh_token: this.activeRefreshToken,
          expires_in: 60,
          scope,
        });
      }
      return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
    }

    if (url.origin !== 'https://api.myob.com') {
      return new Response('Forbidden host', { status: 403 });
    }

    // Enforce required MYOB AccountRight v2 headers
    if (headers.get('x-myobapi-version') !== 'v2') {
      return new Response('Missing x-myobapi-version: v2', { status: 400 });
    }
    if (headers.get('x-myobapi-key') !== this.cfg.clientId) {
      return new Response('Invalid x-myobapi-key', { status: 401 });
    }
    if (headers.get('x-myobapi-cftoken') !== this.cfg.companyFileToken) {
      return new Response('Invalid x-myobapi-cftoken', { status: 401 });
    }
    if (!headers.get('accept')?.includes('application/json')) {
      return new Response('Missing Accept: application/json', { status: 400 });
    }
    const auth = headers.get('authorization');
    if (!this.activeAccessToken || auth !== `Bearer ${this.activeAccessToken}`) {
      return Response.json({ Message: 'Invalid or expired access token' }, { status: 401 });
    }

    const customerBase = `/accountright/${this.cfg.companyGuid}/Contact/Customer`;
    const invoiceBase = `/accountright/${this.cfg.companyGuid}/Sale/Invoice/Service`;

    if (url.pathname === customerBase || url.pathname.startsWith(customerBase + '/')) {
      const id = url.pathname.length > customerBase.length ? url.pathname.slice(customerBase.length + 1) : null;
      if (method === 'GET') {
        this.receipts.customerReads++;
        if (this.nextCustomerReadOverride) {
          const override = this.nextCustomerReadOverride;
          this.nextCustomerReadOverride = null;
          return override();
        }
        if (id) {
          const item = this.customers.get(id);
          return item ? Response.json(item) : new Response('Not Found', { status: 404 });
        }
        return Response.json({ Items: [...this.customers.values()] });
      }
      if (method === 'POST') {
        if (!headers.get('content-type')?.includes('application/json')) {
          return new Response('Missing Content-Type: application/json', { status: 400 });
        }
        this.receipts.customerWrites++;
        const payload = JSON.parse(bodyText) as Record<string, unknown>;
        const uid = `22222222-2222-4222-8222-${String(this.nextId++).padStart(12, '0')}`;
        const card = { ...payload, UID: uid, RowVersion: 'v1' };
        this.customers.set(uid, card);
        if (this.nextCustomerCreate503AfterPersist) {
          this.nextCustomerCreate503AfterPersist = false;
          return new Response(null, { status: 503 });
        }
        return Response.json(card, { status: 201 });
      }
      if (method === 'PUT' && id) {
        if (!headers.get('content-type')?.includes('application/json')) {
          return new Response('Missing Content-Type: application/json', { status: 400 });
        }
        this.receipts.customerWrites++;
        const existing = this.customers.get(id);
        if (!existing) return new Response('Not Found', { status: 404 });
        const payload = JSON.parse(bodyText) as Record<string, unknown>;
        if (payload.RowVersion !== existing.RowVersion) return new Response(null, { status: 409 });
        const updated = { ...payload, UID: id, RowVersion: `v${this.nextId++}` };
        this.customers.set(id, updated);
        return new Response(null, { status: 204 });
      }
    }

    if (url.pathname === invoiceBase || url.pathname.startsWith(invoiceBase + '/')) {
      const id = url.pathname.length > invoiceBase.length ? url.pathname.slice(invoiceBase.length + 1) : null;
      if (method === 'GET') {
        this.receipts.invoiceReads++;
        if (id) {
          const item = this.invoices.get(id);
          if (!item) return new Response('Not Found', { status: 404 });
          if (this.nextInvoiceStatusOverride) {
            item.Status = this.nextInvoiceStatusOverride;
            this.nextInvoiceStatusOverride = null;
          }
          return Response.json(item);
        }
        return Response.json({ Items: [...this.invoices.values()] });
      }
      if (method === 'POST') {
        if (!headers.get('content-type')?.includes('application/json')) {
          return new Response('Missing Content-Type: application/json', { status: 400 });
        }
        this.receipts.invoiceWrites++;
        const payload = JSON.parse(bodyText) as Record<string, unknown>;
        const uid = `66666666-6666-4666-8666-${String(this.nextId++).padStart(12, '0')}`;
        const total = Number(payload.TotalAmount ?? 110);
        const inv = {
          ...payload,
          UID: uid,
          Number: `INV-${this.nextId}`,
          Customer: payload.Customer ?? { UID: '22222222-2222-4222-8222-000000000001' },
          Terms: payload.Terms ?? { DueDate: '2026-12-31T00:00:00.000Z' },
          Subtotal: Number(payload.Subtotal ?? 100),
          TotalTax: Number(payload.TotalTax ?? 10),
          TotalAmount: total,
          BalanceDueAmount: total,
          Status: 'Open',
          RowVersion: 'v1',
        };
        this.invoices.set(uid, inv);
        return Response.json(inv, { status: 201 });
      }
    }

    return new Response(`Unexpected MYOB endpoint: ${method} ${url.pathname}`, { status: 404 });
  }
}
