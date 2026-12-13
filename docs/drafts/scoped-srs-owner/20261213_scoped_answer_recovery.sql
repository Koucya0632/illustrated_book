-- Candidate only; do not apply until the full scoped authorization contract is reviewed.
CREATE TABLE atlas_scoped_answer_recoveries (
  subject_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  answer_id uuid NOT NULL,
  original_grant_sha256 text NOT NULL,
  original_request_sha256 text NOT NULL,
  rating text NOT NULL,
  activity text NOT NULL,
  active_session_id uuid NOT NULL,
  active_grant text NOT NULL,
  PRIMARY KEY(subject_id,grant_id),
  UNIQUE(subject_id,answer_id),
  CHECK(original_grant_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK(original_request_sha256 ~ '^[0-9a-f]{64}$')
);
DROP TRIGGER IF EXISTS atlas_scoped_recovery_delete_guard ON atlas_scoped_answer_recoveries;
CREATE TRIGGER atlas_scoped_recovery_delete_guard BEFORE DELETE ON atlas_scoped_answer_recoveries
FOR EACH ROW EXECUTE FUNCTION atlas_scoped_receipt_immutable();
ALTER TABLE atlas_scoped_answer_recoveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_scoped_answer_recoveries FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON atlas_scoped_answer_recoveries FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON atlas_scoped_answer_recoveries FROM authenticated; END IF;
END $$;
