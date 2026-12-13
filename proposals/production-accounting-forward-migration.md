# Draft: isolated production accounting migration proposal

Status: proposal only. This is not an applicable migration and has not been run.

## Preconditions

- Provision and verify the client production Cloudflare account, Worker, and D1 binding. The only D1 resources visible to the current authorized account are developer resources; `cabms-d1-local` remains a placeholder.
- Confirm this migration runs only against that isolated production D1. Local development and sandbox continue using their own D1 databases.
- Review exact-file approval for a new forward migration before adding it under `migrations/`.

## Shared company file and workspace separation

The approved topology is one MYOB company file shared by all three CABMS workspaces. Production configuration must explicitly allowlist exactly those three workspace IDs and pin one verified company GUID/name. Each workspace keeps its own authorization boundary, quote inputs, invoice policy/template, issuer/account/GST mapping review, and write grants. A grant for one workspace must not authorize another workspace, even though the provider company GUID is shared. Invoice references and durable idempotency remain scoped to each workspace/job; tests must prove cross-workspace grants and invoice policy cannot be reused.

## Schema change required

The current `accounting_invoices.provider_mode` CHECK permits only `synthetic` and `sandbox`. A production invoice requires an explicit `production` value even in a physically isolated D1. SQLite cannot alter a CHECK constraint in place, so a forward migration must rebuild `accounting_invoices`, preserve all columns, indexes, dependent FKs and triggers, and preserve every invoice, attempt, outcome, revision, and audit row. It must also add a durable, immutable, single-use production authorization ledger bound to workspace, company identity, job, invoice configuration version, operation, approver, expiry, and consumption time. Authorization consumption must be atomic with the invoice claim so concurrent requests cannot reuse a grant.

The executable draft is in [0036_production_accounting_isolated.forward.sql](0036_production_accounting_isolated.forward.sql), deliberately outside `migrations/` and unregistered. It is ordered after proposals 0033 Gmail, 0034 Calendar, and 0035 synthetic document preview. `npx tsx --test --test-concurrency=1 tests/production_accounting_migration.test.ts` applies verified repository migrations through 0032, then proposals 0033–0036 on fresh and seeded upgrade in-memory D1 fixtures; the upgrade case checks invoice, event, revision, attempt, and outcome preservation plus `foreign_key_check`. This is local SQLite adapter evidence, not Workerd or target D1 verification. The draft still requires review against the actual isolated production D1 schema and exact migration approval before it can be copied to `migrations/`.

## Runtime gates

- Production mode is configured independently from sandbox mode, pins one shared company identity, and explicitly authorizes exactly three workspaces. Each workspace keeps its own authorization, quote/invoice template, and issuer/account/GST policy.
- A read-only verification receipt must match all pinned identity and mapping fields before the workspace can be considered verified.
- Writes stay disabled in configuration. A durable owner authorization is exact to one job, operation, company, configuration version, and expiry; it is atomically consumed on claim.
- Existing provider identity checks, one-invoice-per-job idempotency, immutable attempt/outcome history, and lookup-only recovery after uncertain delivery remain mandatory.
