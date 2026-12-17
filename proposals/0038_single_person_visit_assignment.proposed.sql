-- REVIEW PROPOSAL ONLY — not registered or applied.
-- Intended for migration 0038 after 0037_protected_user_management.sql.
-- Allows an active Owner Admin or Super Admin to operate as their own field
-- assignee in a workspace, without granting them the Technician role.
-- Existing technician assignments remain limited to enabled, active members.

DROP TRIGGER IF EXISTS compliance_create_job;
CREATE TRIGGER compliance_create_job BEFORE INSERT ON compliance_jobs BEGIN
 SELECT CASE WHEN NEW.status<>'OPEN' OR NEW.version<>1 OR NOT EXISTS (
  SELECT 1 FROM compliance_pending_operations o WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.id AND o.expected_version=0 AND o.action='CREATE' AND o.role<>'technician'
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM job_types t JOIN job_type_compliance_policies p ON p.job_type_id=t.id AND p.id=t.current_policy_version_id
  WHERE t.id=NEW.job_type_id AND t.workspace_id=NEW.workspace_id AND t.status='ACTIVE' AND p.id=NEW.policy_id AND p.status='PUBLISHED'
 ) THEN RAISE(ABORT,'POLICY_UNAVAILABLE') END;
 SELECT CASE WHEN EXISTS (
  SELECT 1 FROM job_type_required_forms l LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=NEW.workspace_id
  WHERE l.policy_version_id=NEW.policy_id AND l.required=1 AND m.legacy_rule_id IS NULL
 ) THEN RAISE(ABORT,'LEGACY_MAPPING_REQUIRED') END;
 SELECT CASE WHEN NEW.assignee_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
  WHERE m.user_id=NEW.assignee_id AND m.workspace_id=NEW.workspace_id AND m.membership_status='ACTIVE'
    AND (m.role='technician' OR (m.role IN ('owner_admin','super_admin') AND EXISTS (
      SELECT 1 FROM compliance_operations o WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id
        AND o.target_id=NEW.id AND o.actor_id=NEW.assignee_id AND o.action='CREATE'
    )))
 ) THEN RAISE(ABORT,'ASSIGNEE_INELIGIBLE') END;
END;

DROP TRIGGER IF EXISTS compliance_update_job;
CREATE TRIGGER compliance_update_job BEFORE UPDATE ON compliance_jobs BEGIN
 SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.policy_id IS NOT OLD.policy_id OR NEW.job_type_id IS NOT OLD.job_type_id OR NEW.title IS NOT OLD.title
 THEN RAISE(ABORT,'HISTORY_IMMUTABLE') END;
 SELECT CASE WHEN OLD.status<>'OPEN' THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
 SELECT CASE WHEN NEW.version<>OLD.version+1 THEN RAISE(ABORT,'VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_pending_operations o WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.id AND o.expected_version=OLD.version
  AND o.role<>'technician' AND o.action=CASE NEW.status WHEN 'COMPLETED' THEN 'COMPLETE' WHEN 'CANCELLED' THEN 'CANCEL' ELSE 'ASSIGN' END
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
 SELECT CASE WHEN NEW.status<>'OPEN' AND NEW.assignee_id IS NOT OLD.assignee_id THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
 SELECT CASE WHEN NEW.status='OPEN' AND NEW.assignee_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
  WHERE m.user_id=NEW.assignee_id AND m.workspace_id=NEW.workspace_id AND m.membership_status='ACTIVE'
    AND (m.role='technician' OR (m.role IN ('owner_admin','super_admin') AND EXISTS (
      SELECT 1 FROM compliance_operations o WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id
        AND o.target_id=NEW.id AND o.actor_id=NEW.assignee_id AND o.action='ASSIGN'
    )))
 ) THEN RAISE(ABORT,'ASSIGNEE_INELIGIBLE') END;
 SELECT CASE WHEN NEW.status='COMPLETED' AND (
  EXISTS (SELECT 1 FROM compliance_completion_blockers b WHERE b.workspace_id=NEW.workspace_id AND b.job_id=NEW.id)
  OR (NOT EXISTS (SELECT 1 FROM compliance_active_requirements q WHERE q.workspace_id=NEW.workspace_id AND q.job_id=NEW.id AND q.required=1)
      AND NOT EXISTS (SELECT 1 FROM job_type_compliance_policies p WHERE p.id=NEW.policy_id AND p.is_direct_to_invoice=1))
 ) THEN RAISE(ABORT,'COMPLETION_BLOCKED') END;
END;

DROP TRIGGER IF EXISTS compliance_visit_assignee;
CREATE TRIGGER compliance_visit_assignee BEFORE INSERT ON compliance_visit_events
WHEN NEW.status='SCHEDULED' AND NOT EXISTS(
 SELECT 1 FROM compliance_jobs j JOIN workspace_memberships m
   ON m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id
 JOIN users u ON u.id=m.user_id
 WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
 AND j.assignee_id=NEW.technician_id AND u.disabled=0 AND m.membership_status='ACTIVE'
 AND (m.role='technician' OR (m.role IN ('owner_admin','super_admin') AND j.assignee_id=NEW.actor_id))
)
BEGIN SELECT RAISE(ABORT,'VISIT_ASSIGNEE_MISMATCH'); END;
