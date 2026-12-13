-- Apply separately after review. This table is server-owned; no client role is
-- granted access. A digest binds a review to exact input, it is not approval.
CREATE TABLE IF NOT EXISTS atlas_reviewed_practice_cues (
  revision uuid PRIMARY KEY,
  word_id text NOT NULL REFERENCES words(id),
  destination text NOT NULL CHECK (destination IN ('japan', 'australia')),
  learning_direction text NOT NULL CHECK (learning_direction IN ('zh-en', 'zh-ja')),
  ui_language text NOT NULL CHECK (ui_language IN ('zh-Hant', 'zh-Hans', 'en', 'ja')),
  cue text NOT NULL CHECK (length(btrim(cue)) BETWEEN 1 AND 1000),
  candidate_sha256 text NOT NULL CHECK (candidate_sha256 ~ '^[0-9a-f]{64}$'),
  answer_set_sha256 text NOT NULL CHECK (answer_set_sha256 ~ '^[0-9a-f]{64}$'),
  choice_pool_sha256 text NOT NULL CHECK (choice_pool_sha256 ~ '^[0-9a-f]{64}$'),
  review_artifact_sha256 text NOT NULL CHECK (review_artifact_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_by text NOT NULL CHECK (length(btrim(reviewed_by)) BETWEEN 1 AND 200),
  reviewed_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (revoked_at IS NULL OR revoked_at >= reviewed_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_reviewed_practice_cues_active
  ON atlas_reviewed_practice_cues (word_id, destination, learning_direction, ui_language,
    candidate_sha256, answer_set_sha256, choice_pool_sha256)
  WHERE revoked_at IS NULL;

-- Versions cannot be edited or un-revoked. Only an irreversible revocation is
-- allowed; a new review is recorded as a new row and revision.
CREATE OR REPLACE FUNCTION atlas_reviewed_practice_cue_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(OLD) - 'revoked_at') IS DISTINCT FROM (to_jsonb(NEW) - 'revoked_at') THEN
    RAISE EXCEPTION 'reviewed cue versions are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS atlas_reviewed_practice_cue_immutable_trigger ON atlas_reviewed_practice_cues;
CREATE TRIGGER atlas_reviewed_practice_cue_immutable_trigger
  BEFORE UPDATE OR DELETE ON atlas_reviewed_practice_cues
  FOR EACH ROW EXECUTE FUNCTION atlas_reviewed_practice_cue_immutable();

ALTER TABLE atlas_reviewed_practice_cues ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_reviewed_practice_cues FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON atlas_reviewed_practice_cues FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON atlas_reviewed_practice_cues FROM authenticated;
  END IF;
END $$;
