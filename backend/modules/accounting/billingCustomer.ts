import type { D1Database } from '../../db/d1.ts';

export function billingStorageReady(db: D1Database) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='accounting_job_billing_customer'").first();
}

export function billingCustomerState(
  db: D1Database,
  workspace: string,
  jobId: string,
  membership?: { clause: string; params: readonly unknown[] },
) {
  const extra = membership ? ` AND ${membership.clause}` : '';
  const params = membership ? [workspace, jobId, ...membership.params] : [workspace, jobId];
  return db.prepare(`SELECT b.brand_id,b.customer_id,b.version,b.state,c.name AS customer_name,
    EXISTS(SELECT 1 FROM accounting_invoices i WHERE i.workspace_id=b.workspace_id AND i.job_id=b.job_id) AS frozen
    FROM accounting_job_billing_customer b LEFT JOIN customers c ON c.workspace_id=b.workspace_id AND c.id=b.customer_id
    WHERE b.workspace_id=? AND b.job_id=?${extra}`).bind(...params).first<{
      brand_id: string; customer_id: string | null; customer_name: string | null;
      version: number; state: 'UNLINKED' | 'LINKED' | 'CONFLICT'; frozen: number;
    }>();
}
