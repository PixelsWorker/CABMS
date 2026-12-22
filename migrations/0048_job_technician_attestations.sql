-- Job-scoped manual third-party declarations. Revisions are append-only and
-- do not create users, accounts, or signing grants.
CREATE TABLE compliance_job_manual_declarations (
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  third_party_name TEXT NOT NULL CHECK(length(trim(third_party_name)) BETWEEN 1 AND 200),
  organization TEXT CHECK(organization IS NULL OR length(trim(organization)) <= 200),
  declaration TEXT NOT NULL CHECK(length(trim(declaration)) BETWEEN 1 AND 4000),
  actor_id TEXT NOT NULL REFERENCES users(id),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,job_id,id,version),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id)
);
CREATE TRIGGER compliance_job_manual_declarations_no_update
BEFORE UPDATE ON compliance_job_manual_declarations
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_job_manual_declarations_no_delete
BEFORE DELETE ON compliance_job_manual_declarations
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_job_manual_declarations_no_replace
BEFORE INSERT ON compliance_job_manual_declarations
WHEN EXISTS (SELECT 1 FROM compliance_job_manual_declarations d
  WHERE d.workspace_id=NEW.workspace_id AND d.job_id=NEW.job_id AND d.id=NEW.id AND d.version=NEW.version)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
