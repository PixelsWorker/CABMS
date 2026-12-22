CREATE TABLE job_data_events (
  op_id TEXT PRIMARY KEY NOT NULL,
  primary_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  idem TEXT NOT NULL CHECK(length(idem) BETWEEN 1 AND 128),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  owner_version INTEGER NOT NULL CHECK(owner_version=0),
  kind TEXT NOT NULL CHECK(kind IN ('DETAIL','NOTE')),
  item_id TEXT NOT NULL CHECK(length(item_id) BETWEEN 1 AND 128),
  version INTEGER NOT NULL CHECK(version>=1),
  title TEXT,
  site_address TEXT,
  body TEXT,
  occurred_at TEXT NOT NULL,
  FOREIGN KEY(primary_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  UNIQUE(owner_id,actor_id,idem),
  UNIQUE(primary_id,job_id,owner_id,kind,item_id,version),
  CHECK(
    (kind='DETAIL' AND owner_id=primary_id AND item_id='detail' AND title IS NOT NULL
      AND length(trim(title)) BETWEEN 1 AND 500 AND site_address IS NOT NULL
      AND length(trim(site_address)) BETWEEN 1 AND 500 AND body IS NULL)
    OR
    (kind='NOTE' AND owner_id=primary_id AND version=1 AND body IS NOT NULL AND length(trim(body)) BETWEEN 1 AND 5000
      AND title IS NULL AND site_address IS NULL)
  )
);
CREATE INDEX job_data_history ON job_data_events(primary_id,job_id,owner_id,kind,item_id,version);

CREATE VIEW job_effective_detail AS
SELECT j.workspace_id AS primary_workspace_id,j.id AS job_id,
  coalesce(d.title,j.title) AS title,coalesce(d.site_address,j.site_address) AS site_address,
  coalesce(d.version,0) AS detail_version
FROM compliance_jobs j
LEFT JOIN job_data_events d ON d.primary_id=j.workspace_id AND d.job_id=j.id
  AND d.owner_id=j.workspace_id AND d.kind='DETAIL'
  AND NOT EXISTS(SELECT 1 FROM job_data_events n WHERE n.primary_id=d.primary_id AND n.job_id=d.job_id
    AND n.owner_id=d.owner_id AND n.kind='DETAIL' AND n.version>d.version);

CREATE TABLE job_archive_events (
  op_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  idem TEXT NOT NULL CHECK(length(idem) BETWEEN 1 AND 128),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  action TEXT NOT NULL CHECK(action IN ('ARCHIVE','RESTORE')),
  expected_version INTEGER NOT NULL CHECK(expected_version>=0),
  version INTEGER NOT NULL CHECK(version>=1),
  occurred_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  UNIQUE(workspace_id,actor_id,idem),
  UNIQUE(workspace_id,job_id,version)
);
CREATE INDEX job_archive_history ON job_archive_events(workspace_id,job_id,version DESC);

CREATE VIEW job_archive_state AS
SELECT j.workspace_id,j.id AS job_id,
  CASE WHEN e.action='ARCHIVE' THEN e.occurred_at ELSE NULL END AS archived_at,
  coalesce(e.version,0) AS archive_version
FROM compliance_jobs j
LEFT JOIN job_archive_events e ON e.workspace_id=j.workspace_id AND e.job_id=j.id
  AND NOT EXISTS(SELECT 1 FROM job_archive_events later
    WHERE later.workspace_id=e.workspace_id AND later.job_id=e.job_id AND later.version>e.version);

CREATE TRIGGER job_data_validate BEFORE INSERT ON job_data_events BEGIN
  SELECT CASE WHEN NEW.owner_id<>NEW.primary_id THEN RAISE(ABORT,'OWNER_MISMATCH') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM compliance_jobs j
    WHERE j.workspace_id=NEW.primary_id AND j.id=NEW.job_id AND j.status='OPEN'
  ) THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=NEW.owner_id AND m.user_id=NEW.actor_id
      AND m.membership_status='ACTIVE' AND u.disabled=0 AND m.role<>'technician'
  ) THEN RAISE(ABORT,'ACTION_DENIED') END;
  SELECT CASE WHEN NEW.kind='DETAIL' AND NEW.version<>1+coalesce((
    SELECT max(e.version) FROM job_data_events e
    WHERE e.primary_id=NEW.primary_id AND e.job_id=NEW.job_id
      AND e.owner_id=NEW.owner_id AND e.kind='DETAIL'
  ),0) THEN RAISE(ABORT,'VERSION_CONFLICT') END;
END;

CREATE TRIGGER job_data_no_update BEFORE UPDATE ON job_data_events
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OPERATION'); END;
CREATE TRIGGER job_data_no_delete BEFORE DELETE ON job_data_events
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OPERATION'); END;

CREATE TRIGGER job_archive_validate BEFORE INSERT ON job_archive_events BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM compliance_jobs j
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id
      AND j.status IN ('CANCELLED','COMPLETED')
  ) THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=NEW.workspace_id AND m.user_id=NEW.actor_id
      AND m.membership_status='ACTIVE' AND u.disabled=0 AND m.role<>'technician'
  ) THEN RAISE(ABORT,'ACTION_DENIED') END;
  SELECT CASE WHEN NEW.expected_version<>coalesce((
    SELECT max(e.version) FROM job_archive_events e
    WHERE e.workspace_id=NEW.workspace_id AND e.job_id=NEW.job_id
  ),0) OR NEW.version<>NEW.expected_version+1 THEN RAISE(ABORT,'VERSION_CONFLICT') END;
  SELECT CASE WHEN
    (NEW.action='ARCHIVE' AND EXISTS(
      SELECT 1 FROM job_archive_events e WHERE e.workspace_id=NEW.workspace_id
        AND e.job_id=NEW.job_id AND e.version=NEW.expected_version AND e.action='ARCHIVE'
    ))
    OR
    (NEW.action='RESTORE' AND NOT EXISTS(
      SELECT 1 FROM job_archive_events e WHERE e.workspace_id=NEW.workspace_id
        AND e.job_id=NEW.job_id AND e.version=NEW.expected_version AND e.action='ARCHIVE'
    ))
    THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
END;

CREATE TRIGGER job_archive_no_update BEFORE UPDATE ON job_archive_events
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OPERATION'); END;
CREATE TRIGGER job_archive_no_delete BEFORE DELETE ON job_archive_events
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OPERATION'); END;
