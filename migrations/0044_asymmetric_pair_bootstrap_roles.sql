-- P02-A: Additive migration for asymmetric protected-pair bootstrap roles (super_admin + owner_admin).
-- Preserves 0001..0043 bytes and backward compatibility with existing symmetric super_admin/super_admin pairs.

ALTER TABLE g01_protected_admin_pair_operations
  ADD COLUMN slot_1_role TEXT NOT NULL DEFAULT 'super_admin' CHECK(slot_1_role IN ('super_admin','owner_admin'));

ALTER TABLE g01_protected_admin_pair_operations
  ADD COLUMN slot_2_role TEXT NOT NULL DEFAULT 'super_admin' CHECK(slot_2_role IN ('super_admin','owner_admin'));

-- Restrict role combinations to super_admin/super_admin and super_admin/owner_admin only.
CREATE TRIGGER g01_protected_admin_pair_operations_require_super_admin
BEFORE INSERT ON g01_protected_admin_pair_operations
WHEN NEW.slot_1_role <> 'super_admin' OR NEW.slot_2_role NOT IN ('super_admin', 'owner_admin')
BEGIN
  SELECT RAISE(ABORT, 'PAIR_OPERATION_REQUIRES_SLOT1_SUPER_ADMIN');
END;

-- Missing legacy keys authorize super_admin. Explicit null, invalid types and
-- duplicate keys must never be interpreted as implicit authorization.
CREATE TRIGGER g01_protected_admin_pair_operation_manifest_roles
BEFORE INSERT ON g01_protected_admin_pair_operations
WHEN CASE
  WHEN NOT json_valid(NEW.canonical_manifest_json) THEN 1
  WHEN json_type(NEW.canonical_manifest_json) <> 'object' THEN 1
  ELSE EXISTS (
    SELECT 1
    FROM (
      SELECT 'slot_1_role' AS role_key, NEW.slot_1_role AS stored_role
      UNION ALL SELECT 'slot_2_role', NEW.slot_2_role
    ) slots
    LEFT JOIN json_each(NEW.canonical_manifest_json) field ON field.key = slots.role_key
    GROUP BY slots.role_key, slots.stored_role
    HAVING count(field.key) > 1
      OR (count(field.key) = 0 AND slots.stored_role IS NOT 'super_admin')
      OR (count(field.key) = 1 AND (max(field.type) IS NOT 'text' OR max(field.value) IS NOT slots.stored_role))
  )
END
BEGIN
  SELECT RAISE(ABORT, 'PROTECTED_ADMIN_PAIR_MANIFEST_ROLE_INVALID');
END;

-- Restore ALL original 0037 completion guard safeguards with role-aware predicates.
DROP TRIGGER IF EXISTS g01_protected_admin_pair_completion_guard;
DROP TRIGGER IF EXISTS g01_protected_admin_pair_completion_insert_guard;
CREATE TRIGGER g01_protected_admin_pair_completion_guard
BEFORE INSERT ON g01_protected_admin_pair_completions
WHEN NEW.generation <> COALESCE((SELECT max(generation) FROM g01_protected_admin_pair_completions), 0) + 1
  OR NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o WHERE o.operation_id = NEW.operation_id
    AND o.generation = NEW.generation AND o.target_database_id = NEW.target_database_id
    AND o.firebase_project_id = NEW.firebase_project_id AND o.workspace_scope_json = NEW.workspace_scope_json
    AND o.authorized_by IS NEW.completed_by
    AND o.owner_authorization_reference = NEW.owner_authorization_reference
    AND o.slot_1_role = 'super_admin' AND o.slot_2_role IN ('super_admin', 'owner_admin'))
  OR (NEW.completed_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM users cu WHERE cu.id = NEW.completed_by AND cu.disabled = 0))
  OR (SELECT count(*) FROM g01_protected_firebase_admins p
    JOIN users u ON u.id = p.user_id AND u.disabled = 0
    WHERE p.generation = NEW.generation AND p.operation_id = NEW.operation_id AND p.firebase_project_id = NEW.firebase_project_id) <> 2
  OR EXISTS(SELECT 1 FROM g01_protected_firebase_admins p
    JOIN g01_protected_admin_pair_operations o ON o.operation_id = p.operation_id AND o.generation = p.generation
    WHERE p.generation = NEW.generation
    AND ((SELECT count(*) FROM workspace_memberships wm WHERE wm.user_id = p.user_id) <> json_array_length(NEW.workspace_scope_json)
      OR (SELECT count(*) FROM workspace_memberships wm JOIN json_each(NEW.workspace_scope_json) s ON s.value = wm.workspace_id
        WHERE wm.user_id = p.user_id
          AND wm.role = CASE WHEN p.slot = 1 THEN o.slot_1_role ELSE o.slot_2_role END
          AND wm.membership_status = 'ACTIVE') <> json_array_length(NEW.workspace_scope_json)
      OR (SELECT count(*) FROM privileged_identity_approvals a JOIN json_each(NEW.workspace_scope_json) s ON s.value = a.workspace_id
        WHERE a.user_id = p.user_id AND a.provider_id = 'firebase' AND a.provider_subject_id = p.provider_subject_id
          AND a.role = CASE WHEN p.slot = 1 THEN o.slot_1_role ELSE o.slot_2_role END
          AND a.revoked_at IS NULL) <> json_array_length(NEW.workspace_scope_json)
      OR (SELECT count(*) FROM privileged_identity_approvals a WHERE a.user_id = p.user_id
        AND a.role IN ('super_admin','owner_admin') AND a.revoked_at IS NULL) <> json_array_length(NEW.workspace_scope_json)))
BEGIN
  SELECT RAISE(ABORT, 'PROTECTED_ADMIN_PAIR_COMPLETION_INVALID');
END;

-- Require that any super_admin approval belongs to a slot explicitly designated super_admin.
DROP TRIGGER IF EXISTS g01_super_admin_approval_requires_protected_identity;
CREATE TRIGGER g01_super_admin_approval_requires_protected_identity
BEFORE INSERT ON privileged_identity_approvals
WHEN NEW.role = 'super_admin' AND NOT EXISTS(
  SELECT 1 FROM g01_protected_firebase_admins p
  JOIN g01_protected_admin_pair_operations o ON o.operation_id = p.operation_id AND o.generation = p.generation
  WHERE p.user_id = NEW.user_id AND p.provider_id = NEW.provider_id
    AND p.provider_subject_id = NEW.provider_subject_id AND p.firebase_project_id = o.firebase_project_id
    AND (CASE WHEN p.slot = 1 THEN o.slot_1_role ELSE o.slot_2_role END) = 'super_admin'
    AND p.generation = COALESCE((SELECT max(generation) FROM g01_protected_admin_pair_completions) + 1, 1))
BEGIN
  SELECT RAISE(ABORT, 'SUPER_ADMIN_MUST_MATCH_VERIFIED_PAIR');
END;

-- Fail-closed asymmetric pair replacement/recovery (P02-B deferred); symmetric recovery preserved.
CREATE TRIGGER g01_asymmetric_pair_recovery_fail_closed
BEFORE INSERT ON g01_protected_admin_pair_change_requests
WHEN EXISTS(
  SELECT 1 FROM g01_protected_admin_pair_completions c
  JOIN g01_protected_admin_pair_operations o ON o.operation_id = c.operation_id AND o.generation = c.generation
  WHERE c.generation = (SELECT max(generation) FROM g01_protected_admin_pair_completions)
    AND o.slot_2_role <> 'super_admin')
BEGIN
  SELECT RAISE(ABORT, 'PAIR_CHANGE_ASYMMETRIC_RECOVERY_DISABLED');
END;

-- Mirror the runtime authorization requirements for an effective Super Admin.
CREATE VIEW g01_effective_super_admin_memberships AS
SELECT wm.workspace_id, wm.user_id, a.id AS approval_id
FROM workspace_memberships wm
JOIN users u ON u.id = wm.user_id AND u.disabled = 0
JOIN g01_environment_identity e ON e.singleton = 1
JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
  AND im.firebase_project_id = e.firebase_project_id
JOIN privileged_identity_approvals a ON a.user_id = u.id AND a.workspace_id = wm.workspace_id
  AND a.provider_id = im.provider_id AND a.provider_subject_id = im.provider_subject_id
  AND a.role = 'super_admin' AND a.revoked_at IS NULL
JOIN g01_protected_firebase_admins p ON p.user_id = u.id AND p.provider_id = im.provider_id
  AND p.provider_subject_id = im.provider_subject_id
JOIN g01_protected_admin_pair_completions c ON c.generation = p.generation
  AND c.operation_id = p.operation_id AND c.firebase_project_id = p.firebase_project_id
WHERE wm.role = 'super_admin' AND wm.membership_status = 'ACTIVE'
  AND p.generation = (SELECT max(generation) FROM g01_protected_admin_pair_completions);

CREATE TRIGGER g01_sole_super_admin_disable_guard
BEFORE UPDATE OF disabled ON users
WHEN NEW.disabled <> 0 AND OLD.disabled = 0
  AND EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships current
    WHERE current.user_id = OLD.id
      AND NOT EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships peer
        WHERE peer.workspace_id = current.workspace_id AND peer.user_id <> OLD.id))
BEGIN
  SELECT RAISE(ABORT, 'SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED');
END;

CREATE TRIGGER g01_sole_super_admin_approval_revocation_guard
BEFORE UPDATE OF revoked_at ON privileged_identity_approvals
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  AND EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships current
    WHERE current.approval_id = OLD.id
      AND NOT EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships peer
        WHERE peer.workspace_id = current.workspace_id AND peer.approval_id <> OLD.id))
BEGIN
  SELECT RAISE(ABORT, 'SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED');
END;

-- Explicit slot/user matching for BOOTSTRAP and sole Super Admin lockout prevention on memberships.
DROP TRIGGER IF EXISTS workspace_membership_user_admin_update_guard;
CREATE TRIGGER workspace_membership_user_admin_update_guard
BEFORE UPDATE ON workspace_memberships
WHEN (NEW.role IS NOT OLD.role OR NEW.membership_status IS NOT OLD.membership_status)
 AND (
   (OLD.role = 'super_admin' AND OLD.membership_status = 'ACTIVE'
    AND (NEW.role <> 'super_admin' OR NEW.membership_status <> 'ACTIVE')
    AND EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships current
         WHERE current.workspace_id = OLD.workspace_id AND current.user_id = OLD.user_id)
    AND NOT EXISTS(SELECT 1 FROM g01_effective_super_admin_memberships peer
         WHERE peer.workspace_id = OLD.workspace_id AND peer.user_id <> OLD.user_id)
    AND NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r
      JOIN g01_protected_admin_pair_change_approvals a ON a.request_id = r.request_id
      WHERE r.status = 'APPROVED' AND r.prior_user_id = OLD.user_id
        AND r.generation = (SELECT max(generation) + 1 FROM g01_protected_admin_pair_completions)
        AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals x
          JOIN g01_protected_firebase_admins p ON p.user_id = x.approver_user_id
            AND p.generation = (SELECT max(generation) FROM g01_protected_admin_pair_completions)
          WHERE x.request_id = r.request_id) = 2))
   OR (
     NOT EXISTS(SELECT 1 FROM compliance_staff_role_changes c WHERE c.workspace_id = OLD.workspace_id AND c.user_id = OLD.user_id
       AND c.previous_role = OLD.role AND c.next_role = NEW.role)
     AND NOT EXISTS(SELECT 1 FROM user_admin_membership_events e WHERE e.workspace_id = OLD.workspace_id AND e.user_id = OLD.user_id
       AND e.expected_role = OLD.role AND e.next_role = NEW.role AND e.expected_status = OLD.membership_status AND e.next_status = NEW.membership_status)
     AND NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_operations o
       WHERE o.generation = COALESCE((SELECT max(generation) + 1 FROM g01_protected_admin_pair_completions), 1)
         AND o.operation_kind = 'BOOTSTRAP'
         AND ((o.slot_1_user_id = NEW.user_id AND NEW.role = o.slot_1_role)
           OR (o.slot_2_user_id = NEW.user_id AND NEW.role = o.slot_2_role))
         AND EXISTS(SELECT 1 FROM json_each(o.workspace_scope_json) s WHERE s.value = NEW.workspace_id))
     AND NOT EXISTS(SELECT 1 FROM g01_protected_admin_pair_change_requests r
       JOIN g01_protected_admin_pair_change_approvals a ON a.request_id = r.request_id
       WHERE r.status = 'APPROVED' AND r.prior_user_id = OLD.user_id AND r.generation = (SELECT max(generation) + 1 FROM g01_protected_admin_pair_completions)
         AND OLD.role = 'super_admin' AND NEW.membership_status = 'REVOKED'
         AND (SELECT count(*) FROM g01_protected_admin_pair_change_approvals x
           JOIN g01_protected_firebase_admins p ON p.user_id = x.approver_user_id AND p.generation = (SELECT max(generation) FROM g01_protected_admin_pair_completions)
           WHERE x.request_id = r.request_id) = 2)
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT');
END;
