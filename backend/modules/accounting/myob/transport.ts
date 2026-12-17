import {
  assertSandboxSettings, classifyExceptionHint, hasControlOrCrlf, isRedirectResponse, MyobError,
  normalizeGuid, providerRecord, redirectUpstreamStatus, retrySeconds, safeExceptionName, sha256,
  type MyobSandboxSettings,
} from './security.ts';

import type { AccountingInvoiceProvider, InvoiceInput, InvoiceLookupIdentity, InvoiceNonDeliveryProof, InvoiceProviderResult, InvoiceReceipt } from '../provider.ts';

const API = 'https://api.myob.com';
const CUSTOMERS = '/Contact/Customer';
const INVOICES = '/Sale/Invoice/Service';

type Failure = { kind: 'rejected'; code: string; retryAfterSeconds?: number } |
  { kind: 'uncertain'; code: string } | { kind: 'not_found' };
type Result<T> = { kind: 'confirmed'; receipt: T } | Failure;
type CustomerReceipt = { uid: string; rowVersion: string; reference: string };
export type CustomerCard = {
  contactPerson: string;
  email: string;
  phone: string;
  billingAddress: string;
  identity: { kind: 'company'; name: string } | { kind: 'individual'; firstName: string; lastName: string };
};
const unconfirmed = { kind: 'uncertain', code: 'RECONCILIATION_REQUIRED' } as const;
const invalid = { kind: 'rejected', code: 'INVALID_REQUEST' } as const;

function failure(response: Response, write: boolean): Failure {
  switch (response.status) {
    case 400: case 415: case 422: return invalid;
    case 401: case 403: return { kind: 'rejected', code: 'AUTHORIZATION_REQUIRED' };
    case 404: return write ? { kind: 'rejected', code: 'INVALID_REQUEST' } : { kind: 'not_found' };
    case 409: case 412: return { kind: 'rejected', code: 'CONFLICT' };
    case 429: return { kind: 'rejected', code: 'RATE_LIMITED', retryAfterSeconds: retrySeconds(response) };
    default: return write ? unconfirmed : { kind: 'rejected', code: 'PROVIDER_UNAVAILABLE' };
  }
}

async function parseBody(response: Response) {
  return providerRecord(await response.json().catch(() => null));
}

async function invoiceNonDelivery(response: Response): Promise<InvoiceNonDeliveryProof | undefined> {
  if (response.status !== 400) return undefined;
  const data = await parseBody(response);
  const errors = Array.isArray(data.Errors) ? data.Errors : [data];
  if (errors.length !== 1) return undefined;
  const error = providerRecord(errors[0]);
  if (error.Severity !== 'Error' || typeof error.Name !== 'string' ||
      (typeof error.ErrorCode !== 'string' && typeof error.ErrorCode !== 'number')) return undefined;
  const key = error.Name + ':' + error.ErrorCode;
  if (key === 'SerializationError:50') return 'MYOB_HTTP_400_SERIALIZATION';
  if (key === 'Required:100') return 'MYOB_HTTP_400_REQUIRED';
  if (key === 'NotFound:150') return 'MYOB_HTTP_400_NOT_FOUND';
}

export async function customerReference(workspaceId: string, operationId: string) {
  return 'CB' + (await sha256(JSON.stringify([workspaceId, operationId]))).slice(0, 13).toUpperCase();
}

function customerFields(card: CustomerCard) {
  if (!card.email || card.email.length > 255 || card.phone.length > 21 ||
      card.billingAddress.length > 255 || card.contactPerson.length > 25) return null;
  const identity = card.identity;
  if (identity.kind === 'company' && (!identity.name || identity.name.length > 50) ||
      identity.kind === 'individual' && (!identity.firstName || identity.firstName.length > 20 ||
      !identity.lastName || identity.lastName.length > 30)) return null;
  return {
    ...identity.kind === 'company' ? { IsIndividual: false, CompanyName: identity.name } :
      { IsIndividual: true, FirstName: identity.firstName, LastName: identity.lastName },
    Addresses: [{ Location: 1, Street: card.billingAddress, ContactName: card.contactPerson, Email: card.email, Phone1: card.phone }],
  };
}

function customerReceipt(value: Record<string, unknown>): CustomerReceipt | null {
  const uid = normalizeGuid(value.UID);
  return uid && typeof value.DisplayID === 'string' && value.DisplayID.length > 0 &&
    typeof value.RowVersion === 'string' && value.RowVersion.length > 0
    ? { uid, rowVersion: value.RowVersion, reference: value.DisplayID } : null;
}

function matchesCustomer(value: Record<string, unknown>, fields: NonNullable<ReturnType<typeof customerFields>>) {
  const { Addresses, ...identity } = fields;
  const address = Array.isArray(value.Addresses) ? value.Addresses.find((row: unknown) => providerRecord(row).Location === 1) : null;
  return Object.entries(identity).every(([key, expected]) => value[key] === expected) &&
    !!address && Object.entries(Addresses[0]).every(([key, expected]) => (address[key] ?? '') === expected);
}

function minor(value: unknown) {
  const lexical = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  if (!/^-?\d{1,13}(?:\.\d{1,2})?$/.test(lexical)) return null;
  const amount = Math.round(Number(lexical) * 100);
  return Number.isSafeInteger(amount) ? amount : null;
}

function calendarDate(value: unknown) {
  if (typeof value !== 'string') return null;
  const date = value.match(/^\d{4}-\d{2}-\d{2}(?=$|T| )/)?.[0];
  if (!date) return null;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function invoiceReceipt(data: Record<string, unknown>): InvoiceReceipt | null {
  const uid = normalizeGuid(data.UID);
  const customerUid = normalizeGuid(providerRecord(data.Customer).UID);
  const dueDate = calendarDate(providerRecord(data.Terms).DueDate);
  const subtotalMinor = minor(data.Subtotal);
  const taxMinor = minor(data.TotalTax);
  const totalMinor = minor(data.TotalAmount);
  const balanceDueMinor = minor(data.BalanceDueAmount);
  const number = data.Number;
  const reference = data.CustomerPurchaseOrderNumber;
  if (!uid || !customerUid || !dueDate || subtotalMinor === null || taxMinor === null ||
      totalMinor === null || balanceDueMinor === null || data.ForeignCurrency != null ||
      typeof number !== 'string' || !number || typeof reference !== 'string' || !reference ||
      subtotalMinor + taxMinor !== totalMinor) return null;
  let paymentState: InvoiceReceipt['paymentState'];
  if (data.Status === 'Credit') paymentState = 'credit';
  else if (data.Status === 'Closed' && balanceDueMinor === 0) paymentState = 'paid';
  else if (data.Status === 'Open' && balanceDueMinor > 0 && balanceDueMinor <= totalMinor) {
    paymentState = balanceDueMinor < totalMinor ? 'partially_paid' : 'unpaid';
  } else return null;
  return {
    uid, customerUid, dueDate, subtotalMinor, taxMinor, totalMinor, balanceDueMinor, number, reference, paymentState,
    rowVersion: typeof data.RowVersion === 'string' && data.RowVersion ? data.RowVersion : null,
  };
}

export class SandboxMyobTransport implements AccountingInvoiceProvider {
  readonly mode = 'sandbox' as const;
  constructor(
    private readonly settings: MyobSandboxSettings,
    private readonly accessToken: () => Promise<string>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private config(workspace: string, sales = false, companyGuid?: string) {
    if (workspace !== this.settings.workspaceId || sales && !this.settings.enableSalesScope) {
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    const company = assertSandboxSettings(this.settings);
    if (companyGuid !== undefined && normalizeGuid(companyGuid) !== company) throw new MyobError('AUTHORIZATION_REQUIRED');
    return company;
  }

  private async request(workspace: string, path: string, method: 'GET' | 'PUT' | 'POST', body?: object, sales = false) {
    const guid = this.config(workspace, sales);
    const write = method !== 'GET';
    if (write && !this.settings.allowSandboxWrites) throw new MyobError('WRITE_DISABLED');
    const token = await this.accessToken();
    if (hasControlOrCrlf(token) || hasControlOrCrlf(this.settings.clientId) ||
        (this.settings.companyFileToken !== undefined && hasControlOrCrlf(this.settings.companyFileToken))) {
      throw new MyobError('INVALID_REQUEST', undefined, undefined, 'local_exception', undefined, undefined, 'invalid_header');
    }
    const headers: HeadersInit = {
      'Authorization': `Bearer ${token}`, 'x-myobapi-version': 'v2', 'x-myobapi-key': this.settings.clientId,
      'Accept': 'application/json',
    };
    if (this.settings.companyFileToken) headers['x-myobapi-cftoken'] = this.settings.companyFileToken;
    if (body) headers['Content-Type'] = 'application/json';
    let signal: AbortSignal;
    try {
      signal = AbortSignal.timeout(10_000);
    } catch (error) {
      if (write) return null;
      throw new MyobError('PROVIDER_UNAVAILABLE', undefined, undefined, 'local_exception', safeExceptionName(error), undefined, classifyExceptionHint(error));
    }
    let response: Response;
    const fetcher = this.fetcher;
    try {
      response = await fetcher(`${API}/accountright/${guid}${path}`, {
        method, headers, body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual', signal,
      });
    } catch (error) {
      if (write) return null;
      throw new MyobError('PROVIDER_UNAVAILABLE', undefined, undefined, 'fetch_rejected', safeExceptionName(error), undefined, classifyExceptionHint(error));
    }
    if (isRedirectResponse(response)) {
      if (write) return null;
      throw new MyobError('PROVIDER_UNAVAILABLE', undefined, redirectUpstreamStatus(response), 'upstream_redirect');
    }
    return response;
  }

  async verifyCustomerAccess(workspace: string) {
    const response = await this.request(workspace, CUSTOMERS + '?' + new URLSearchParams({ '$top': '1', '$select': 'UID' }), 'GET');
    if (!response?.ok) {
      const result = response && failure(response, false);
      const upstreamStatus = response && response.status >= 100 && response.status <= 599 ? response.status : undefined;
      if (result?.kind === 'rejected' && result.code === 'RATE_LIMITED') {
        throw new MyobError('RATE_LIMITED', result.retryAfterSeconds, upstreamStatus, 'upstream_http_error');
      }
      if (result?.kind === 'rejected' && result.code === 'PROVIDER_UNAVAILABLE') {
        throw new MyobError('PROVIDER_UNAVAILABLE', undefined, upstreamStatus, 'upstream_http_error');
      }
      throw new MyobError('AUTHORIZATION_REQUIRED', undefined, upstreamStatus, 'upstream_http_error');
    }
    if (!Array.isArray((await parseBody(response)).Items)) {
      throw new MyobError('PROVIDER_UNAVAILABLE', undefined, response.status, 'response_validation_failed');
    }
    return response.status;
  }

  private async find(workspace: string, path: string, field: string, value: string, sales = false): Promise<Result<Record<string, unknown>>> {
    const query = new URLSearchParams({ '$filter': `${field} eq '${value.replaceAll("'", "''")}'`, '$top': '2' });
    const response = await this.request(workspace, `${path}?${query}`, 'GET', undefined, sales);
    if (!response?.ok) return response ? failure(response, false) : unconfirmed;
    const data = await parseBody(response);
    if (!Array.isArray(data.Items)) return unconfirmed;
    if (data.Items.length === 0 && !data.NextPageLink) return { kind: 'not_found' };
    if (data.Items.length !== 1 || data.NextPageLink) return unconfirmed;
    const item = providerRecord(data.Items[0]);
    return item[field] === value ? { kind: 'confirmed', receipt: item } : unconfirmed;
  }

  private async current(workspace: string, path: string, uid: string, sales = false): Promise<Result<Record<string, unknown>>> {
    if (!normalizeGuid(uid)) return invalid;
    const response = await this.request(workspace, path + '/' + uid, 'GET', undefined, sales);
    if (!response?.ok) return response ? failure(response, false) : unconfirmed;
    const data = await parseBody(response);
    return normalizeGuid(data.UID) === normalizeGuid(uid) ? { kind: 'confirmed', receipt: data } : unconfirmed;
  }

  private async written(workspace: string, path: string, response: Response, sales = false) {
    const data = await parseBody(response);
    if (normalizeGuid(data.UID)) return data;
    const location = response.headers.get('Location');
    if (!location) return null;
    const prefix = `${API}/accountright/${this.config(workspace, sales)}${path}/`;
    const uid = location.startsWith(prefix) ? normalizeGuid(location.slice(prefix.length)) : null;
    if (!uid) return null;
    const found = await this.current(workspace, path, uid, sales).catch(() => unconfirmed);
    return found.kind === 'confirmed' ? found.receipt : null;
  }

  async createCustomer(workspace: string, customerId: string, operationId: string, card: CustomerCard): Promise<Result<CustomerReceipt>> {
    if (!this.settings.approvedCustomerIds.has(customerId)) return { kind: "rejected", code: "WRITE_DISABLED" };
    const fields = customerFields(card);
    if (!fields || !operationId) return invalid;
    const reference = await customerReference(workspace, operationId);
    try {
      const response = await this.request(workspace, CUSTOMERS, 'POST', { ...fields, DisplayID: reference, IsActive: true });
      if (!response?.ok) return response ? failure(response, true) : unconfirmed;
      const data = await this.written(workspace, CUSTOMERS, response);
      const receipt = data && customerReceipt(data);
      return receipt?.reference === reference && data && matchesCustomer(data, fields)
        ? { kind: 'confirmed', receipt } : unconfirmed;
    } catch (error) {
      if (error instanceof MyobError) return { kind: 'rejected', code: error.code };
      return unconfirmed;
    }
  }

  async lookupCustomer(workspace: string, identity: { uid?: string; reference?: string }, card?: CustomerCard): Promise<Result<CustomerReceipt>> {
    if ((!identity.uid === !identity.reference) || identity.reference && !/^CB[A-F0-9]{13}$/.test(identity.reference)) return invalid;
    try {
      const found = identity.uid
        ? await this.current(workspace, CUSTOMERS, identity.uid)
        : await this.find(workspace, CUSTOMERS, 'DisplayID', identity.reference!);
      if (found.kind !== 'confirmed') return found;
      const receipt = customerReceipt(found.receipt);
      const expected = card && customerFields(card);
      if (card && (!expected || !matchesCustomer(found.receipt, expected))) return unconfirmed;
      return receipt ? { kind: 'confirmed', receipt } : unconfirmed;
    } catch (error) {
      return { kind: 'rejected', code: error instanceof MyobError ? error.code : 'PROVIDER_UNAVAILABLE' };
    }
  }

  async updateCustomer(workspace: string, customerId: string, known: CustomerReceipt, card: CustomerCard): Promise<Result<CustomerReceipt>> {
    if (!this.settings.approvedCustomerIds.has(customerId)) return { kind: "rejected", code: "WRITE_DISABLED" };
    const fields = customerFields(card);
    if (!fields) return invalid;
    let writing = false;
    try {
      const current = await this.current(workspace, CUSTOMERS, known.uid);
      if (current.kind !== 'confirmed') return current;
      const old = current.receipt;
      const actual = customerReceipt(old);
      if (actual?.rowVersion !== known.rowVersion || actual.reference !== known.reference ||
          old.IsIndividual !== fields.IsIndividual || typeof old.IsActive !== 'boolean') {
        return { kind: 'rejected', code: 'CONFLICT' };
      }
      const { Addresses, ...names } = fields;
      const addresses = Array.isArray(old.Addresses) ? old.Addresses.map(providerRecord) : [];
      const otherAddresses = addresses.filter(address => address.Location !== 1);
      const firstAddress = { ...addresses.find(address => address.Location === 1), ...Addresses[0] };
      const { URI: _uri, LastModified: _modified, ...existingFields } = old;
      writing = true;
      const response = await this.request(workspace, CUSTOMERS + '/' + actual.uid, 'PUT', {
        ...existingFields, ...names, Addresses: [firstAddress, ...otherAddresses],
      });
      if (!response?.ok) return response ? failure(response, true) : unconfirmed;
      const readback = await this.current(workspace, CUSTOMERS, actual.uid);
      if (readback.kind !== 'confirmed') return unconfirmed;
      const receipt = customerReceipt(readback.receipt);
      return receipt && receipt.reference === known.reference && receipt.rowVersion !== known.rowVersion &&
        matchesCustomer(readback.receipt, fields) ? { kind: 'confirmed', receipt } : unconfirmed;
    } catch (error) {
      return writing ? unconfirmed : { kind: 'rejected', code: error instanceof MyobError ? error.code : 'PROVIDER_UNAVAILABLE' };
    }
  }

  async createInvoice(workspace: string, operationId: string, input: InvoiceInput): Promise<InvoiceProviderResult> {
    const invalidBeforeDispatch = {kind: 'not_dispatched', code: 'INVALID_REQUEST'} as const;
    const issue = calendarDate(input.issueDate);
    const due = calendarDate(input.dueDate);
    if (!issue || !due || !operationId || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.reference) ||
        !normalizeGuid(input.customerUid) || input.currency !== 'AUD' || input.lines.length === 0) return invalidBeforeDispatch;
    const days = (Date.parse(due + 'T00:00:00Z') - Date.parse(issue + 'T00:00:00Z')) / 86_400_000;
    if (days < 0 || days > 365 || input.lines.some(line =>
      !normalizeGuid(line.ledgerAccountUid) || !normalizeGuid(line.taxCodeUid) ||
      !Number.isFinite(line.quantity) || line.quantity <= 0 || !Number.isSafeInteger(line.unitAmountMinor) ||
      line.unitAmountMinor < 0 || !Number.isSafeInteger(line.lineTotalMinor) || line.lineTotalMinor < 0 || !line.description || line.description.length > 1000)) return invalidBeforeDispatch;
    if (![input.subtotalMinor, input.taxMinor, input.totalMinor].every(value => Number.isSafeInteger(value) && value >= 0) ||
        BigInt(input.subtotalMinor) + BigInt(input.taxMinor) !== BigInt(input.totalMinor) ||
        input.lines.reduce((sum, line) => sum + BigInt(line.lineTotalMinor), 0n) !== BigInt(input.subtotalMinor)) return invalidBeforeDispatch;
    let response: Response | null;
    try {
      this.config(workspace, true, input.companyGuid);
      response = await this.request(workspace, INVOICES, 'POST', {
        Date: issue + 'T00:00:00',
        CustomerPurchaseOrderNumber: input.reference,
        Customer: { UID: input.customerUid },
        Terms: { PaymentIsDue: 'InAGivenNumberOfDays', BalanceDueDate: days },
        IsTaxInclusive: false,
        InvoiceDeliveryStatus: 'Nothing',
        OnlinePaymentMethod: 'None',
        Lines: input.lines.map(line => ({
          Type: 'Transaction', Description: line.description, UnitCount: line.quantity,
          UnitPrice: line.unitAmountMinor / 100, Total: line.lineTotalMinor / 100,
          Account: { UID: line.ledgerAccountUid }, TaxCode: { UID: line.taxCodeUid },
        })),
      }, true);
    } catch (error) {
      // A write fetch failure is returned as null by request. MyobError here is pre-fetch.
      return error instanceof MyobError ? { kind: 'not_dispatched', code: error.code } : unconfirmed;
    }
    if (!response?.ok) {
      const proof = response && await invoiceNonDelivery(response);
      return proof ? {kind: 'rejected', code: 'INVALID_REQUEST', proof} : unconfirmed;
    }
    try {
      const data = await this.written(workspace, INVOICES, response, true);
      const receipt = data && invoiceReceipt(data);
      return receipt && receipt.reference === input.reference && receipt.customerUid === normalizeGuid(input.customerUid) &&
        receipt.dueDate === due && receipt.subtotalMinor === input.subtotalMinor && receipt.taxMinor === input.taxMinor &&
        receipt.totalMinor === input.totalMinor ? { kind: 'confirmed', receipt } : unconfirmed;
    } catch { return unconfirmed; }
  }

  async lookupInvoice(workspace: string, identity: InvoiceLookupIdentity): Promise<Result<InvoiceReceipt>> {
    if ((!identity.uid === !identity.reference) || identity.reference && !/^[A-Za-z0-9._:-]{1,100}$/.test(identity.reference)) return invalid;
    try {
      this.config(workspace, true, identity.companyGuid);
      const found = identity.uid
        ? await this.current(workspace, INVOICES, identity.uid, true)
        : await this.find(workspace, INVOICES, 'CustomerPurchaseOrderNumber', identity.reference!, true);
      if (found.kind !== 'confirmed') return found;
      const receipt = invoiceReceipt(found.receipt);
      return receipt ? { kind: 'confirmed', receipt } : unconfirmed;
    } catch (error) {
      return { kind: 'rejected', code: error instanceof MyobError ? error.code : 'PROVIDER_UNAVAILABLE' };
    }
  }
}
