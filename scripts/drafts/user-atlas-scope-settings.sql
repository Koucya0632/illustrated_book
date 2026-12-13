-- Draft only. Do not execute without separate authorization and migration review.
-- Independent storage means legacy user_settings writes cannot overwrite scope.
CREATE TABLE IF NOT EXISTS user_atlas_scope_settings (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  destination text NOT NULL CHECK (destination IN ('japan', 'australia')),
  learning_direction text NOT NULL CHECK (learning_direction IN ('zh-en', 'zh-ja')),
  revision uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Explicitly deny direct client access; the server's database role must be
-- reviewed for BYPASSRLS before any deployment. No client policy is granted.
ALTER TABLE user_atlas_scope_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON user_atlas_scope_settings FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON user_atlas_scope_settings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON user_atlas_scope_settings FROM authenticated;
  END IF;
END $$;
