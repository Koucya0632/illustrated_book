-- Scoped writes only. A receipt and its schedule update commit atomically.
CREATE TABLE atlas_scoped_answer_receipts (
  subject_id uuid NOT NULL,
  answer_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_id, answer_id),
  UNIQUE (subject_id, grant_id)
);
CREATE OR REPLACE FUNCTION atlas_scoped_receipt_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id=OLD.subject_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'scoped answer receipts are immutable';
END $$;
DROP TRIGGER IF EXISTS atlas_scoped_receipt_immutable ON atlas_scoped_answer_receipts;
CREATE TRIGGER atlas_scoped_receipt_immutable BEFORE UPDATE OR DELETE ON atlas_scoped_answer_receipts
FOR EACH ROW EXECUTE FUNCTION atlas_scoped_receipt_immutable();
ALTER TABLE atlas_scoped_answer_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_scoped_answer_receipts FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON atlas_scoped_answer_receipts FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON atlas_scoped_answer_receipts FROM authenticated; END IF;
END $$;
