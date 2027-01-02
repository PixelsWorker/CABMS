-- Local draft only. This records attribution, not authorization or workflow
-- behavior. Consumers must still check current participation/membership and
-- applicable technician/signing/issuer policy before reads or writes.
CREATE TABLE cross_company_record_responsibilities (
  primary_workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  record_kind TEXT NOT NULL CHECK(record_kind IN ('VISIT','COMPLIANCE_OCCURRENCE')),
  record_key TEXT NOT NULL CHECK(length(trim(record_key)) BETWEEN 1 AND 200),
  record_version INTEGER NOT NULL DEFAULT 1 CHECK(record_version>=1),
  responsible_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  assigned_by_user_id TEXT NOT NULL REFERENCES users(id),
  assigned_at_ms INTEGER NOT NULL CHECK(assigned_at_ms>=0),
  PRIMARY KEY(primary_workspace_id,job_id,record_kind,record_key),
  FOREIGN KEY(primary_workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  CHECK(record_kind IN ('VISIT','COMPLIANCE_OCCURRENCE'))
);

CREATE INDEX cross_company_record_responsibilities_owner_idx
  ON cross_company_record_responsibilities(responsible_workspace_id,primary_workspace_id,job_id,record_kind,record_key,record_version);

-- Appended visit versions must stay with the original responsible business.
-- A participant-owned visit remains mutable only by an active member of that
-- responsible participant while its canonical job share is still active.
CREATE TRIGGER cross_company_visit_responsibility_guard BEFORE INSERT ON compliance_visit_events
WHEN EXISTS (
  SELECT 1 FROM cross_company_record_responsibilities r
  WHERE r.primary_workspace_id=NEW.workspace_id AND r.job_id=NEW.job_id
    AND r.record_kind='VISIT' AND r.record_key=NEW.visit_id
    AND r.responsible_workspace_id<>r.primary_workspace_id
    AND (NOT EXISTS (
      SELECT 1 FROM cross_company_participation p
      WHERE p.primary_workspace_id=r.primary_workspace_id AND p.job_id=r.job_id
        AND p.participant_workspace_id=r.responsible_workspace_id AND p.state='ACTIVE'
    ) OR NOT EXISTS (
      SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
      WHERE m.workspace_id=r.responsible_workspace_id AND m.user_id=NEW.actor_id AND m.membership_status='ACTIVE'
    ))
)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_VISIT_OWNER_REQUIRED'); END;

-- Preserve the original primary-business assignee rule and additionally allow
-- an active participant to schedule its own eligible technicians on the
-- canonical job. Worker code must still authenticate the actor and attribute
-- the visit; this trigger is the final database eligibility guard.
DROP TRIGGER IF EXISTS compliance_visit_assignee;
CREATE TRIGGER compliance_visit_assignee BEFORE INSERT ON compliance_visit_events
WHEN NEW.status='SCHEDULED' AND NOT (
  EXISTS (
    SELECT 1 FROM compliance_jobs j
    JOIN workspace_memberships m ON m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id
    JOIN users u ON u.id=m.user_id
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
      AND j.assignee_id=NEW.technician_id AND u.disabled=0 AND m.membership_status='ACTIVE'
      AND (m.role='technician' OR (m.role IN ('owner_admin','super_admin') AND j.assignee_id=NEW.actor_id))
  )
  OR EXISTS (
    SELECT 1 FROM compliance_jobs j
    JOIN cross_company_participation p ON p.primary_workspace_id=j.workspace_id AND p.job_id=j.id AND p.state='ACTIVE'
    JOIN workspace_memberships m ON m.workspace_id=p.participant_workspace_id AND m.user_id=NEW.technician_id
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
      AND m.membership_status='ACTIVE' AND (m.role='technician' OR tp.active=1)
  )
)
BEGIN SELECT RAISE(ABORT,'VISIT_ASSIGNEE_MISMATCH'); END;

-- The source schema's visit log is versioned by (workspace_id,visit_id,version),
-- while requirements are keyed by (workspace_id,job_id,occurrence_key). This
-- polymorphic attribution table uses triggers to validate the relevant concrete
-- source row; text keys alone are never treated as evidence of a record.
CREATE TRIGGER cross_company_record_responsibility_record_guard
BEFORE INSERT ON cross_company_record_responsibilities
WHEN (NEW.record_kind='VISIT' AND NOT EXISTS (
       SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=NEW.primary_workspace_id
         AND v.job_id=NEW.job_id AND v.visit_id=NEW.record_key AND v.version=NEW.record_version))
  OR (NEW.record_kind='COMPLIANCE_OCCURRENCE' AND (NEW.record_version<>1 OR NOT EXISTS (
       SELECT 1 FROM compliance_requirements r WHERE r.workspace_id=NEW.primary_workspace_id
         AND r.job_id=NEW.job_id AND r.occurrence_key=NEW.record_key)))
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_RECORD_NOT_FOUND'); END;

-- A primary business may own its own record. A participating business can be
-- assigned only while its share is active. Revocation does not erase or rewrite
-- old attribution or signed/history rows; runtime disclosure remains deny-by-default.
CREATE TRIGGER cross_company_record_responsibility_insert_guard
BEFORE INSERT ON cross_company_record_responsibilities
WHEN EXISTS (SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=NEW.primary_workspace_id
       AND j.id=NEW.job_id AND j.status IN ('CANCELLED','COMPLETED'))
 OR (NEW.responsible_workspace_id<>NEW.primary_workspace_id AND NOT EXISTS (
   SELECT 1 FROM cross_company_participation p
   WHERE p.primary_workspace_id=NEW.primary_workspace_id AND p.job_id=NEW.job_id
     AND p.participant_workspace_id=NEW.responsible_workspace_id AND p.state='ACTIVE'
 ))
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_PARTICIPATION_REQUIRED_OR_JOB_TERMINAL'); END;

CREATE TRIGGER cross_company_record_responsibility_no_replace
BEFORE INSERT ON cross_company_record_responsibilities
WHEN EXISTS(SELECT 1 FROM cross_company_record_responsibilities r
  WHERE r.primary_workspace_id=NEW.primary_workspace_id AND r.job_id=NEW.job_id
    AND r.record_kind=NEW.record_kind AND r.record_key=NEW.record_key)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_RECORD_OWNER_IMMUTABLE'); END;

CREATE TRIGGER cross_company_record_responsibilities_no_update
BEFORE UPDATE ON cross_company_record_responsibilities
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_RECORD_OWNER_IMMUTABLE'); END;
CREATE TRIGGER cross_company_record_responsibilities_no_delete
BEFORE DELETE ON cross_company_record_responsibilities
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_RECORD_OWNER_IMMUTABLE'); END;

-- Compliance responsibility is pinned to the exact requirement revision. Each
-- reassignment is a new immutable version; grants are a snapshot for that
-- version, not a global permission on a form or technician.
CREATE TABLE cross_company_compliance_assignments (
  assignment_id TEXT PRIMARY KEY,
  primary_workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  assignment_version INTEGER NOT NULL CHECK(assignment_version>=1),
  -- Bind assignments and signer grants to one immutable participation epoch.
  share_version INTEGER NOT NULL CHECK(share_version>=0),
  responsible_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  signer_grant_user_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(signer_grant_user_ids_json)),
  state TEXT NOT NULL CHECK(state IN ('ASSIGNED','REVOKED')),
  assigned_by_user_id TEXT NOT NULL REFERENCES users(id),
  assigned_at_ms INTEGER NOT NULL CHECK(assigned_at_ms>=0),
  UNIQUE(primary_workspace_id,job_id,occurrence_key,assignment_version),
  FOREIGN KEY(primary_workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  FOREIGN KEY(primary_workspace_id,revision_id) REFERENCES form_revisions(workspace_id,id)
);
CREATE INDEX cross_company_compliance_assignments_current_idx
  ON cross_company_compliance_assignments(primary_workspace_id,job_id,occurrence_key,assignment_version DESC);
CREATE VIEW cross_company_compliance_assignment_current AS
SELECT a.* FROM cross_company_compliance_assignments a
WHERE NOT EXISTS (SELECT 1 FROM cross_company_compliance_assignments newer
  WHERE newer.primary_workspace_id=a.primary_workspace_id AND newer.job_id=a.job_id
    AND newer.occurrence_key=a.occurrence_key AND newer.assignment_version>a.assignment_version);

CREATE TABLE cross_company_compliance_signer_grants (
  assignment_id TEXT NOT NULL REFERENCES cross_company_compliance_assignments(assignment_id),
  user_id TEXT NOT NULL REFERENCES users(id),
  granted_by_user_id TEXT NOT NULL REFERENCES users(id),
  granted_at_ms INTEGER NOT NULL CHECK(granted_at_ms>=0),
  PRIMARY KEY(assignment_id,user_id)
);
CREATE TRIGGER cross_company_compliance_assignment_insert_guard
BEFORE INSERT ON cross_company_compliance_assignments
WHEN NEW.assignment_version<>coalesce((SELECT max(a.assignment_version)+1 FROM cross_company_compliance_assignments a
      WHERE a.primary_workspace_id=NEW.primary_workspace_id AND a.job_id=NEW.job_id AND a.occurrence_key=NEW.occurrence_key),1)
  OR NOT EXISTS (SELECT 1 FROM compliance_jobs j
      JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
        AND q.occurrence_key=NEW.occurrence_key AND q.revision_id=NEW.revision_id
      JOIN form_revisions r ON r.workspace_id=q.workspace_id AND r.id=q.revision_id AND r.status='PUBLISHED'
      JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id AND d.status='ACTIVE'
      WHERE j.workspace_id=NEW.primary_workspace_id AND j.id=NEW.job_id AND j.status='OPEN')
  OR (NEW.state='ASSIGNED' AND NEW.responsible_workspace_id<>NEW.primary_workspace_id AND NOT EXISTS (
      SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=NEW.primary_workspace_id
        AND p.job_id=NEW.job_id AND p.participant_workspace_id=NEW.responsible_workspace_id
        AND p.state='ACTIVE' AND p.share_version=NEW.share_version))
  OR (NEW.responsible_workspace_id=NEW.primary_workspace_id AND NEW.share_version<>0)
  OR NOT EXISTS (SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=m.user_id AND im.provider_id='firebase'
      WHERE m.workspace_id=NEW.primary_workspace_id AND m.user_id=NEW.assigned_by_user_id
        AND m.membership_status='ACTIVE' AND m.role IN ('owner_admin','super_admin')
        AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
        AND EXISTS(SELECT 1 FROM privileged_identity_approvals approval WHERE approval.user_id=m.user_id
          AND approval.workspace_id=m.workspace_id AND approval.role=m.role AND approval.provider_id=im.provider_id
          AND approval.provider_subject_id=im.provider_subject_id AND approval.revoked_at IS NULL)
        AND (m.role<>'super_admin' OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins protected
          JOIN g01_protected_admin_pair_completions complete ON complete.generation=protected.generation
            AND complete.operation_id=protected.operation_id AND complete.firebase_project_id=protected.firebase_project_id
          WHERE protected.user_id=m.user_id AND protected.provider_id=im.provider_id
            AND protected.provider_subject_id=im.provider_subject_id
            AND protected.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions))))
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_ASSIGNMENT_INVALID'); END;
CREATE TRIGGER cross_company_compliance_assignments_no_replace
BEFORE INSERT ON cross_company_compliance_assignments
WHEN EXISTS(SELECT 1 FROM cross_company_compliance_assignments a WHERE a.assignment_id=NEW.assignment_id)
  OR EXISTS(SELECT 1 FROM cross_company_compliance_assignments a
    WHERE a.primary_workspace_id=NEW.primary_workspace_id AND a.job_id=NEW.job_id
      AND a.occurrence_key=NEW.occurrence_key AND a.assignment_version=NEW.assignment_version)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_ASSIGNMENT_IMMUTABLE'); END;

CREATE TRIGGER cross_company_compliance_assignments_no_update
BEFORE UPDATE ON cross_company_compliance_assignments
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_ASSIGNMENT_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_assignments_no_delete
BEFORE DELETE ON cross_company_compliance_assignments
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_ASSIGNMENT_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_signer_grant_insert_guard
BEFORE INSERT ON cross_company_compliance_signer_grants
WHEN NOT EXISTS (SELECT 1 FROM cross_company_compliance_assignments a
    JOIN cross_company_compliance_assignment_current current ON current.assignment_id=a.assignment_id
    JOIN compliance_active_requirements q ON q.workspace_id=a.primary_workspace_id AND q.job_id=a.job_id
      AND q.occurrence_key=a.occurrence_key AND q.revision_id=a.revision_id
    JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=NEW.user_id
      AND m.membership_status='ACTIVE'
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id
    WHERE a.assignment_id=NEW.assignment_id AND a.state='ASSIGNED'
      AND NEW.granted_by_user_id=a.assigned_by_user_id AND NEW.granted_at_ms=a.assigned_at_ms
      AND EXISTS(SELECT 1 FROM json_each(a.signer_grant_user_ids_json) snapshot WHERE snapshot.value=NEW.user_id)
      AND a.responsible_workspace_id<>a.primary_workspace_id
      AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=a.primary_workspace_id
        AND p.job_id=a.job_id AND p.participant_workspace_id=a.responsible_workspace_id
        AND p.state='ACTIVE' AND p.share_version=a.share_version)
      AND (m.role='technician' OR tp.active=1))
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_SIGNER_INELIGIBLE'); END;
CREATE TRIGGER cross_company_compliance_signer_grants_no_update
BEFORE UPDATE ON cross_company_compliance_signer_grants
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_GRANT_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_signer_grants_no_replace
BEFORE INSERT ON cross_company_compliance_signer_grants
WHEN EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants g
  WHERE g.assignment_id=NEW.assignment_id AND g.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_GRANT_IMMUTABLE'); END;
CREATE TRIGGER cross_company_compliance_signer_grants_no_delete
BEFORE DELETE ON cross_company_compliance_signer_grants
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_COMPLIANCE_GRANT_IMMUTABLE'); END;

-- The pending-operation view supplies the membership role consumed by the
-- historical signoff actor guard. Permit a participant-only signer to create
-- a pending SIGN operation, but no other action; the occurrence-specific
-- signoff trigger below still requires the exact current grant and share.
DROP VIEW IF EXISTS compliance_pending_operations;
CREATE VIEW compliance_pending_operations AS
SELECT o.*,coalesce(primary_member.role,participant_member.role) AS role
FROM compliance_operations o
JOIN users actor ON actor.id=o.actor_id AND actor.disabled=0
LEFT JOIN workspace_memberships primary_member ON primary_member.workspace_id=o.workspace_id
  AND primary_member.user_id=o.actor_id AND primary_member.membership_status='ACTIVE'
LEFT JOIN cross_company_compliance_assignment_current ca ON ca.primary_workspace_id=o.workspace_id
  AND ca.job_id=o.target_id AND ca.state='ASSIGNED'
LEFT JOIN cross_company_compliance_signer_grants cg ON cg.assignment_id=ca.assignment_id AND cg.user_id=o.actor_id
LEFT JOIN cross_company_participation share ON share.primary_workspace_id=ca.primary_workspace_id
  AND share.job_id=ca.job_id AND share.participant_workspace_id=ca.responsible_workspace_id AND share.state='ACTIVE'
LEFT JOIN workspace_memberships participant_member ON participant_member.workspace_id=ca.responsible_workspace_id
  AND participant_member.user_id=o.actor_id AND participant_member.membership_status='ACTIVE'
WHERE NOT EXISTS(SELECT 1 FROM compliance_receipts r WHERE r.operation_id=o.id)
  AND (primary_member.user_id IS NOT NULL OR (o.action='SIGN' AND cg.user_id IS NOT NULL
    AND share.participant_workspace_id IS NOT NULL AND participant_member.user_id IS NOT NULL
    AND ca.responsible_workspace_id<>o.workspace_id));

-- Preserve the full existing signoff answer/version checks and primary-business
-- signer path, while permitting only an explicitly assigned, revision-pinned
-- participant technician. Runtime still checks fresh auth and current share.
DROP TRIGGER IF EXISTS compliance_signoffs_actor;
CREATE TRIGGER compliance_signoffs_actor BEFORE INSERT ON compliance_signoffs BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='SIGN'
   AND EXISTS(SELECT 1 FROM workspace_memberships primary_actor
     WHERE primary_actor.workspace_id=j.workspace_id AND primary_actor.user_id=o.actor_id
       AND primary_actor.membership_status='ACTIVE'
       AND (primary_actor.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW')))
 ) AND NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=j.workspace_id AND a.job_id=j.id
    AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
  JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=o.actor_id
  JOIN cross_company_participation p ON p.primary_workspace_id=j.workspace_id AND p.job_id=j.id
    AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
  JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=o.actor_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=o.actor_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='SIGN' AND a.responsible_workspace_id<>j.workspace_id
   AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
   AND (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
      WHERE tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id AND tp.active=1))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;

-- Signing sessions remain short-lived and single-use. Preserve the primary
-- path while allowing issuance/use under the responsible participant's current
-- membership and the exact revision grant captured by the active assignment.
ALTER TABLE compliance_signing_sessions ADD COLUMN share_version INTEGER NOT NULL DEFAULT 0 CHECK(share_version>=0);
-- Session authorization is scoped to the responsible business as well as its
-- participation epoch; two businesses can independently have share_version=1.
ALTER TABLE compliance_signing_sessions ADD COLUMN responsible_workspace_id TEXT NOT NULL DEFAULT '';
ALTER TABLE compliance_signing_sessions ADD COLUMN assignment_id TEXT REFERENCES cross_company_compliance_assignments(assignment_id);
-- Sessions issued before this migration were primary-business sessions. Fill
-- attribution before installing the stricter insert guard; do not reinterpret
-- them as participant sessions or modify any signed/history records.
-- 0040's update guard deliberately rejects every identity/scope mutation.
-- This migration-only, deterministic primary attribution is the sole exception:
-- remove the guard for this statement, then immediately restore it with the
-- newly added authorization-scope columns included in its immutable identity.
DROP TRIGGER IF EXISTS compliance_signing_sessions_update_guard;
UPDATE compliance_signing_sessions SET responsible_workspace_id=workspace_id
WHERE responsible_workspace_id='';
CREATE TRIGGER compliance_signing_sessions_update_guard
BEFORE UPDATE ON compliance_signing_sessions
WHEN NEW.session_id_hash IS NOT OLD.session_id_hash
  OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.job_id IS NOT OLD.job_id
  OR NEW.actor_id IS NOT OLD.actor_id
  OR NEW.idempotency_key_hash IS NOT OLD.idempotency_key_hash
  OR NEW.firebase_auth_time IS NOT OLD.firebase_auth_time
  OR NEW.issued_at_ms IS NOT OLD.issued_at_ms
  OR NEW.expires_at_ms IS NOT OLD.expires_at_ms
  OR NEW.created_request_id IS NOT OLD.created_request_id
  OR NEW.share_version IS NOT OLD.share_version
  OR NEW.responsible_workspace_id IS NOT OLD.responsible_workspace_id
  OR NEW.assignment_id IS NOT OLD.assignment_id
  OR (OLD.revoked_request_id IS NOT NULL AND NEW.revoked_request_id IS NOT OLD.revoked_request_id)
  OR OLD.revoked_at_ms IS NOT NULL
  OR NEW.revoked_at_ms IS NULL
  OR NEW.revoked_at_ms < OLD.issued_at_ms
  OR NEW.revoked_reason IS NULL
  OR NEW.revoked_request_id IS NULL
BEGIN SELECT RAISE(ABORT,'SIGNING_SESSION_IMMUTABLE'); END;
DROP TRIGGER IF EXISTS compliance_signing_sessions_insert_guard;
CREATE TRIGGER compliance_signing_sessions_insert_guard
BEFORE INSERT ON compliance_signing_sessions
WHEN NEW.revoked_at_ms IS NOT NULL OR NEW.revoked_reason IS NOT NULL
  OR NEW.firebase_auth_time * 1000 > NEW.issued_at_ms + 300000
  OR NEW.issued_at_ms - NEW.firebase_auth_time * 1000 > 300000
  OR NOT EXISTS (
    SELECT 1 FROM compliance_jobs j JOIN workspace_memberships m ON m.workspace_id=j.workspace_id
      AND m.user_id=NEW.actor_id AND m.membership_status='ACTIVE'
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
    JOIN form_revisions r ON r.workspace_id=q.workspace_id AND r.id=q.revision_id AND r.status='PUBLISHED'
    JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id AND d.status='ACTIVE'
    JOIN compliance_signer_grants g ON g.workspace_id=q.workspace_id AND g.revision_id=q.revision_id AND g.user_id=NEW.actor_id
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND NEW.share_version=0
      AND NEW.responsible_workspace_id=j.workspace_id
  ) AND NOT EXISTS (
    SELECT 1 FROM compliance_jobs j JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
    JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=j.workspace_id AND a.job_id=j.id
      AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
    JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=NEW.actor_id
    JOIN cross_company_participation p ON p.primary_workspace_id=j.workspace_id AND p.job_id=j.id
      AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
    JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=NEW.actor_id AND m.membership_status='ACTIVE'
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
      AND a.responsible_workspace_id<>j.workspace_id
      AND NEW.share_version=a.share_version
      AND NEW.responsible_workspace_id=a.responsible_workspace_id
      AND NEW.assignment_id=a.assignment_id
      AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
      AND (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
        WHERE tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id AND tp.active=1))
  )
BEGIN SELECT RAISE(ABORT,'SIGNING_SESSION_INELIGIBLE'); END;

DROP TRIGGER IF EXISTS compliance_signing_session_uses_insert_guard;
CREATE TRIGGER compliance_signing_session_uses_insert_guard
BEFORE INSERT ON compliance_signing_session_uses
WHEN NOT EXISTS (
  SELECT 1 FROM compliance_signing_sessions s
  JOIN compliance_operations o ON o.id=NEW.operation_id
  JOIN compliance_signoffs f ON f.operation_id=o.id AND f.workspace_id=NEW.workspace_id AND f.job_id=NEW.job_id
    AND f.occurrence_key=NEW.occurrence_key AND f.answer_version=NEW.answer_version
  JOIN compliance_active_requirements q ON q.workspace_id=f.workspace_id AND q.job_id=f.job_id AND q.occurrence_key=f.occurrence_key
  JOIN compliance_signer_grants legacy ON legacy.workspace_id=q.workspace_id AND legacy.revision_id=q.revision_id AND legacy.user_id=NEW.actor_id
  JOIN compliance_jobs j ON j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id
  JOIN workspace_memberships m ON m.workspace_id=NEW.workspace_id AND m.user_id=NEW.actor_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=NEW.actor_id AND u.disabled=0
  WHERE s.session_id_hash=NEW.session_id_hash AND s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id
    AND s.actor_id=NEW.actor_id AND s.share_version=0 AND s.revoked_at_ms IS NULL AND NEW.used_at_ms>=s.issued_at_ms AND NEW.used_at_ms<s.expires_at_ms
    AND j.status='OPEN' AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.job_id AND o.actor_id=NEW.actor_id
    AND o.action='SIGN' AND f.operation_id=NEW.operation_id
) AND NOT EXISTS (
  SELECT 1 FROM compliance_signing_sessions s
  JOIN compliance_operations o ON o.id=NEW.operation_id
  JOIN compliance_signoffs f ON f.operation_id=o.id AND f.workspace_id=NEW.workspace_id AND f.job_id=NEW.job_id
    AND f.occurrence_key=NEW.occurrence_key AND f.answer_version=NEW.answer_version
  JOIN compliance_active_requirements q ON q.workspace_id=f.workspace_id AND q.job_id=f.job_id AND q.occurrence_key=f.occurrence_key
  JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=q.workspace_id AND a.job_id=q.job_id
    AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
  JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=NEW.actor_id
  JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
    AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
  JOIN compliance_jobs j ON j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id
  JOIN workspace_memberships m ON m.workspace_id=a.responsible_workspace_id AND m.user_id=NEW.actor_id AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=NEW.actor_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  WHERE s.session_id_hash=NEW.session_id_hash AND s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id
    AND s.actor_id=NEW.actor_id AND s.share_version=a.share_version AND s.responsible_workspace_id=a.responsible_workspace_id
    AND s.assignment_id=a.assignment_id
    AND s.revoked_at_ms IS NULL AND NEW.used_at_ms>=s.issued_at_ms AND NEW.used_at_ms<s.expires_at_ms
    AND j.status='OPEN' AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.job_id AND o.actor_id=NEW.actor_id
    AND o.action='SIGN' AND f.operation_id=NEW.operation_id AND a.responsible_workspace_id<>j.workspace_id
    AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
    AND (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
      WHERE tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id AND tp.active=1))
)
BEGIN SELECT RAISE(ABORT,'SIGNING_SESSION_USE_INVALID'); END;
