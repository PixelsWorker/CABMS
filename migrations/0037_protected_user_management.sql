-- Additive protected-admin and workspace-scoped user management schema.
-- No legacy protected UID is copied. The first pair is enrolled only through a
-- signed, owner-authorized operation against the exact D1 target.

-- Existing UID mappings are intentionally left NULL and fail closed until an
-- owner-authorized, project-pinned enrollment binds them explicitly.
ALTER TABLE user_identity_mappings ADD COLUMN firebase_project_id TEXT;
CREATE INDEX user_identity_project_lookup ON user_identity_mappings(provider_id,firebase_project_id,provider_subject_id);
CREATE TRIGGER user_identity_mapping_no_update BEFORE UPDATE ON user_identity_mappings
BEGIN SELECT RAISE(ABORT,'FIREBASE_IDENTITY_MAPPING_IMMUTABLE'); END;

ALTER TABLE workspace_memberships
  ADD COLUMN membership_status TEXT NOT NULL DEFAULT 'ACTIVE'
  CHECK (membership_status IN ('ACTIVE','SUSPENDED','REVOKED'));
ALTER TABLE workspace_memberships ADD COLUMN membership_status_updated_at TEXT;
ALTER TABLE workspace_memberships ADD COLUMN membership_status_updated_by TEXT REFERENCES users(id);

CREATE TABLE g01_protected_admin_pair_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  audit_reference TEXT NOT NULL UNIQUE,
  operation_kind TEXT NOT NULL CHECK(operation_kind IN ('BOOTSTRAP','REPLACE')),
  generation INTEGER NOT NULL CHECK(generation>=1),
  target_database_id TEXT NOT NULL CHECK(length(trim(target_database_id)) BETWEEN 1 AND 200),
  firebase_project_id TEXT NOT NULL CHECK(length(trim(firebase_project_id)) BETWEEN 1 AND 128),
  authorized_workspace_id TEXT REFERENCES workspaces(id),
  authorized_by TEXT REFERENCES users(id),
  owner_authorization_reference TEXT NOT NULL CHECK(length(trim(owner_authorization_reference)) BETWEEN 1 AND 200),
  slot_1_user_id TEXT NOT NULL REFERENCES users(id),
  slot_1_firebase_uid TEXT NOT NULL CHECK(length(trim(slot_1_firebase_uid)) BETWEEN 1 AND 128),
  slot_2_user_id TEXT NOT NULL REFERENCES users(id),
  slot_2_firebase_uid TEXT NOT NULL CHECK(length(trim(slot_2_firebase_uid)) BETWEEN 1 AND 128),
  workspace_scope_json TEXT NOT NULL CHECK(json_valid(workspace_scope_json) AND json_type(workspace_scope_json)='array'),
  signature_algorithm TEXT NOT NULL CHECK(signature_algorithm='Ed25519'),
  signing_key_id TEXT NOT NULL,
  signature_bytes TEXT NOT NULL CHECK(length(trim(signature_bytes)) BETWEEN 1 AND 2048),
  canonical_manifest_json TEXT NOT NULL CHECK(json_valid(canonical_manifest_json)),
  created_at TEXT NOT NULL,
  CHECK(slot_1_user_id<>slot_2_user_id AND slot_1_firebase_uid<>slot_2_firebase_uid),
  CHECK(json_array_length(workspace_scope_json) BETWEEN 1 AND 21)
);
CREATE TRIGGER g01_protected_admin_pair_operation_insert_guard BEFORE INSERT ON g01_protected_admin_pair_operations
WHEN NEW.signature_algorithm<>'Ed25519'
 OR json_extract(NEW.canonical_manifest_json,'$.operation_id') IS NOT NEW.operation_id
 OR json_extract(NEW.canonical_manifest_json,'$.nonce') IS NOT NEW.nonce
 OR json_extract(NEW.canonical_manifest_json,'$.audit_reference') IS NOT NEW.audit_reference
 OR json_extract(NEW.canonical_manifest_json,'$.permitted_action') IS NOT 'bootstrap_protected_admin_pair'
 OR json_extract(NEW.canonical_manifest_json,'$.generation') IS NOT NEW.generation
 OR json_extract(NEW.canonical_manifest_json,'$.target_id') IS NOT NEW.target_database_id
 OR json_extract(NEW.canonical_manifest_json,'$.firebase_project_id') IS NOT NEW.firebase_project_id
 OR json_extract(NEW.canonical_manifest_json,'$.owner_authorization_reference') IS NOT NEW.owner_authorization_reference
 OR json_extract(NEW.canonical_manifest_json,'$.operator_uid') IS NULL
 OR json_extract(NEW.canonical_manifest_json,'$.slot_1_user_id') IS NOT NEW.slot_1_user_id
 OR json_extract(NEW.canonical_manifest_json,'$.slot_2_user_id') IS NOT NEW.slot_2_user_id
 OR json_extract(NEW.canonical_manifest_json,'$.slot_1_uid') IS NOT NEW.slot_1_firebase_uid
 OR json_extract(NEW.canonical_manifest_json,'$.slot_2_uid') IS NOT NEW.slot_2_firebase_uid
 OR json_extract(NEW.canonical_manifest_json,'$.workspace_scope') IS NOT NEW.workspace_scope_json
 OR (SELECT count(DISTINCT value) FROM json_each(NEW.workspace_scope_json))<>json_array_length(NEW.workspace_scope_json)
 OR (NEW.operation_kind='BOOTSTRAP' AND (NEW.generation<>1 OR NEW.authorized_by IS NOT NULL OR NEW.authorized_workspace_id IS NOT NULL
   OR EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations)
   OR EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.provider_id='firebase'
     AND im.provider_subject_id IN (NEW.slot_1_firebase_uid,NEW.slot_2_firebase_uid))))
 OR (NEW.operation_kind='REPLACE' AND (NEW.authorized_by IS NULL OR NEW.authorized_workspace_id IS NULL
   OR NEW.generation<>COALESCE((SELECT max(generation)+1 FROM g01_protected_admin_pair_completions),0)
   OR NEW.target_database_id IS NOT (SELECT database_target_id FROM g01_environment_identity WHERE singleton=1)
   OR NEW.firebase_project_id IS NOT (SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
   OR NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r
     WHERE r.request_id=NEW.audit_reference AND r.status='APPROVED' AND r.generation=NEW.generation
       AND r.firebase_project_id=NEW.firebase_project_id AND r.expires_at>NEW.created_at
       AND ((r.slot=1 AND r.proposed_user_id=NEW.slot_1_user_id AND r.proposed_firebase_uid=NEW.slot_1_firebase_uid)
         OR (r.slot=2 AND r.proposed_user_id=NEW.slot_2_user_id AND r.proposed_firebase_uid=NEW.slot_2_firebase_uid))
       AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals a
         JOIN g01_protected_firebase_admins p ON p.user_id=a.approver_user_id
           AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
         WHERE a.request_id=r.request_id)=2)))
 OR (NEW.operation_kind='REPLACE' AND NOT EXISTS (
   SELECT 1 FROM workspace_memberships wm
   JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
   JOIN user_identity_mappings im ON im.user_id=actor.id AND im.provider_id='firebase'
     AND im.firebase_project_id=NEW.firebase_project_id
   JOIN privileged_identity_approvals a ON a.user_id=actor.id AND a.workspace_id=wm.workspace_id
     AND a.role='owner_admin' AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
   WHERE wm.workspace_id=NEW.authorized_workspace_id AND wm.user_id=NEW.authorized_by
     AND wm.role IN ('owner_admin','super_admin') AND wm.membership_status='ACTIVE'))
 OR (NEW.operation_kind='REPLACE' AND NEW.authorized_by IN (NEW.slot_1_user_id,NEW.slot_2_user_id))
 OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id=NEW.slot_1_user_id AND u.disabled=0)
 OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id=NEW.slot_2_user_id AND u.disabled=0)
 OR EXISTS (SELECT 1 FROM user_identity_mappings im WHERE im.provider_id='firebase'
   AND (im.provider_subject_id IN (NEW.slot_1_firebase_uid,NEW.slot_2_firebase_uid)
     OR (im.user_id=NEW.slot_1_user_id AND im.firebase_project_id=NEW.firebase_project_id)
     OR (im.user_id=NEW.slot_2_user_id AND im.firebase_project_id=NEW.firebase_project_id)))
 OR EXISTS (SELECT 1 FROM json_each(NEW.workspace_scope_json) s LEFT JOIN workspaces w ON w.id=s.value WHERE w.id IS NULL)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_OPERATION_INVALID'); END;
CREATE TRIGGER g01_protected_admin_pair_operation_no_update BEFORE UPDATE ON g01_protected_admin_pair_operations
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_operation_no_delete BEFORE DELETE ON g01_protected_admin_pair_operations
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_operation_no_replace BEFORE INSERT ON g01_protected_admin_pair_operations
WHEN EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations WHERE operation_id=NEW.operation_id OR nonce=NEW.nonce OR audit_reference=NEW.audit_reference)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_REPLAY'); END;

CREATE TABLE g01_protected_firebase_admins (
  slot INTEGER PRIMARY KEY CHECK(slot IN (1,2)),
  generation INTEGER NOT NULL CHECK(generation>=1),
  operation_id TEXT NOT NULL REFERENCES g01_protected_admin_pair_operations(operation_id),
  user_id TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL CHECK(provider_id='firebase'),
  provider_subject_id TEXT NOT NULL CHECK(length(trim(provider_subject_id)) BETWEEN 1 AND 128),
  firebase_project_id TEXT NOT NULL,
  established_at TEXT NOT NULL,
  UNIQUE(user_id), UNIQUE(firebase_project_id,provider_subject_id)
);
CREATE TRIGGER g01_protected_firebase_admin_insert_guard BEFORE INSERT ON g01_protected_firebase_admins
WHEN NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o WHERE o.operation_id=NEW.operation_id
  AND o.generation=NEW.generation AND o.firebase_project_id=NEW.firebase_project_id
  AND ((NEW.slot=1 AND o.slot_1_user_id=NEW.user_id AND o.slot_1_firebase_uid=NEW.provider_subject_id)
    OR (NEW.slot=2 AND o.slot_2_user_id=NEW.user_id AND o.slot_2_firebase_uid=NEW.provider_subject_id)))
 OR NOT EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.user_id=NEW.user_id AND im.provider_id=NEW.provider_id
   AND im.provider_subject_id=NEW.provider_subject_id AND im.firebase_project_id=NEW.firebase_project_id)
 OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins WHERE slot=NEW.slot OR user_id=NEW.user_id
   OR (firebase_project_id=NEW.firebase_project_id AND provider_subject_id=NEW.provider_subject_id))
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_ROW_INVALID'); END;
CREATE TRIGGER g01_protected_firebase_admin_no_delete BEFORE DELETE ON g01_protected_firebase_admins
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_firebase_admin_update_guard BEFORE UPDATE ON g01_protected_firebase_admins
WHEN NEW.slot IS NOT OLD.slot OR NEW.generation<=OLD.generation
 OR NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o
   WHERE o.operation_id=NEW.operation_id AND o.operation_kind='REPLACE' AND o.generation=NEW.generation
     AND o.firebase_project_id=NEW.firebase_project_id
     AND ((NEW.slot=1 AND o.slot_1_user_id=NEW.user_id AND o.slot_1_firebase_uid=NEW.provider_subject_id)
       OR (NEW.slot=2 AND o.slot_2_user_id=NEW.user_id AND o.slot_2_firebase_uid=NEW.provider_subject_id)))
 OR NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r
   WHERE r.request_id=(SELECT audit_reference FROM g01_protected_admin_pair_operations WHERE operation_id=NEW.operation_id)
     AND r.status='APPROVED' AND r.generation=NEW.generation AND r.slot=NEW.slot
     AND r.prior_user_id=OLD.user_id AND r.proposed_user_id=NEW.user_id AND r.proposed_firebase_uid=NEW.provider_subject_id
     AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals a
       JOIN g01_protected_firebase_admins p ON p.user_id=a.approver_user_id
         AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
       WHERE a.request_id=r.request_id)=2)
 OR NOT EXISTS(SELECT 1 FROM users u JOIN user_identity_mappings im ON im.user_id=u.id
   WHERE u.id=NEW.user_id AND u.disabled=0 AND im.provider_id='firebase' AND im.provider_subject_id=NEW.provider_subject_id)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_CHANGE_NOT_DUAL_APPROVED'); END;

CREATE TABLE g01_protected_admin_pair_completions (
  generation INTEGER PRIMARY KEY CHECK(generation>=1),
  operation_id TEXT NOT NULL UNIQUE REFERENCES g01_protected_admin_pair_operations(operation_id),
  target_database_id TEXT NOT NULL,
  firebase_project_id TEXT NOT NULL,
  workspace_scope_json TEXT NOT NULL CHECK(json_valid(workspace_scope_json) AND json_type(workspace_scope_json)='array'),
  completed_by TEXT REFERENCES users(id),
  owner_authorization_reference TEXT NOT NULL,
  completed_at TEXT NOT NULL
);
CREATE TRIGGER g01_protected_admin_pair_completion_guard BEFORE INSERT ON g01_protected_admin_pair_completions
WHEN NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o WHERE o.operation_id=NEW.operation_id
  AND o.generation=NEW.generation AND o.target_database_id=NEW.target_database_id
  AND o.firebase_project_id=NEW.firebase_project_id AND o.workspace_scope_json=NEW.workspace_scope_json
  AND o.authorized_by IS NEW.completed_by AND o.owner_authorization_reference=NEW.owner_authorization_reference)
 OR NEW.generation<>COALESCE((SELECT max(generation)+1 FROM g01_protected_admin_pair_completions),1)
 OR (SELECT count(*) FROM g01_protected_firebase_admins WHERE generation=NEW.generation AND operation_id=NEW.operation_id)<>2
 OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins p JOIN users u ON u.id=p.user_id
   WHERE p.generation=NEW.generation AND p.operation_id=NEW.operation_id AND u.disabled<>0)
 OR (NEW.completed_by IS NOT NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=NEW.completed_by AND u.disabled<>0))
 OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins p WHERE p.generation=NEW.generation AND p.operation_id=NEW.operation_id
   AND ((SELECT count(*) FROM workspace_memberships wm WHERE wm.user_id=p.user_id)<>json_array_length(NEW.workspace_scope_json)
     OR (SELECT count(*) FROM workspace_memberships wm JOIN json_each(NEW.workspace_scope_json) s ON s.value=wm.workspace_id
       WHERE wm.user_id=p.user_id AND wm.role='super_admin' AND wm.membership_status='ACTIVE')<>json_array_length(NEW.workspace_scope_json)
     OR (SELECT count(*) FROM privileged_identity_approvals a JOIN json_each(NEW.workspace_scope_json) s ON s.value=a.workspace_id
       WHERE a.user_id=p.user_id AND a.provider_id='firebase' AND a.provider_subject_id=p.provider_subject_id
         AND a.role='super_admin' AND a.revoked_at IS NULL)<>json_array_length(NEW.workspace_scope_json)
     OR (SELECT count(*) FROM privileged_identity_approvals a WHERE a.user_id=p.user_id
       AND a.role='super_admin' AND a.revoked_at IS NULL)<>json_array_length(NEW.workspace_scope_json)))
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_COMPLETION_INVALID'); END;
CREATE TRIGGER g01_protected_admin_pair_completion_no_update BEFORE UPDATE ON g01_protected_admin_pair_completions
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_COMPLETION_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_completion_no_delete BEFORE DELETE ON g01_protected_admin_pair_completions
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_PAIR_COMPLETION_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_completion_change_execute AFTER INSERT ON g01_protected_admin_pair_completions
WHEN NEW.generation>1
BEGIN UPDATE g01_protected_admin_pair_change_requests SET status='EXECUTED',decided_at=NEW.completed_at
  WHERE request_id=(SELECT audit_reference FROM g01_protected_admin_pair_operations WHERE operation_id=NEW.operation_id)
    AND status='APPROVED'; END;

DROP TRIGGER g01_super_admin_approval_requires_protected_identity;
CREATE TRIGGER g01_super_admin_approval_requires_protected_identity
BEFORE INSERT ON privileged_identity_approvals
WHEN NEW.role='super_admin' AND NOT EXISTS(
  SELECT 1 FROM g01_protected_firebase_admins p
  JOIN g01_protected_admin_pair_operations o ON o.operation_id=p.operation_id AND o.generation=p.generation
  WHERE p.user_id=NEW.user_id AND p.provider_id=NEW.provider_id
    AND p.provider_subject_id=NEW.provider_subject_id AND p.firebase_project_id=o.firebase_project_id
    AND p.generation=COALESCE((SELECT max(generation) FROM g01_protected_admin_pair_completions)+1,1))
BEGIN SELECT RAISE(ABORT,'SUPER_ADMIN_MUST_MATCH_VERIFIED_PAIR'); END;
CREATE TRIGGER g01_legacy_protected_identity_insert_block BEFORE INSERT ON g01_protected_super_admin
BEGIN SELECT RAISE(ABORT,'LEGACY_SINGLETON_BOOTSTRAP_DISABLED'); END;

CREATE TABLE g01_environment_identity (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  operation_id TEXT NOT NULL UNIQUE REFERENCES g01_protected_admin_pair_operations(operation_id),
  firebase_project_id TEXT NOT NULL CHECK(length(trim(firebase_project_id)) BETWEEN 1 AND 128),
  database_target_id TEXT NOT NULL CHECK(length(trim(database_target_id)) BETWEEN 1 AND 200),
  established_by TEXT REFERENCES users(id),
  established_workspace_id TEXT REFERENCES workspaces(id),
  owner_authorization_reference TEXT NOT NULL,
  established_at TEXT NOT NULL
);
CREATE TRIGGER g01_environment_identity_insert_guard BEFORE INSERT ON g01_environment_identity
WHEN EXISTS(SELECT 1 FROM g01_environment_identity)
 OR NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_completions c JOIN g01_protected_admin_pair_operations o
   ON o.operation_id=c.operation_id WHERE c.generation=1 AND c.operation_id=NEW.operation_id
     AND c.firebase_project_id=NEW.firebase_project_id AND c.target_database_id=NEW.database_target_id
     AND o.authorized_by IS NEW.established_by AND o.authorized_workspace_id IS NEW.established_workspace_id
     AND o.owner_authorization_reference=NEW.owner_authorization_reference)
BEGIN SELECT RAISE(ABORT,'ENVIRONMENT_IDENTITY_NOT_PAIR_BOOTSTRAPPED'); END;
CREATE TRIGGER g01_environment_identity_no_update BEFORE UPDATE ON g01_environment_identity
BEGIN SELECT RAISE(ABORT,'FIREBASE_PROJECT_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER g01_environment_identity_no_delete BEFORE DELETE ON g01_environment_identity
BEGIN SELECT RAISE(ABORT,'FIREBASE_PROJECT_IDENTITY_IMMUTABLE'); END;

CREATE TABLE g01_protected_admin_pair_change_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=2),
  slot INTEGER NOT NULL CHECK(slot IN (1,2)),
  prior_user_id TEXT NOT NULL REFERENCES users(id),
  proposed_user_id TEXT NOT NULL REFERENCES users(id),
  proposed_firebase_uid TEXT NOT NULL,
  firebase_project_id TEXT NOT NULL,
  authorized_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  requested_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 10 AND 500),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','EXECUTED')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  CHECK(prior_user_id<>proposed_user_id)
);
CREATE TABLE g01_protected_admin_pair_change_approvals (
  request_id TEXT NOT NULL REFERENCES g01_protected_admin_pair_change_requests(request_id),
  approver_user_id TEXT NOT NULL REFERENCES users(id),
  approved_at TEXT NOT NULL,
  PRIMARY KEY(request_id,approver_user_id)
);
CREATE TRIGGER g01_protected_admin_pair_change_approval_guard BEFORE INSERT ON g01_protected_admin_pair_change_approvals
WHEN NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r JOIN g01_protected_firebase_admins p
   ON p.user_id=NEW.approver_user_id WHERE r.request_id=NEW.request_id AND r.status='PENDING'
     AND r.expires_at>NEW.approved_at AND r.generation=(SELECT max(generation)+1 FROM g01_protected_admin_pair_completions)
     AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions))
 OR EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_approvals WHERE request_id=NEW.request_id AND approver_user_id=NEW.approver_user_id)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_DUAL_APPROVAL_REQUIRED'); END;
CREATE TRIGGER g01_protected_admin_pair_change_no_delete BEFORE DELETE ON g01_protected_admin_pair_change_approvals
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_change_approval_no_update BEFORE UPDATE ON g01_protected_admin_pair_change_approvals
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_change_approval_no_replace BEFORE INSERT ON g01_protected_admin_pair_change_approvals
WHEN EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_approvals WHERE request_id=NEW.request_id AND approver_user_id=NEW.approver_user_id)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_REPLAY'); END;
CREATE TRIGGER g01_protected_admin_pair_change_request_transition BEFORE UPDATE ON g01_protected_admin_pair_change_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.generation IS NOT OLD.generation OR NEW.slot IS NOT OLD.slot
 OR NEW.prior_user_id IS NOT OLD.prior_user_id OR NEW.proposed_user_id IS NOT OLD.proposed_user_id
 OR NEW.proposed_firebase_uid IS NOT OLD.proposed_firebase_uid OR NEW.firebase_project_id IS NOT OLD.firebase_project_id
 OR NEW.requested_by IS NOT OLD.requested_by OR NEW.reason IS NOT OLD.reason OR NEW.expires_at IS NOT OLD.expires_at
 OR NEW.created_at IS NOT OLD.created_at OR OLD.status<>'PENDING'
 OR NOT ((NEW.status='APPROVED' AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals a
       JOIN g01_protected_firebase_admins p ON p.user_id=a.approver_user_id AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
       WHERE a.request_id=OLD.request_id)=2)
     OR NEW.status='REJECTED' AND NEW.decided_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_TRANSITION_INVALID'); END;
CREATE TRIGGER g01_protected_admin_change_no_delete BEFORE DELETE ON g01_protected_admin_pair_change_requests
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_AUDIT_IMMUTABLE'); END;

CREATE TRIGGER g01_protected_admin_pair_change_request_insert_guard BEFORE INSERT ON g01_protected_admin_pair_change_requests
WHEN NEW.generation<>COALESCE((SELECT max(generation)+1 FROM g01_protected_admin_pair_completions),2)
 OR NEW.prior_user_id IS NOT (SELECT user_id FROM g01_protected_firebase_admins WHERE slot=NEW.slot
   AND generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions))
 OR NEW.firebase_project_id IS NOT (SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
 OR NOT EXISTS(SELECT 1 FROM users u JOIN user_identity_mappings im ON im.user_id=u.id
   WHERE u.id=NEW.proposed_user_id AND u.disabled=0 AND im.provider_id='firebase'
     AND im.provider_subject_id=NEW.proposed_firebase_uid AND im.firebase_project_id=NEW.firebase_project_id)
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
   JOIN user_identity_mappings im ON im.user_id=actor.id AND im.provider_id='firebase'
     AND im.firebase_project_id=NEW.firebase_project_id
   JOIN privileged_identity_approvals a ON a.user_id=actor.id AND a.workspace_id=wm.workspace_id
     AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
   WHERE wm.workspace_id=NEW.authorized_workspace_id AND wm.user_id=NEW.requested_by AND wm.membership_status='ACTIVE'
     AND wm.role IN ('owner_admin','super_admin'))
 OR NEW.status<>'PENDING' OR NEW.expires_at<=NEW.created_at
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_REQUEST_INVALID'); END;
CREATE TRIGGER g01_protected_admin_pair_change_request_no_update BEFORE UPDATE ON g01_protected_admin_pair_change_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.generation IS NOT OLD.generation OR NEW.slot IS NOT OLD.slot
 OR NEW.prior_user_id IS NOT OLD.prior_user_id OR NEW.proposed_user_id IS NOT OLD.proposed_user_id
 OR NEW.proposed_firebase_uid IS NOT OLD.proposed_firebase_uid OR NEW.firebase_project_id IS NOT OLD.firebase_project_id
 OR NEW.requested_by IS NOT OLD.requested_by OR NEW.reason IS NOT OLD.reason OR NEW.expires_at IS NOT OLD.expires_at
 OR NEW.created_at IS NOT OLD.created_at OR NOT ((OLD.status='PENDING' AND NEW.status IN ('APPROVED','REJECTED'))
   OR (OLD.status='APPROVED' AND NEW.status='EXECUTED' AND EXISTS(SELECT 1 FROM g01_protected_admin_pair_completions c
      WHERE c.generation=NEW.generation AND c.operation_id=(SELECT operation_id FROM g01_protected_admin_pair_operations WHERE audit_reference=NEW.request_id))))
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_TRANSITION_INVALID'); END;
CREATE TRIGGER g01_protected_admin_pair_change_request_no_delete BEFORE DELETE ON g01_protected_admin_pair_change_requests
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER g01_protected_admin_pair_change_request_no_replace BEFORE INSERT ON g01_protected_admin_pair_change_requests
WHEN EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_CHANGE_REPLAY'); END;
CREATE TRIGGER g01_protected_admin_pair_change_request_approve_guard BEFORE UPDATE OF status ON g01_protected_admin_pair_change_requests
WHEN OLD.status='PENDING' AND NEW.status='APPROVED'
 AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals a
   JOIN g01_protected_firebase_admins p ON p.user_id=a.approver_user_id
     AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
   WHERE a.request_id=OLD.request_id)<>2
BEGIN SELECT RAISE(ABORT,'PROTECTED_ADMIN_DUAL_APPROVAL_REQUIRED'); END;

CREATE TABLE user_enrollment_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  firebase_project_id TEXT NOT NULL,
  provider_id TEXT NOT NULL CHECK(provider_id='firebase'),
  provider_subject_id TEXT NOT NULL CHECK(length(trim(provider_subject_id)) BETWEEN 1 AND 128),
  email TEXT NOT NULL,
  display_name TEXT,
  workspace_id TEXT REFERENCES workspaces(id),
  approved_workspace_id TEXT REFERENCES workspaces(id),
  requested_role TEXT NOT NULL CHECK(requested_role IN ('office_staff','technician')),
  approved_role TEXT CHECK(approved_role IN ('office_staff','technician','owner_admin')),
  status TEXT NOT NULL CHECK(status IN ('PENDING','APPROVED','REJECTED')) DEFAULT 'PENDING',
  target_user_id TEXT REFERENCES users(id),
  reviewed_by TEXT REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(firebase_project_id,provider_subject_id),
  CHECK((status='PENDING' AND target_user_id IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL AND approved_role IS NULL)
    OR (status='APPROVED' AND target_user_id IS NOT NULL AND approved_workspace_id IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND approved_role IS NOT NULL)
    OR (status='REJECTED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND approved_role IS NULL))
);
CREATE INDEX user_enrollment_pending_workspace ON user_enrollment_requests(workspace_id,status,created_at);

CREATE TABLE user_management_audit_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('ACCESS_REQUESTED','ACCESS_APPROVED','ACCESS_REJECTED','ROLE_CHANGED','MEMBERSHIP_SUSPENDED','MEMBERSHIP_REACTIVATED','MEMBERSHIP_REVOKED','ACCOUNT_SUSPENDED','ACCOUNT_REACTIVATED')),
  actor_user_id TEXT REFERENCES users(id),
  actor_provider_id TEXT,
  actor_provider_subject_id TEXT,
  target_user_id TEXT REFERENCES users(id),
  target_firebase_project_id TEXT,
  target_provider_subject_id TEXT,
  target_email TEXT,
  workspace_id TEXT REFERENCES workspaces(id),
  old_role TEXT,
  new_role TEXT,
  old_status TEXT,
  new_status TEXT,
  occurred_at TEXT NOT NULL,
  UNIQUE(request_id,event_type)
);
CREATE TRIGGER user_management_audit_no_update BEFORE UPDATE ON user_management_audit_events
BEGIN SELECT RAISE(ABORT,'USER_MANAGEMENT_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER user_management_audit_no_delete BEFORE DELETE ON user_management_audit_events
BEGIN SELECT RAISE(ABORT,'USER_MANAGEMENT_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER user_management_audit_no_replace BEFORE INSERT ON user_management_audit_events
WHEN EXISTS(SELECT 1 FROM user_management_audit_events WHERE event_id=NEW.event_id OR (request_id=NEW.request_id AND event_type=NEW.event_type))
BEGIN SELECT RAISE(ABORT,'USER_MANAGEMENT_AUDIT_REPLAY'); END;

CREATE TABLE user_admin_membership_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL CHECK(operation IN ('ROLE_CHANGE','SUSPEND','REACTIVATE','REVOKE')),
  expected_role TEXT NOT NULL CHECK(expected_role IN ('owner_admin','office_staff','technician')),
  next_role TEXT NOT NULL CHECK(next_role IN ('owner_admin','office_staff','technician')),
  expected_status TEXT NOT NULL CHECK(expected_status IN ('ACTIVE','SUSPENDED','REVOKED')),
  next_status TEXT NOT NULL CHECK(next_status IN ('ACTIVE','SUSPENDED','REVOKED')),
  occurred_at TEXT NOT NULL,
  CHECK(user_id<>actor_user_id),
  CHECK((operation='ROLE_CHANGE' AND expected_role<>next_role AND expected_status=next_status)
    OR (operation='SUSPEND' AND expected_status='ACTIVE' AND next_status='SUSPENDED' AND expected_role=next_role)
    OR (operation='REACTIVATE' AND expected_status='SUSPENDED' AND next_status='ACTIVE' AND expected_role=next_role)
    OR (operation='REVOKE' AND expected_status<>'REVOKED' AND next_status='REVOKED' AND expected_role=next_role))
);
CREATE TRIGGER user_admin_membership_event_guard BEFORE INSERT ON user_admin_membership_events
WHEN EXISTS(SELECT 1 FROM user_admin_membership_events WHERE event_id=NEW.event_id)
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships target WHERE target.workspace_id=NEW.workspace_id AND target.user_id=NEW.user_id
   AND target.role=NEW.expected_role AND target.membership_status=NEW.expected_status)
 OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins p WHERE p.user_id=NEW.user_id)
 OR (NEW.expected_role='owner_admin' AND NOT EXISTS(SELECT 1 FROM workspace_memberships admin_wm
   JOIN users admin_user ON admin_user.id=admin_wm.user_id AND admin_user.disabled=0
   JOIN user_identity_mappings admin_im ON admin_im.user_id=admin_user.id AND admin_im.provider_id='firebase'
   JOIN privileged_identity_approvals admin_a ON admin_a.user_id=admin_user.id AND admin_a.workspace_id=admin_wm.workspace_id
     AND admin_a.role='super_admin' AND admin_a.provider_id=admin_im.provider_id
     AND admin_a.provider_subject_id=admin_im.provider_subject_id AND admin_a.revoked_at IS NULL
   WHERE admin_wm.workspace_id=NEW.workspace_id AND admin_wm.user_id=NEW.actor_user_id
     AND admin_wm.role='super_admin' AND admin_wm.membership_status='ACTIVE'))
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
   JOIN user_identity_mappings im ON im.user_id=actor.id AND im.provider_id='firebase'
   JOIN privileged_identity_approvals a ON a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
     AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
   WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.actor_user_id AND wm.membership_status='ACTIVE'
     AND wm.role IN ('owner_admin','super_admin'))
 OR (NEW.next_role='owner_admin' AND (NOT EXISTS(SELECT 1 FROM user_identity_mappings im
   WHERE im.user_id=NEW.user_id AND im.provider_id='firebase')
   OR NOT EXISTS(SELECT 1 FROM workspace_memberships actor_wm
     JOIN users actor ON actor.id=actor_wm.user_id AND actor.disabled=0
     JOIN user_identity_mappings actor_im ON actor_im.user_id=actor.id AND actor_im.provider_id='firebase'
     JOIN privileged_identity_approvals actor_a ON actor_a.user_id=actor.id AND actor_a.workspace_id=actor_wm.workspace_id
       AND actor_a.role='super_admin' AND actor_a.provider_id=actor_im.provider_id
       AND actor_a.provider_subject_id=actor_im.provider_subject_id AND actor_a.revoked_at IS NULL
     WHERE actor_wm.workspace_id=NEW.workspace_id AND actor_wm.user_id=NEW.actor_user_id
       AND actor_wm.role='super_admin' AND actor_wm.membership_status='ACTIVE')))
BEGIN SELECT RAISE(ABORT,'USER_MEMBERSHIP_CHANGE_NOT_AUTHORIZED'); END;
CREATE TRIGGER user_admin_membership_event_apply AFTER INSERT ON user_admin_membership_events
BEGIN
  UPDATE privileged_identity_approvals SET revoked_at=NEW.occurred_at,revoked_by=NEW.actor_user_id
   WHERE user_id=NEW.user_id AND workspace_id=NEW.workspace_id AND role='owner_admin' AND revoked_at IS NULL
     AND NEW.next_role<>'owner_admin';
  UPDATE workspace_memberships SET role=NEW.next_role,membership_status=NEW.next_status,
    membership_status_updated_at=NEW.occurred_at,membership_status_updated_by=NEW.actor_user_id,updated_at=NEW.occurred_at
   WHERE workspace_id=NEW.workspace_id AND user_id=NEW.user_id AND role=NEW.expected_role
     AND membership_status=NEW.expected_status;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'USER_MEMBERSHIP_CHANGE_CONFLICT') END;
  INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
   SELECT 'user_admin_'||NEW.event_id,NEW.user_id,'firebase',im.provider_subject_id,NEW.workspace_id,'owner_admin',NEW.occurred_at,NEW.actor_user_id
   FROM user_identity_mappings im WHERE im.user_id=NEW.user_id AND im.provider_id='firebase'
     AND NEW.expected_role<>'owner_admin' AND NEW.next_role='owner_admin';
  INSERT INTO user_management_audit_events(event_id,request_id,event_type,actor_user_id,actor_provider_id,actor_provider_subject_id,
    target_user_id,target_firebase_project_id,target_provider_subject_id,workspace_id,old_role,new_role,old_status,new_status,occurred_at)
   SELECT 'audit_'||NEW.event_id,NEW.event_id,
    CASE WHEN NEW.expected_role<>NEW.next_role THEN 'ROLE_CHANGED' WHEN NEW.next_status='SUSPENDED' THEN 'MEMBERSHIP_SUSPENDED'
      WHEN NEW.next_status='REVOKED' THEN 'MEMBERSHIP_REVOKED' ELSE 'MEMBERSHIP_REACTIVATED' END,
    NEW.actor_user_id,aim.provider_id,aim.provider_subject_id,NEW.user_id,e.firebase_project_id,tim.provider_subject_id,
    NEW.workspace_id,NEW.expected_role,NEW.next_role,NEW.expected_status,NEW.next_status,NEW.occurred_at
   FROM g01_environment_identity e
     JOIN user_identity_mappings aim ON aim.user_id=NEW.actor_user_id AND aim.provider_id='firebase' AND aim.firebase_project_id=e.firebase_project_id
     JOIN user_identity_mappings tim ON tim.user_id=NEW.user_id AND tim.provider_id='firebase' AND tim.firebase_project_id=e.firebase_project_id
   WHERE e.singleton=1;
END;
CREATE TRIGGER user_admin_membership_event_no_update BEFORE UPDATE ON user_admin_membership_events
BEGIN SELECT RAISE(ABORT,'USER_MEMBERSHIP_EVENT_IMMUTABLE'); END;
CREATE TRIGGER user_admin_membership_event_no_delete BEFORE DELETE ON user_admin_membership_events
BEGIN SELECT RAISE(ABORT,'USER_MEMBERSHIP_EVENT_IMMUTABLE'); END;
CREATE TRIGGER user_admin_membership_event_no_replace BEFORE INSERT ON user_admin_membership_events
WHEN EXISTS(SELECT 1 FROM user_admin_membership_events WHERE event_id=NEW.event_id)
BEGIN SELECT RAISE(ABORT,'USER_MEMBERSHIP_EVENT_REPLAY'); END;

-- Global account activation/suspension is reserved for a verified protected
-- Super Admin. Workspace admins continue to suspend a single membership above.
CREATE TABLE user_account_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL CHECK(operation IN ('SUSPEND','ACTIVATE')),
  expected_disabled INTEGER NOT NULL CHECK(expected_disabled IN (0,1)),
  next_disabled INTEGER NOT NULL CHECK(next_disabled IN (0,1)),
  occurred_at TEXT NOT NULL,
  CHECK(user_id<>actor_user_id),
  CHECK((operation='SUSPEND' AND expected_disabled=0 AND next_disabled=1)
    OR (operation='ACTIVATE' AND expected_disabled=1 AND next_disabled=0))
);
CREATE TRIGGER user_account_event_guard BEFORE INSERT ON user_account_events
WHEN EXISTS(SELECT 1 FROM user_account_events WHERE event_id=NEW.event_id)
 OR NOT EXISTS(SELECT 1 FROM users u JOIN user_identity_mappings tim ON tim.user_id=u.id AND tim.provider_id='firebase'
    JOIN g01_environment_identity e ON e.singleton=1 AND tim.firebase_project_id=e.firebase_project_id
    WHERE u.id=NEW.user_id AND u.disabled=NEW.expected_disabled)
 OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins p WHERE p.user_id=NEW.user_id)
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
    JOIN user_identity_mappings aim ON aim.user_id=actor.id AND aim.provider_id='firebase'
      AND aim.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
    JOIN privileged_identity_approvals a ON a.user_id=actor.id AND a.workspace_id=wm.workspace_id
      AND a.role='super_admin' AND a.provider_id=aim.provider_id AND a.provider_subject_id=aim.provider_subject_id AND a.revoked_at IS NULL
    JOIN g01_protected_firebase_admins p ON p.user_id=actor.id AND p.provider_id=aim.provider_id
      AND p.provider_subject_id=aim.provider_subject_id AND p.firebase_project_id=aim.firebase_project_id
      AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
    WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.actor_user_id AND wm.role='super_admin' AND wm.membership_status='ACTIVE')
BEGIN SELECT RAISE(ABORT,'USER_ACCOUNT_CHANGE_NOT_AUTHORIZED'); END;
CREATE TRIGGER user_account_event_apply AFTER INSERT ON user_account_events
BEGIN
  UPDATE users SET disabled=NEW.next_disabled,status_updated_at=NEW.occurred_at
    WHERE id=NEW.user_id AND disabled=NEW.expected_disabled;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'USER_ACCOUNT_CHANGE_CONFLICT') END;
  INSERT INTO user_management_audit_events(event_id,request_id,event_type,actor_user_id,actor_provider_id,actor_provider_subject_id,
    target_user_id,target_firebase_project_id,target_provider_subject_id,target_email,workspace_id,old_status,new_status,occurred_at)
  SELECT 'audit_account_'||NEW.event_id,NEW.event_id,
    CASE NEW.next_disabled WHEN 1 THEN 'ACCOUNT_SUSPENDED' ELSE 'ACCOUNT_REACTIVATED' END,
    NEW.actor_user_id,aim.provider_id,aim.provider_subject_id,NEW.user_id,e.firebase_project_id,tim.provider_subject_id,target.email,
    NEW.workspace_id,CASE NEW.expected_disabled WHEN 1 THEN 'SUSPENDED' ELSE 'ACTIVE' END,
    CASE NEW.next_disabled WHEN 1 THEN 'SUSPENDED' ELSE 'ACTIVE' END,NEW.occurred_at
  FROM g01_environment_identity e
    JOIN user_identity_mappings aim ON aim.user_id=NEW.actor_user_id AND aim.provider_id='firebase' AND aim.firebase_project_id=e.firebase_project_id
    JOIN user_identity_mappings tim ON tim.user_id=NEW.user_id AND tim.provider_id='firebase' AND tim.firebase_project_id=e.firebase_project_id
    JOIN users target ON target.id=NEW.user_id
  WHERE e.singleton=1;
END;
CREATE TRIGGER user_account_event_no_update BEFORE UPDATE ON user_account_events
BEGIN SELECT RAISE(ABORT,'USER_ACCOUNT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER user_account_event_no_delete BEFORE DELETE ON user_account_events
BEGIN SELECT RAISE(ABORT,'USER_ACCOUNT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER user_account_event_no_replace BEFORE INSERT ON user_account_events
WHEN EXISTS(SELECT 1 FROM user_account_events WHERE event_id=NEW.event_id)
BEGIN SELECT RAISE(ABORT,'USER_ACCOUNT_EVENT_REPLAY'); END;
CREATE TRIGGER user_disabled_update_audit_guard BEFORE UPDATE OF disabled ON users
WHEN NEW.disabled IS NOT OLD.disabled AND NOT EXISTS(SELECT 1 FROM user_account_events e
  WHERE e.user_id=OLD.id AND e.expected_disabled=OLD.disabled AND e.next_disabled=NEW.disabled)
BEGIN SELECT RAISE(ABORT,'USER_ACCOUNT_CHANGE_REQUIRES_AUDIT_EVENT'); END;

CREATE TRIGGER compliance_staff_role_user_management_audit AFTER INSERT ON compliance_staff_role_changes
BEGIN
  INSERT INTO user_management_audit_events(event_id,request_id,event_type,actor_user_id,actor_provider_id,actor_provider_subject_id,
    target_user_id,target_firebase_project_id,target_provider_subject_id,workspace_id,old_role,new_role,old_status,new_status,occurred_at)
   SELECT 'audit_staff_'||NEW.id,NEW.id,'ROLE_CHANGED',NEW.actor_id,actor_im.provider_id,actor_im.provider_subject_id,
     NEW.user_id,e.firebase_project_id,target_im.provider_subject_id,NEW.workspace_id,NEW.previous_role,NEW.next_role,
     wm.membership_status,wm.membership_status,NEW.occurred_at
   FROM user_identity_mappings actor_im JOIN user_identity_mappings target_im ON target_im.user_id=NEW.user_id AND target_im.provider_id='firebase'
   JOIN workspace_memberships wm ON wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.user_id
   LEFT JOIN g01_environment_identity e ON e.singleton=1
   WHERE actor_im.user_id=NEW.actor_id AND actor_im.provider_id='firebase';
END;
CREATE TRIGGER workspace_membership_user_admin_update_guard BEFORE UPDATE OF role,membership_status ON workspace_memberships
WHEN (NEW.role IS NOT OLD.role OR NEW.membership_status IS NOT OLD.membership_status)
 AND NOT EXISTS(SELECT 1 FROM compliance_staff_role_changes c WHERE c.workspace_id=OLD.workspace_id AND c.user_id=OLD.user_id
   AND c.previous_role=OLD.role AND c.next_role=NEW.role)
 AND NOT EXISTS(SELECT 1 FROM user_admin_membership_events e WHERE e.workspace_id=OLD.workspace_id AND e.user_id=OLD.user_id
   AND e.expected_role=OLD.role AND e.next_role=NEW.role AND e.expected_status=OLD.membership_status AND e.next_status=NEW.membership_status)
 AND NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o
   WHERE o.generation=COALESCE((SELECT max(generation)+1 FROM g01_protected_admin_pair_completions),1)
     AND o.operation_kind='BOOTSTRAP' AND NEW.role='super_admin'
     AND ((o.slot_1_user_id=NEW.user_id) OR (o.slot_2_user_id=NEW.user_id))
     AND EXISTS(SELECT 1 FROM json_each(o.workspace_scope_json) s WHERE s.value=NEW.workspace_id))
 AND NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r
   JOIN g01_protected_admin_pair_change_approvals a ON a.request_id=r.request_id
   WHERE r.status='APPROVED' AND r.prior_user_id=OLD.user_id AND r.generation=(SELECT max(generation)+1 FROM g01_protected_admin_pair_completions)
     AND OLD.role='super_admin' AND NEW.membership_status='REVOKED'
     AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals x
       JOIN g01_protected_firebase_admins p ON p.user_id=x.approver_user_id AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
       WHERE x.request_id=r.request_id)=2)
BEGIN SELECT RAISE(ABORT,'WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT'); END;
CREATE TRIGGER workspace_membership_user_admin_delete_guard BEFORE DELETE ON workspace_memberships
BEGIN SELECT RAISE(ABORT,'WORKSPACE_MEMBERSHIP_MUST_BE_REVOKED_WITH_AUDIT'); END;

CREATE TRIGGER user_enrollment_request_insert_guard BEFORE INSERT ON user_enrollment_requests
WHEN NOT EXISTS(SELECT 1 FROM g01_environment_identity e WHERE e.singleton=1 AND e.firebase_project_id=NEW.firebase_project_id)
 OR EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.provider_id='firebase' AND im.provider_subject_id=NEW.provider_subject_id)
 OR (NEW.workspace_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id))
 OR EXISTS(SELECT 1 FROM user_enrollment_requests r WHERE r.firebase_project_id=NEW.firebase_project_id
   AND r.provider_subject_id=NEW.provider_subject_id)
BEGIN SELECT RAISE(ABORT,'USER_ENROLLMENT_REQUEST_INVALID_OR_DUPLICATE'); END;
CREATE TRIGGER user_enrollment_request_audit_insert AFTER INSERT ON user_enrollment_requests
BEGIN INSERT INTO user_management_audit_events(event_id,request_id,event_type,actor_provider_id,actor_provider_subject_id,
  target_firebase_project_id,target_provider_subject_id,target_email,workspace_id,new_role,new_status,occurred_at)
  VALUES('audit_request_'||NEW.request_id,NEW.request_id,'ACCESS_REQUESTED','firebase',NEW.provider_subject_id,
  NEW.firebase_project_id,NEW.provider_subject_id,NEW.email,NEW.workspace_id,NEW.requested_role,'PENDING',NEW.created_at);
END;
CREATE TRIGGER user_enrollment_request_transition BEFORE UPDATE ON user_enrollment_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.firebase_project_id IS NOT OLD.firebase_project_id
 OR NEW.provider_id IS NOT OLD.provider_id OR NEW.provider_subject_id IS NOT OLD.provider_subject_id
 OR NEW.email IS NOT OLD.email OR NEW.display_name IS NOT OLD.display_name OR NEW.workspace_id IS NOT OLD.workspace_id
 OR NEW.requested_role IS NOT OLD.requested_role OR NEW.created_at IS NOT OLD.created_at OR OLD.status<>'PENDING'
 OR NEW.status NOT IN ('APPROVED','REJECTED') OR NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
   JOIN user_identity_mappings im ON im.user_id=actor.id AND im.provider_id='firebase'
     AND im.firebase_project_id=NEW.firebase_project_id
   JOIN privileged_identity_approvals a ON a.user_id=actor.id AND a.workspace_id=wm.workspace_id
     AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
   WHERE wm.workspace_id=NEW.approved_workspace_id AND wm.user_id=NEW.reviewed_by
     AND wm.membership_status='ACTIVE' AND wm.role IN ('owner_admin','super_admin'))
 OR EXISTS(SELECT 1 FROM user_identity_mappings WHERE user_id=NEW.reviewed_by AND provider_id='firebase' AND provider_subject_id=OLD.provider_subject_id)
 OR (NEW.status='APPROVED' AND (NEW.target_user_id IS NULL
   OR NOT EXISTS(SELECT 1 FROM users u WHERE u.id=NEW.target_user_id AND u.disabled=0 AND lower(u.email)=lower(NEW.email))
   OR EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.provider_id='firebase'
      AND im.provider_subject_id=NEW.provider_subject_id AND im.user_id<>NEW.target_user_id)
   OR EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.provider_id='firebase'
      AND im.user_id=NEW.target_user_id AND im.provider_subject_id<>NEW.provider_subject_id)
   OR EXISTS(SELECT 1 FROM workspace_memberships privileged WHERE privileged.user_id=NEW.target_user_id
      AND privileged.role='super_admin')
 OR NOT EXISTS(SELECT 1 FROM user_identity_mappings im WHERE im.user_id=NEW.target_user_id
      AND im.provider_id='firebase' AND im.provider_subject_id=NEW.provider_subject_id
      AND im.firebase_project_id=NEW.firebase_project_id)
   OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm WHERE wm.user_id=NEW.target_user_id AND wm.workspace_id=NEW.approved_workspace_id
      AND wm.role=NEW.approved_role AND wm.membership_status='ACTIVE')
   OR (NEW.approved_role='owner_admin' AND NOT EXISTS(SELECT 1 FROM privileged_identity_approvals a
      JOIN user_identity_mappings im ON im.user_id=a.user_id AND im.provider_id=a.provider_id AND im.provider_subject_id=a.provider_subject_id
      WHERE a.user_id=NEW.target_user_id AND a.workspace_id=NEW.approved_workspace_id AND a.role='owner_admin' AND a.revoked_at IS NULL))
   OR NEW.approved_role NOT IN ('office_staff','technician','owner_admin')))
BEGIN SELECT RAISE(ABORT,'USER_ENROLLMENT_REVIEW_INVALID'); END;
CREATE TRIGGER user_enrollment_request_audit_update AFTER UPDATE ON user_enrollment_requests
BEGIN INSERT INTO user_management_audit_events(event_id,request_id,event_type,actor_user_id,target_user_id,
  target_firebase_project_id,target_provider_subject_id,target_email,workspace_id,new_role,new_status,occurred_at)
  VALUES('audit_review_'||NEW.request_id,NEW.request_id,CASE NEW.status WHEN 'APPROVED' THEN 'ACCESS_APPROVED' ELSE 'ACCESS_REJECTED' END,
    NEW.reviewed_by,NEW.target_user_id,NEW.firebase_project_id,NEW.provider_subject_id,NEW.email,NEW.approved_workspace_id,
    COALESCE(NEW.approved_role,NEW.requested_role),NEW.status,NEW.reviewed_at);
END;
CREATE TRIGGER user_enrollment_request_no_delete BEFORE DELETE ON user_enrollment_requests
BEGIN SELECT RAISE(ABORT,'USER_ENROLLMENT_AUDIT_IMMUTABLE'); END;
