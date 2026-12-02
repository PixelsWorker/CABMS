import type { D1Database } from '../../../db/d1.ts';
import { approvedMembership } from '../../../workers/privilegedApproval.ts';
import { configDigest, type MyobActor, type MyobConnection } from './connection.ts';
import { assertSandboxSettings, MyobError, sha256 } from './security.ts';
import { customerReference, type CustomerCard, type SandboxMyobTransport } from './transport.ts';

type CustomerVersion = {
  version: number; name: string; contact_person: string; email: string; phone: string; billing_address: string;
};
type Link = { provider_uid: string; provider_version: string; provider_reference: string; customer_version: number };
type Operation = {
  id: string; workspace_id: string; customer_id: string; company_guid: string; customer_version: number;
  config_digest: string; input_digest: string; input_snapshot: string;
  operation: 'CREATE' | 'UPDATE'; status: 'CLAIMED' | 'CONFIRMED' | 'REJECTED' | 'UNCERTAIN';
  provider_uid: string | null; provider_version: string | null;
  provider_reference: string; failure_code: string | null; created_at: number;
};
type Outcome = Awaited<ReturnType<SandboxMyobTransport['createCustomer']>>;

export type CustomerIdentity = CustomerCard['identity'];

const customerMember = `EXISTS (SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`;

function asStatus(row: Operation) {
  return {
    operation_id: row.id, action: row.operation, status: row.status, customer_version: row.customer_version,
    provider_uid: row.status === 'CONFIRMED' ? row.provider_uid : null,
    error_code: row.failure_code,
  };
}

export class MyobCustomerOperations {
  constructor(private readonly db: D1Database, private readonly connection: MyobConnection,
    private readonly now: () => number = Date.now) {}

  private parameters(actor: MyobActor, workspaceId: string) {
    if (workspaceId !== this.connection.settings.workspaceId) throw new MyobError('AUTHORIZATION_REQUIRED');
    return [workspaceId, actor.userId, actor.providerSubjectId] as const;
  }

  private async operation(workspace: string, customerId: string, version?: number) {
    const query = `SELECT * FROM myob_customer_operations WHERE workspace_id=? AND customer_id=?`;
    return version === undefined
      ? this.db.prepare(query + ' ORDER BY customer_version DESC LIMIT 1').bind(workspace, customerId).first<Operation>()
      : this.db.prepare(query + ' AND customer_version=?').bind(workspace, customerId, version).first<Operation>();
  }

  async status(workspaceId: string, customerId: string) {
    const row = await this.operation(workspaceId, customerId);
    return row ? asStatus(row) : null;
  }

  async resolveCustomerIdentity(workspaceId: string, customerId: string) {
    const settings = this.connection.settings;
    if (workspaceId !== settings.workspaceId || !settings.approvedCustomerIds.has(customerId)) return null;
    const companyGuid = assertSandboxSettings(settings);
    return this.db.prepare(`SELECT l.provider_uid as customerUid,l.company_guid as companyGuid
      FROM myob_customer_links l JOIN myob_sandbox_connections c
        ON c.workspace_id=l.workspace_id AND c.company_guid=l.company_guid
      JOIN customers a ON a.workspace_id=l.workspace_id AND a.id=l.customer_id
      WHERE l.workspace_id=? AND l.customer_id=? AND l.company_guid=?
        AND c.status='CONNECTED' AND c.sales_scope=1
        AND a.version=l.customer_version AND a.sync_status='SYNCED' AND a.myob_customer_id=l.provider_uid`)
      .bind(workspaceId, customerId, companyGuid).first<{ customerUid: string; companyGuid: string }>();
  }

  async sync(actor: MyobActor, workspace: string, customerId: string, expectedVersion: number, identity: CustomerIdentity) {
    const gate = this.parameters(actor, workspace);
    const customer = await this.db.prepare(`SELECT version,name,contact_person,email,phone,billing_address FROM customers
      WHERE workspace_id=? AND id=? AND ${customerMember}`).bind(workspace, customerId, ...gate).first<CustomerVersion>();
    if (!customer || customer.version !== expectedVersion) throw new MyobError('CONFLICT');
    const enteredName = identity.kind === 'company' ? identity.name : identity.firstName + ' ' + identity.lastName;
    if (enteredName !== customer.name || !enteredName.startsWith('CABMS QA ') || !/@[^@]+\.test$/i.test(customer.email)) {
      throw new MyobError('INVALID_REQUEST');
    }

    const card: CustomerCard = {
      identity, contactPerson: customer.contact_person, email: customer.email, phone: customer.phone, billingAddress: customer.billing_address,
    };
    const snapshot = JSON.stringify(card);
    const digest = await sha256(snapshot);
    const prior = await this.operation(workspace, customerId, expectedVersion);
    if (prior) {
      if (prior.input_digest !== digest) throw new MyobError('CONFLICT');
      return asStatus(prior);
    }
    const settings = this.connection.settings;
    const companyGuid = assertSandboxSettings(settings);
    if (!settings.allowSandboxWrites || !settings.approvedCustomerIds.has(customerId)) throw new MyobError('WRITE_DISABLED');
    const config = await configDigest(settings);
    // Refresh before claiming a customer write. A disconnected or busy OAuth connection is not an ambiguous write.
    await this.connection.accessToken();
    const link = await this.db.prepare(`SELECT provider_uid,provider_version,provider_reference,customer_version
      FROM myob_customer_links WHERE workspace_id=? AND customer_id=? AND company_guid=?`)
      .bind(workspace, customerId, companyGuid).first<Link>();
    const operationId = crypto.randomUUID();
    const reference = link?.provider_reference ?? await customerReference(workspace, operationId);
    const operation = link ? 'UPDATE' : 'CREATE';
    const now = this.now();
    const [claim] = await this.db.batch([this.db.prepare(`INSERT INTO myob_customer_operations
      (id,workspace_id,customer_id,company_guid,customer_version,config_digest,input_digest,input_snapshot,operation,
       status,provider_uid,provider_version,provider_reference,created_at,actor_user_id)
      SELECT ?,?,?,?,?,?,?,?,?,'CLAIMED',?,?,?,?,? WHERE ${customerMember}
       AND EXISTS (SELECT 1 FROM customers c WHERE c.id=? AND c.workspace_id=? AND c.version=?)
       AND EXISTS (SELECT 1 FROM myob_sandbox_connections c WHERE c.workspace_id=? AND c.company_guid=? AND c.status='CONNECTED')
       AND NOT EXISTS (SELECT 1 FROM myob_customer_references r WHERE r.workspace_id=? AND r.customer_id=?)
       AND NOT EXISTS (SELECT 1 FROM myob_customer_operations o WHERE o.workspace_id=? AND o.customer_id=? AND o.status IN ('CLAIMED','UNCERTAIN'))
       AND NOT EXISTS (
        SELECT 1 FROM customers c WHERE c.workspace_id=? AND c.id<>? AND LOWER(c.email)=LOWER(?)
        AND c.myob_provider_kind='SANDBOX')
      ON CONFLICT DO NOTHING`)
      .bind(operationId, workspace, customerId, companyGuid, expectedVersion, config, digest, snapshot, operation,
        link?.provider_uid ?? null, link?.provider_version ?? null, reference, now, actor.userId, ...gate,
        customerId, workspace, expectedVersion, workspace, companyGuid, workspace, customerId, workspace, customerId,
        workspace, customerId, customer.email),
      this.db.prepare(`UPDATE customers SET myob_provider_kind='SANDBOX',sync_status='UNCERTAIN',
          is_recoverable_draft=1,last_sync_error='RECONCILIATION_REQUIRED',
          myob_customer_id=COALESCE(?, 'PENDING_MYOB_SYNC') WHERE workspace_id=? AND id=? AND version=?
          AND EXISTS (SELECT 1 FROM myob_customer_operations WHERE workspace_id=? AND id=? AND status='CLAIMED')`)
        .bind(link?.provider_uid ?? null, workspace, customerId, expectedVersion, workspace, operationId),
    ]);
    if (claim.meta.changes !== 1) {
      const raced = await this.operation(workspace, customerId, expectedVersion);
      if (raced?.input_digest === digest) return asStatus(raced);
      throw new MyobError('CONFLICT');
    }

    const result: Outcome = await (link
      ? this.connection.transport.updateCustomer(workspace, customerId, { uid: link.provider_uid, rowVersion: link.provider_version, reference }, card)
      : this.connection.transport.createCustomer(workspace, customerId, operationId, card))
      .catch(() => ({ kind: 'uncertain', code: 'RECONCILIATION_REQUIRED' }));
    await this.persistResult(workspace, operationId, result, 'CLAIMED');
    const saved = await this.operation(workspace, customerId, expectedVersion);
    if (!saved) throw new MyobError('PROVIDER_UNAVAILABLE');
    return asStatus(saved);
  }

  private async persistResult(workspace: string, id: string, result: Outcome, expected: 'CLAIMED' | 'UNCERTAIN') {
    const outcome = result.kind === 'confirmed' ? 'CONFIRMED' : result.kind === 'rejected' ? 'REJECTED' : 'UNCERTAIN';
    const finish = this.now();
    const receipt = result.kind === 'confirmed' ? result.receipt : null;
    const code = result.kind === 'rejected' || result.kind === 'uncertain' ? result.code :
      result.kind === 'not_found' ? 'RECONCILIATION_REQUIRED' : null;
    const update = this.db.prepare(`UPDATE myob_customer_operations SET status=?,finished_at=?,failure_code=?,
     provider_uid=COALESCE(?,provider_uid),provider_version=COALESCE(?,provider_version)
     WHERE workspace_id=? AND id=? AND status=? AND (? IS NULL OR provider_reference=?)
     AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM myob_customer_links l WHERE
        l.company_guid=myob_customer_operations.company_guid
        AND (l.provider_uid=? OR l.provider_reference=?)
        AND (l.workspace_id<>myob_customer_operations.workspace_id OR l.customer_id<>myob_customer_operations.customer_id)))`)
      .bind(outcome, finish, code, receipt?.uid ?? null, receipt?.rowVersion ?? null, workspace, id, expected,
        receipt?.reference ?? null, receipt?.reference ?? null, receipt?.uid ?? null, receipt?.uid ?? null, receipt?.reference ?? null);
    if (!receipt) {
      await this.db.batch([
        update,
        this.db.prepare(`UPDATE customers SET sync_status=?,last_sync_error=? WHERE workspace_id=?
          AND EXISTS (SELECT 1 FROM myob_customer_operations o WHERE o.id=? AND o.workspace_id=customers.workspace_id
            AND o.customer_id=customers.id AND o.customer_version=customers.version AND o.status=? AND o.finished_at=?)`)
          .bind(outcome === 'REJECTED' ? 'FAILED' : 'UNCERTAIN', code, workspace, id, outcome, finish),
      ]);
      return;
    }
    await this.db.batch([
      update,
      // A valid-looking receipt assigned to a different canonical customer proves
      // neither delivery nor non-delivery for this operation. Retain the claim history.
      this.db.prepare(`UPDATE myob_customer_operations SET status='UNCERTAIN',finished_at=?,failure_code='CONFLICT'
        WHERE workspace_id=? AND id=? AND status='CLAIMED'`).bind(finish, workspace, id),
      this.db.prepare(`INSERT INTO myob_customer_links
        (workspace_id,customer_id,company_guid,provider_uid,provider_version,provider_reference,customer_version,synced_at)
        SELECT workspace_id,customer_id,company_guid,provider_uid,provider_version,provider_reference,customer_version,?
        FROM myob_customer_operations WHERE workspace_id=? AND id=? AND status='CONFIRMED'
          AND provider_uid=? AND provider_version=?
        ON CONFLICT(workspace_id,customer_id) DO UPDATE SET provider_version=excluded.provider_version,
          customer_version=excluded.customer_version,synced_at=excluded.synced_at
        WHERE myob_customer_links.company_guid=excluded.company_guid AND myob_customer_links.provider_uid=excluded.provider_uid
          AND myob_customer_links.customer_version<=excluded.customer_version`)
        .bind(finish, workspace, id, receipt.uid, receipt.rowVersion),
      this.db.prepare(`UPDATE customers SET myob_customer_id=?,sync_status='SYNCED',is_recoverable_draft=0,
        last_sync_error=NULL,last_synced_at=? WHERE workspace_id=? AND EXISTS (
          SELECT 1 FROM myob_customer_operations o JOIN myob_customer_links l
            ON l.workspace_id=o.workspace_id AND l.customer_id=o.customer_id AND l.provider_uid=o.provider_uid AND l.provider_version=o.provider_version
          WHERE o.id=? AND o.status='CONFIRMED' AND o.workspace_id=customers.workspace_id
            AND o.customer_id=customers.id AND o.customer_version=customers.version
            AND l.customer_version=o.customer_version AND l.provider_uid=? AND l.provider_version=?)`)
        .bind(receipt.uid, new Date(finish).toISOString(), workspace, id, receipt.uid, receipt.rowVersion),
    ]);
  }

  async reconcile(actor: MyobActor, workspace: string, customerId: string) {
    const gate = this.parameters(actor, workspace);
    const row = await this.operation(workspace, customerId);
    if (!row) return null;
    if (row.status !== 'UNCERTAIN' && row.status !== 'CLAIMED') return asStatus(row);
    if (row.company_guid !== assertSandboxSettings(this.connection.settings) ||
        row.config_digest !== await configDigest(this.connection.settings)) throw new MyobError('CONFLICT');
    if (row.status === 'CLAIMED') {
      if (row.created_at + 60_000 > this.now()) return asStatus(row);
      const stale = await this.db.prepare(`UPDATE myob_customer_operations SET status='UNCERTAIN',
        failure_code='RECONCILIATION_REQUIRED',finished_at=? WHERE workspace_id=? AND id=? AND status='CLAIMED'
        AND ${customerMember}`).bind(this.now(), workspace, row.id, ...gate).run();
      if (stale.meta.changes !== 1) return this.status(workspace, customerId);
    }
    const stillAuthorized = await this.db.prepare(`SELECT 1 AS allowed WHERE ${customerMember}`).bind(...gate).first();
    if (!stillAuthorized) throw new MyobError('AUTHORIZATION_REQUIRED');
    const card = JSON.parse(row.input_snapshot) as CustomerCard;
    const lookup = row.operation === 'UPDATE' && row.provider_uid ? { uid: row.provider_uid } : { reference: row.provider_reference };
    const result = await this.connection.transport.lookupCustomer(workspace, lookup, card);
    if (result.kind === 'confirmed' && result.receipt.reference === row.provider_reference &&
      (row.operation !== 'UPDATE' || result.receipt.rowVersion !== row.provider_version)) {
      await this.persistResult(workspace, row.id, result, 'UNCERTAIN');
    }
    // A negative lookup (including a temporarily missing card) does not permit resending an ambiguous write.
    return this.status(workspace, customerId);
  }
}
