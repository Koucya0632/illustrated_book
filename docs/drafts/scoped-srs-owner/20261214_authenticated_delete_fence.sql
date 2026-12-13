-- Experimental compatibility fence. Not a deployment migration.
-- Current coverage is limited to requests executing as authenticated.
-- Existing privileged writers, trigger integrity and rollout remain open.
CREATE FUNCTION atlas_srs_fence_authenticated_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  subject uuid;
  owner uuid;
BEGIN
  -- The request role determines which protocol applies. A nested statement
  -- in an authenticated request also has to invalidate the old generation.
  -- Privileged server and account deletion workflows have their own protocol.
  IF current_setting('role', true) IS DISTINCT FROM 'authenticated' THEN
    RETURN NULL;
  END IF;
  subject := auth.uid();
  IF subject IS NULL THEN
    RAISE EXCEPTION 'authenticated subject unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM auth.users WHERE id = subject FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account unavailable' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended(subject::text, 642128)) THEN
    RAISE EXCEPTION 'subject busy' USING ERRCODE = '55P03';
  END IF;
  EXECUTE format('SELECT owner_id FROM %I.atlas_srs_owners WHERE user_id = $1', TG_TABLE_SCHEMA)
    INTO owner USING subject;
  IF owner IS NOT NULL THEN
    EXECUTE format('INSERT INTO %I.atlas_srs_reset_events(owner_id) VALUES ($1)', TG_TABLE_SCHEMA) USING owner;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER atlas_srs_authenticated_delete_fence BEFORE DELETE ON user_cards
FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_fence_authenticated_delete();
CREATE TRIGGER atlas_srs_authenticated_delete_fence BEFORE DELETE ON user_words
FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_fence_authenticated_delete();
