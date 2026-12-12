import {
  assertSandboxSettings, MyobError, normalizeGuid, providerRecord, retrySeconds, sha256,
  type MyobSandboxSettings,
} from './security.ts';

const API = 'https://api.myob.com';
const CUSTOMERS = '/Contact/Customer';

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

export class SandboxMyobTransport {
  readonly mode = 'sandbox' as const;
  constructor(
    private readonly settings: MyobSandboxSettings,
    private readonly accessToken: () => Promise<string>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private config(workspace: string, companyGuid?: string) {
    if (workspace !== this.settings.workspaceId) throw new MyobError('AUTHORIZATION_REQUIRED');
    const company = assertSandboxSettings(this.settings);
    if (companyGuid !== undefined && normalizeGuid(companyGuid) !== company) throw new MyobError('AUTHORIZATION_REQUIRED');
    return company;
  }

  private async request(workspace: string, path: string, method: 'GET' | 'PUT' | 'POST', body?: object) {
    const guid = this.config(workspace);
    const write = method !== 'GET';
    if (write && !this.settings.allowSandboxWrites) throw new MyobError('WRITE_DISABLED');
    const token = await this.accessToken();
    const headers: HeadersInit = {
      'Authorization': `Bearer ${token}`, 'x-myobapi-version': 'v2', 'x-myobapi-key': this.settings.clientId,
      'Accept': 'application/json',
    };
    if (this.settings.companyFileToken) headers['x-myobapi-cftoken'] = this.settings.companyFileToken;
    if (body) headers['Content-Type'] = 'application/json';
    try {
      return await this.fetcher(`${API}/accountright/${guid}${path}`, {
        method, headers, body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch {
      if (write) return null;
      throw new MyobError('PROVIDER_UNAVAILABLE');
    }
  }

  async verifyCustomerAccess(workspace: string) {
    const response = await this.request(workspace, CUSTOMERS + '?' + new URLSearchParams({ '$top': '1', '$select': 'UID' }), 'GET');
    if (!response?.ok) {
      const result = response && failure(response, false);
      if (result?.kind === 'rejected' && result.code === 'RATE_LIMITED') throw new MyobError('RATE_LIMITED', result.retryAfterSeconds);
      if (result?.kind === 'rejected' && result.code === 'PROVIDER_UNAVAILABLE') throw new MyobError('PROVIDER_UNAVAILABLE');
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    if (!Array.isArray((await parseBody(response)).Items)) throw new MyobError('PROVIDER_UNAVAILABLE');
  }

  private async find(workspace: string, path: string, field: string, value: string): Promise<Result<Record<string, unknown>>> {
    const query = new URLSearchParams({ '$filter': `${field} eq '${value.replaceAll("'", "''")}'`, '$top': '2' });
    const response = await this.request(workspace, `${path}?${query}`, 'GET');
    if (!response?.ok) return response ? failure(response, false) : unconfirmed;
    const data = await parseBody(response);
    if (!Array.isArray(data.Items)) return unconfirmed;
    if (data.Items.length === 0 && !data.NextPageLink) return { kind: 'not_found' };
    if (data.Items.length !== 1 || data.NextPageLink) return unconfirmed;
    const item = providerRecord(data.Items[0]);
    return item[field] === value ? { kind: 'confirmed', receipt: item } : unconfirmed;
  }

  private async current(workspace: string, path: string, uid: string): Promise<Result<Record<string, unknown>>> {
    if (!normalizeGuid(uid)) return invalid;
    const response = await this.request(workspace, path + '/' + uid, 'GET');
    if (!response?.ok) return response ? failure(response, false) : unconfirmed;
    const data = await parseBody(response);
    return normalizeGuid(data.UID) === normalizeGuid(uid) ? { kind: 'confirmed', receipt: data } : unconfirmed;
  }

  private async written(workspace: string, path: string, response: Response) {
    const data = await parseBody(response);
    if (normalizeGuid(data.UID)) return data;
    const location = response.headers.get('Location');
    if (!location) return null;
    const prefix = `${API}/accountright/${this.config(workspace)}${path}/`;
    const uid = location.startsWith(prefix) ? normalizeGuid(location.slice(prefix.length)) : null;
    if (!uid) return null;
    const found = await this.current(workspace, path, uid).catch(() => unconfirmed);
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

}
