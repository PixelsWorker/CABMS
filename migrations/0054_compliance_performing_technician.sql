-- Local draft: the performing technician is distinct from every signer grant.
-- Reassignment creates a new immutable responsibility assignment; historical
-- assignments and signed records are never rewritten.
CREATE TABLE cross_company_compliance_performing_technicians (
  assignment_id TEXT PRIMARY KEY REFERENCES cross_company_compliance_assignments(assignment_id),
  technician_user_id TEXT NOT NULL REFERENCES users(id),
  assigned_by_user_id TEXT NOT NULL REFERENCES users(id),
  assigned_at_ms INTEGER NOT NULL CHECK(assigned_at_ms>=0)
);

CREATE TRIGGER cross_company_compliance_performer_insert_guard
BEFORE INSERT ON cross_company_compliance_performing_technicians
WHEN NOT EXISTS (
  SELECT 1 FROM cross_company_compliance_assignment_current a
  JOIN compliance_active_requirements q ON q.workspace_id=a.primary_workspace_id AND q.job_id=a.job_id
    AND q.occurrence_key=a.occurrence_key AND q.revision_id=a.revision_id
  JOIN compliance_jobs j ON j.workspace_id=a.primary_workspace_id AND j.id=a.job_id AND j.status='OPEN'
  JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id
    AND m.user_id=NEW.technician_user_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=m.user_id AND u.disabled=0
  LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id
  WHERE a.assignment_id=NEW.assignment_id AND a.state='ASSIGNED'
    AND NEW.assigned_by_user_id=a.assigned_by_user_id AND NEW.assigned_at_ms=a.assigned_at_ms
    AND (m.role='technician' OR tp.active=1)
    AND NOT EXISTS (
      SELECT 1 FROM workspaces affected
      WHERE affected.id IN (a.primary_workspace_id,a.responsible_workspace_id)
        AND NOT EXISTS (
          SELECT 1 FROM workspace_memberships actor
          JOIN users actor_user ON actor_user.id=actor.user_id AND actor_user.disabled=0
          JOIN user_identity_mappings im ON im.user_id=actor.user_id AND im.provider_id='firebase'
          WHERE actor.workspace_id=affected.id AND actor.user_id=NEW.assigned_by_user_id
            AND actor.membership_status='ACTIVE' AND actor.role IN ('owner_admin','super_admin')
            AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
            AND EXISTS (SELECT 1 FROM privileged_identity_approvals approval
              WHERE approval.user_id=actor.user_id AND approval.workspace_id=actor.workspace_id
                AND approval.role=actor.role AND approval.provider_id=im.provider_id
                AND approval.provider_subject_id=im.provider_subject_id AND approval.revoked_at IS NULL)
            AND (actor.role<>'super_admin' OR EXISTS (
              SELECT 1 FROM g01_protected_firebase_admins protected
              JOIN g01_protected_admin_pair_completions complete ON complete.generation=protected.generation
                AND complete.operation_id=protected.operation_id AND complete.firebase_project_id=protected.firebase_project_id
              WHERE protected.user_id=actor.user_id AND protected.provider_id=im.provider_id
                AND protected.provider_subject_id=im.provider_subject_id
                AND protected.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)))
        )
    )
    AND ((a.responsible_workspace_id=a.primary_workspace_id AND a.share_version=0)
      OR EXISTS(SELECT 1 FROM cross_company_participation p
        WHERE p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
          AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE'
          AND p.share_version=a.share_version))
)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_PERFORMER_INELIGIBLE'); END;

CREATE TRIGGER cross_company_compliance_performer_no_replace
BEFORE INSERT ON cross_company_compliance_performing_technicians
WHEN EXISTS(SELECT 1 FROM cross_company_compliance_performing_technicians p WHERE p.assignment_id=NEW.assignment_id)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_performer_no_update
BEFORE UPDATE ON cross_company_compliance_performing_technicians
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_performer_no_delete
BEFORE DELETE ON cross_company_compliance_performing_technicians
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE'); END;

-- Expose SAVE to the historical operation guards only for a current performer.
-- The occurrence-specific answer guard below is still the final authority.
DROP VIEW compliance_pending_operations;
CREATE VIEW compliance_pending_operations AS
SELECT o.*,coalesce(primary_member.role,participant_member.role) AS role
FROM compliance_operations o
JOIN users actor ON actor.id=o.actor_id AND actor.disabled=0
LEFT JOIN workspace_memberships primary_member ON primary_member.workspace_id=o.workspace_id
  AND primary_member.user_id=o.actor_id AND primary_member.membership_status='ACTIVE'
LEFT JOIN cross_company_compliance_assignment_current ca ON ca.primary_workspace_id=o.workspace_id
  AND ca.job_id=o.target_id AND ca.state='ASSIGNED'
LEFT JOIN cross_company_compliance_signer_grants cg ON cg.assignment_id=ca.assignment_id AND cg.user_id=o.actor_id
LEFT JOIN cross_company_compliance_performing_technicians performer ON performer.assignment_id=ca.assignment_id AND performer.technician_user_id=o.actor_id
LEFT JOIN cross_company_participation share ON share.primary_workspace_id=ca.primary_workspace_id
  AND share.job_id=ca.job_id AND share.participant_workspace_id=ca.responsible_workspace_id
  AND share.state='ACTIVE' AND share.share_version=ca.share_version
LEFT JOIN workspace_memberships participant_member ON participant_member.workspace_id=ca.responsible_workspace_id
  AND participant_member.user_id=o.actor_id AND participant_member.membership_status='ACTIVE'
WHERE NOT EXISTS(SELECT 1 FROM compliance_receipts r WHERE r.operation_id=o.id)
  AND (primary_member.user_id IS NOT NULL OR
    (ca.responsible_workspace_id<>o.workspace_id AND share.participant_workspace_id IS NOT NULL
      AND participant_member.user_id IS NOT NULL
      AND ((o.action='SIGN' AND cg.user_id IS NOT NULL) OR (o.action IN ('SAVE','EVIDENCE') AND performer.assignment_id IS NOT NULL))));

DROP TRIGGER compliance_answers_actor;
CREATE TRIGGER compliance_answers_actor BEFORE INSERT ON compliance_answers BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  JOIN workspace_memberships primary_actor ON primary_actor.workspace_id=j.workspace_id AND primary_actor.user_id=o.actor_id
    AND primary_actor.membership_status='ACTIVE'
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
    AND o.expected_version=j.version AND o.action='SAVE'
    AND (primary_actor.role<>'technician' OR primary_actor.user_id=j.assignee_id)
 ) AND NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=j.workspace_id AND a.job_id=j.id
    AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
  JOIN cross_company_compliance_performing_technicians performer ON performer.assignment_id=a.assignment_id AND performer.technician_user_id=o.actor_id
  JOIN cross_company_participation p ON p.primary_workspace_id=j.workspace_id AND p.job_id=j.id
    AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
  JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=o.actor_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=o.actor_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
    AND o.expected_version=j.version AND o.action='SAVE' AND a.responsible_workspace_id<>j.workspace_id
    AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
    AND (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
      WHERE tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id AND tp.active=1))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;

-- Evidence finalization must use the same occurrence-specific performer boundary.
DROP TRIGGER compliance_evidence_actor;
CREATE TRIGGER compliance_evidence_actor BEFORE INSERT ON compliance_evidence BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  JOIN workspace_memberships primary_actor ON primary_actor.workspace_id=j.workspace_id AND primary_actor.user_id=o.actor_id
    AND primary_actor.membership_status='ACTIVE'
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
    AND o.expected_version=j.version AND o.action='EVIDENCE'
    AND (primary_actor.role<>'technician' OR primary_actor.user_id=j.assignee_id)
 ) AND NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=j.workspace_id AND a.job_id=j.id
    AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
  JOIN cross_company_compliance_performing_technicians performer ON performer.assignment_id=a.assignment_id AND performer.technician_user_id=o.actor_id
  JOIN cross_company_participation p ON p.primary_workspace_id=j.workspace_id AND p.job_id=j.id
    AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
  JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=o.actor_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=o.actor_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
    AND o.expected_version=j.version AND o.action='EVIDENCE' AND a.responsible_workspace_id<>j.workspace_id
    AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
    AND (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
      WHERE tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id AND tp.active=1))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
