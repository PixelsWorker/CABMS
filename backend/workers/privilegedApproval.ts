/** SQL predicate for wm membership and its currently verified im Firebase mapping. */
export const approvedMembership = `wm.membership_status = 'ACTIVE' AND im.firebase_project_id = (
  SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1
) AND (wm.role NOT IN ('super_admin', 'owner_admin') OR EXISTS (
  SELECT 1 FROM privileged_identity_approvals a
  WHERE a.user_id = wm.user_id AND a.workspace_id = wm.workspace_id AND a.role = wm.role
    AND a.provider_id = im.provider_id AND a.provider_subject_id = im.provider_subject_id AND a.revoked_at IS NULL
    AND (wm.role <> 'super_admin' OR EXISTS (
      SELECT 1 FROM g01_protected_firebase_admins p
      JOIN g01_protected_admin_pair_completions c ON c.generation=p.generation
        AND c.operation_id=p.operation_id AND c.firebase_project_id=p.firebase_project_id
      WHERE p.user_id=wm.user_id AND p.provider_id=im.provider_id
        AND p.provider_subject_id=im.provider_subject_id
        AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)
    ))
))`;
