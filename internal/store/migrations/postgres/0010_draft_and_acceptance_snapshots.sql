-- BastionSQL Go v1.1 API drafts and immutable candidate acceptance cases (PostgreSQL)
--
-- A saved draft is authoring state: it must survive reopening API Studio even
-- before a release exists. Candidate acceptance cases are snapshotted at
-- proposal time so later draft edits cannot change what was reviewed.

ALTER TABLE apis ADD COLUMN IF NOT EXISTS draft_definition_json TEXT;
ALTER TABLE apis ADD COLUMN IF NOT EXISTS draft_updated_by TEXT NOT NULL DEFAULT '';
ALTER TABLE apis ADD COLUMN IF NOT EXISTS draft_updated_at TIMESTAMPTZ;

ALTER TABLE candidates ADD COLUMN IF NOT EXISTS acceptance_cases_json TEXT NOT NULL DEFAULT '[]';
