-- Server-owned published release; this migration does not publish content.
-- Manifest digest is over the serialized JSON returned by PostgreSQL, and
-- must be established by the reviewed publishing process, not by a client.
CREATE TABLE IF NOT EXISTS atlas_scoped_queue_releases (
  revision uuid PRIMARY KEY,
  destination text NOT NULL CHECK (destination IN ('japan','australia')),
  learning_direction text NOT NULL CHECK (learning_direction IN ('zh-en','zh-ja')),
  ui_language text NOT NULL CHECK (ui_language IN ('zh-Hant','zh-Hans','en','ja')),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest)='object'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  review_artifact_sha256 text NOT NULL CHECK (review_artifact_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_by text NOT NULL CHECK (length(btrim(reviewed_by)) BETWEEN 1 AND 200),
  reviewed_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (revoked_at IS NULL OR revoked_at >= reviewed_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_scoped_queue_release_active
  ON atlas_scoped_queue_releases(destination,learning_direction,ui_language) WHERE revoked_at IS NULL;
CREATE OR REPLACE FUNCTION atlas_scoped_queue_release_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(OLD) - 'revoked_at') IS DISTINCT FROM (to_jsonb(NEW) - 'revoked_at') THEN
    RAISE EXCEPTION 'scoped queue releases are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS atlas_scoped_queue_release_immutable_trigger ON atlas_scoped_queue_releases;
CREATE TRIGGER atlas_scoped_queue_release_immutable_trigger BEFORE UPDATE OR DELETE ON atlas_scoped_queue_releases
  FOR EACH ROW EXECUTE FUNCTION atlas_scoped_queue_release_immutable();
ALTER TABLE atlas_scoped_queue_releases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_scoped_queue_releases FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON atlas_scoped_queue_releases FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON atlas_scoped_queue_releases FROM authenticated; END IF;
END $$;
