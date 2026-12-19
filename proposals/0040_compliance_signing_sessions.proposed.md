# Proposal 0040 — Job-scoped compliance signing sessions

**Status:** Design proposal only — not approved for implementation or database application.<br>
**Candidate:** `feat/full-uiux-completion` at `e389be4433ecc62e394fc0c8db0ac15b5523420a`.<br>
**Proposal SQL SHA-256:** `F4F8F45198F460DE7B5BA9F0F92178664AA58ECB414BC6B0183A5049D4C482E6`.<br>
**Exact unregistered migration candidate:** `proposals/0040_compliance_signing_sessions.migration-candidate.sql`.<br>
**Candidate migration SHA-256:** `0C6FDE43C775D5369AE67BD23D9112411C760B4A44292006324F5D055882291C`. If approved, these exact bytes are to be copied without edits to `migrations/0040_compliance_signing_sessions.sql`; the manifest must then register this exact checksum.
**Purpose:** Reduce repeated Google re-authentication during a multi-form job while retaining the existing Firebase verification, signer-grant checks, explicit confirmation for each signature, and immutable signature audit.

## Evidence and current behavior

`backend/workers/routes/signComplete.ts:118` rejects a signature when the verified Firebase `auth_time` is more than 300 seconds old. The beta report records two re-authentications during a five-form signing run. The supplied evidence does not include timestamps sufficient to show whether the run crossed that 300-second boundary, so this proposal treats the frequency as a usability issue to address, not a defect in the current security gate.

The signature handler also checks workspace membership, current job state, the active form occurrence, `compliance_signer_grants`, saved answer version, evidence, and blockers. It writes each completed signature to `compliance_signoffs` and the existing compliance operation/audit trail. These protections remain in force.

## Proposed behavior

After the user completes Firebase re-authentication, CABMS may open one signing session scoped to that authenticated actor, one workspace, and one open job. The session lasts at most **30 minutes**. It is not a general workspace, account, or application session.

Session creation is an explicit authenticated API action after the re-auth flow has completed. It requires:

- A valid Firebase ID token for the configured project, fully verified by the existing authentication service, including current account-status/revocation checks.
- `auth_time` no more than 300 seconds old at session creation. This keeps the existing strong re-authentication gate at session issuance.
- An active, non-disabled CABMS user with current membership in the requested workspace and permission to access the job.
- The job is open and belongs to that workspace.
- At least one current form requirement on the job for which this actor currently has a signer grant. This check is only an issuance precondition; the grant is checked again for each signature.
- A caller-generated random session secret and idempotency key. The raw session secret is returned once and retained only in page memory. D1 stores a SHA-256 digest, never the raw secret or Firebase token.

The UI starts the session only after an explicit user action following successful re-authentication. Popup cancellation or blocking creates no server-side session. The UI explains expiry and offers a fresh re-authentication path. Navigation, page reload, account switch, workspace switch, or job switch discards the in-memory secret; a different job/workspace must acquire its own session.

For every `POST .../forms/:occurrence/sign`, the Worker must continue to:

1. Run the normal Firebase token verification and account revocation/status checks.
2. Resolve the current CABMS identity and workspace membership; reject disabled users and changed or missing membership.
3. Validate the session-secret digest and require exact actor, workspace, and job matches; reject expired or revoked sessions.
4. Re-check that the job is open, the occurrence is active, and the actor has an active signer grant for that occurrence's current form revision.
5. Validate the current saved answer version, completion blockers, required evidence, and fixed signing intent exactly as today.
6. Require the UI to obtain a fresh explicit confirmation for that individual form signature. The session never represents consent to sign multiple forms.
7. Write one immutable `compliance_signoffs` record and existing `SIGN` operation/audit receipt per successful signature. Record which session authorized it in a separate immutable session-use row.

No session may authorize job completion, another job, another workspace, another actor, or an occurrence lacking a current signer grant. No session bypasses Firebase verification, revocation, identity mapping, workspace membership, or the normal compliance checks.

## Proposed D1 schema and constraints

Add a new reviewed migration, provisionally `migrations/0040_compliance_signing_sessions.sql`. Assign/reconcile its number against the manifest before implementation; do not renumber or change historical migrations.

The executable draft is [0040_compliance_signing_sessions.proposed.sql](0040_compliance_signing_sessions.proposed.sql). It is not a registered migration and must not be applied. Its composite foreign keys target existing unique keys verified in the current schema:

- `(workspace_id, job_id)` → `compliance_jobs(workspace_id, id)`, backed by `UNIQUE(workspace_id,id)` in migration 0015.
- `(workspace_id, job_id, occurrence_key, answer_version)` → `compliance_signoffs`' matching primary key in migration 0015.
- `(session_id_hash, workspace_id, job_id, actor_id)` → the explicit matching unique key on the proposed session table.
- Session actors and operation actors → existing `users(id)` / `compliance_operations(id)` primary keys.

The draft contains insert guards for session eligibility and session-use scope, append-only event/use history, an immutable session identity with only a single reason-coded revocation transition, and automatically generated issue/revocation audit events. Session-use trigger joins enforce that the referenced operation is a `SIGN` for the same actor/job/workspace, the signoff matches the same operation and occurrence/version, and a current active signer grant still exists.

The DDL cannot by itself verify Firebase signature, project, account revocation, `auth_time` request provenance, or idempotency-key/secret equality. The application route must do those checks. In particular, when the unique `(scope,idempotency_key_hash)` conflicts, route code must compare the supplied credential digest with the existing session digest: return the same logical result only when they match, otherwise return conflict. This is an explicit implementation invariant and must have route-level concurrency/replay tests.

The current signoff table is not altered by the draft; the session-use relation records provenance without changing positional signoff inserts. The eventual signing handler must insert the session-use row in the same atomic D1 batch as the signoff and receipt, after the signoff exists for its foreign key. The row must pass the draft trigger before commit.

Idempotency is scoped to `(workspace_id, job_id, actor_id, idempotency_key_hash)`. Repeating the same request with the same session-secret digest returns the same session metadata; reusing the same idempotency key with a different session-secret digest returns a conflict. Concurrent issuance with the same key must not create duplicate sessions or audit events. Session credentials are never logged or stored in clear text.

The session-use table augments, but does not replace, the current immutable signoff and operation audit. It must be inserted in the same D1 batch/transaction as the signoff and signature receipt so no successful sign can be missing its session provenance.

## Proposed implementation file list

All paths below require review/approval before implementation. This proposal edits none of them.

- `proposals/0040_compliance_signing_sessions.proposed.sql` — executable design draft only; current SHA-256 is recorded above. It is not registered or applicable as a migration.
- `proposals/0040_compliance_signing_sessions.migration-candidate.sql` — exact unregistered migration bytes and SHA-256 recorded above; do not edit in place.
- `migrations/0040_compliance_signing_sessions.sql` — future registered migration only after approval; copy candidate bytes verbatim and verify the checksum before adding a manifest entry.
- `backend/db/migrate.ts` — append only the reviewed filename and checksum to the exact migration manifest.
- `backend/workers/routes/complianceSigningSessions.ts` — authenticated issue/revoke route.
- `backend/index.ts` — route registration for the session endpoints.
- `backend/workers/routes/signComplete.ts` — consume a job-scoped session for `SIGN` only; preserve all existing checks and signoff writes.
- `src/services/complianceJobsClient.ts` — session issue/revoke and header contract; no token persistence.
- `src/views/ComplianceWork.tsx` — session status/expiry and explicit per-form confirmation UX; no auto-signing.
- `tests/workerd/compliance_signing_sessions_workerd.test.ts` — real disposable Worker/D1 migration and route tests.
- `tests/compliance_signing_session_ui.test.ts` — cancellation, explicit per-form confirmation, expiry and workspace/job-switch tests.
- Applicable focused migration-manifest and signoff tests under `tests/`.

## Required tests before acceptance

Use only disposable D1 and synthetic Firebase identities. No real signature or external provider activity.

**Session issuance and isolation**

- Fresh verified token issues a 30-minute-or-shorter session for an active member, open job, and eligible signer.
- `auth_time` older than 300 seconds, disabled user, invalid project/signature, revoked token, unmapped identity, inactive membership, inaccessible workspace/job, closed job, missing grant, and malformed credentials are rejected.
- A session cannot be used by another user, workspace, job, or occurrence without a current grant.
- Expiry boundary, explicit revocation, replacement, and account/membership changes reject use immediately.
- Repeating the same idempotency request returns the same logical session; changed credential under the same key is rejected; concurrent requests cannot create duplicate event/session rows.
- Raw session secret and Firebase token never appear in D1, logs, errors, or audit JSON.

**Signature invariants**

- Each form signature still requires an explicit user confirmation and a current active signer grant.
- The server rejects missing/stale answer versions, failed evidence checks, open findings, duplicate signatures, and replayed operation keys as before.
- Every successful individual signature creates exactly one signoff, one existing `SIGN` audit/receipt, and one immutable session-use record in the same transaction.
- A session alone cannot sign, complete a job, or authorize a second form without that form's own user confirmation and current grant.
- A retry with the same operation key is idempotent; a different body under the same key is rejected.

**UI lifecycle**

- Re-authentication cancellation/blocking creates no session and preserves the selected job/form and drafts.
- Successful re-auth opens only the current job-scoped session; each signature requires its own confirmation.
- At expiry, the UI preserves drafts, disables signing, and asks for fresh re-authentication.
- Switching job/workspace/account clears the in-memory session and cannot resume it in another scope.

## Rollback and recovery

Before deployment, back up the target D1 and rehearse migration application and rollback behavior against isolated persistence. Do not apply remotely or to active development D1 under this proposal.

Application rollback is to disable session issuance/consumption and restore the existing five-minute `auth_time` check. Existing signoff rows and session audit/use records must remain immutable and retained; do not drop tables or delete session history during rollback. Revoke any still-active sessions as an audited operation before disabling the route. Since the migration creates durable audit data, the recommended rollback is code rollback with the additive schema retained, not a destructive down-migration.

## Approval boundary

The exact unregistered migration candidate above was applied only in a fresh disposable local SQLite-backed D1 after applying the 35 migrations currently in `G01_MIGRATION_MANIFEST` (001–0032 and 0037–0039). Validation receipts: SQL applied; `PRAGMA integrity_check` returned `ok`; `PRAGMA foreign_key_check` returned no rows; all 11 candidate triggers installed; a synthetic eligible session issued an audit event; a same-scope SIGN operation/signoff accepted one session-use record; duplicate use was rejected; a same-job/workspace SIGN operation by another actor was rejected by the session-use trigger; immutable identity/history and one-time revocation checks passed. This does not substitute for future Worker/D1 integration tests and is not evidence of any active database change.

This document and candidate SQL authorize no implementation, migration-ledger edit, runtime change, active database application, signing, deployment, or external action. A separate approval must name the candidate checksum, exact protected source files, isolated Worker/D1 test target, and acceptance window. After that approval, the candidate is intended to be copied byte-for-byte to `migrations/0040_compliance_signing_sessions.sql`; any content change requires a new review and checksum.
