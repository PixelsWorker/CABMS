import type { D1Database } from '../../../db/d1.ts';
import { approvedMembership } from '../../../workers/privilegedApproval.ts';
import { adminMember, type MyobActor } from './connection.ts';
import { MyobError } from './security.ts';

export interface MyobReferenceTarget {
  workspaceId: string;
  customerId: string;
  customerVersion: number;
}

const targetMember = `EXISTS (SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=r.workspace_id AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`;

export class MyobCompanyCustomers {
  constructor(private readonly db: D1Database, private readonly now: () => number = Date.now) {}

  async grant(actor: MyobActor, companyGuid: string, ownerWorkspace: string, ownerCustomer: string, target: MyobReferenceTarget) {
    if (target.workspaceId === ownerWorkspace) throw new MyobError('INVALID_REQUEST');
    const targetAdmin = [target.workspaceId, actor.userId, actor.providerSubjectId] as const;
    if (!await this.db.prepare(`SELECT 1 WHERE ${adminMember}`).bind(...targetAdmin).first()) {
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    const ownerAdmin = [ownerWorkspace, actor.userId, actor.providerSubjectId] as const;
    const keys = [target.workspaceId, target.customerId, target.customerVersion, companyGuid, ownerWorkspace, ownerCustomer] as const;
    const persisted = await this.db.prepare(`INSERT INTO myob_customer_references
      (workspace_id,customer_id,customer_version,company_guid,owner_workspace_id,owner_customer_id,granted_by,granted_at)
      SELECT ?,?,?,?,?,?,?,? WHERE ${adminMember} AND ${adminMember}
      AND EXISTS (SELECT 1 FROM customers t WHERE t.workspace_id=? AND t.id=? AND t.version=? AND t.myob_provider_kind='SYNTHETIC')
      AND EXISTS (
        SELECT 1 FROM myob_customer_links l JOIN customers c
        ON c.workspace_id=l.workspace_id AND c.id=l.customer_id AND c.version=l.customer_version
        WHERE l.company_guid=? AND l.workspace_id=? AND l.customer_id=?
        AND c.sync_status='SYNCED' AND c.myob_customer_id=l.provider_uid)
      AND NOT EXISTS (
        SELECT 1 FROM myob_customer_references old WHERE old.workspace_id=? AND old.customer_id=?
        AND (old.company_guid<>? OR old.owner_workspace_id<>? OR old.owner_customer_id<>?))
      ON CONFLICT DO NOTHING RETURNING workspace_id`)
      .bind(...keys, actor.userId, this.now(), ...ownerAdmin, ...targetAdmin, ...keys,
        target.workspaceId, target.customerId, companyGuid, ownerWorkspace, ownerCustomer).first();
    if (!persisted) {
      const existing = await this.db.prepare(`SELECT 1 FROM myob_customer_references r
        JOIN customers t ON t.workspace_id=r.workspace_id AND t.id=r.customer_id AND t.version=r.customer_version
        WHERE r.workspace_id=? AND r.customer_id=? AND r.customer_version=? AND r.company_guid=?
          AND r.owner_workspace_id=? AND r.owner_customer_id=? AND ${adminMember} AND ${adminMember}`)
        .bind(...keys, ...ownerAdmin, ...targetAdmin).first();
      if (!existing) throw new MyobError('CONFLICT');
      return await this.status(actor, target.workspaceId, target.customerId);
    }
    return { status: 'LINKED' as const };
  }

  private reference(actor: MyobActor, workspace: string, customerId: string) {
    return this.db.prepare(`SELECT
      CASE WHEN t.version=r.customer_version AND c.version=l.customer_version
        AND c.sync_status='SYNCED' AND c.myob_customer_id=l.provider_uid THEN 1 ELSE 0 END AS ready,
      l.company_guid AS companyGuid,l.provider_uid AS customerUid
      FROM myob_customer_references r
      JOIN customers t ON t.workspace_id=r.workspace_id AND t.id=r.customer_id
      JOIN myob_customer_links l ON l.company_guid=r.company_guid AND l.workspace_id=r.owner_workspace_id AND l.customer_id=r.owner_customer_id
      JOIN customers c ON c.workspace_id=l.workspace_id AND c.id=l.customer_id
      WHERE r.workspace_id=? AND r.customer_id=? AND ${targetMember}
      ORDER BY r.customer_version DESC LIMIT 1`)
      .bind(workspace, customerId, actor.userId, actor.providerSubjectId)
      .first<{ready: 0 | 1; companyGuid: string; customerUid: string}>();
  }

  async status(actor: MyobActor, workspace: string, customerId: string) {
    const row = await this.reference(actor, workspace, customerId);
    return row ? { status: row.ready ? 'LINKED' : 'STALE' } : null;
  }

  /** Local, actor-scoped accounting identity. No provider calls or owner details. */
  async resolve(actor: MyobActor, workspace: string, customerId: string) {
    const row = await this.reference(actor, workspace, customerId);
    return row?.ready ? { companyGuid: row.companyGuid, customerUid: row.customerUid } : null;
  }
}
