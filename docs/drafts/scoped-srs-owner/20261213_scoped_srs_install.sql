-- Candidate only: apply atomically after independent review.
BEGIN;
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

-- Candidate: public-owned cleanup; no trigger or function is created in auth.
CREATE TABLE atlas_srs_owners (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid()
);
CREATE TABLE atlas_srs_card_events (event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL,card_id bigint NOT NULL);
CREATE INDEX atlas_srs_card_events_lookup ON atlas_srs_card_events(owner_id,card_id);
CREATE TABLE atlas_srs_word_events (event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL,word_id text NOT NULL,target_language text NOT NULL);
CREATE INDEX atlas_srs_word_events_lookup ON atlas_srs_word_events(owner_id,word_id,target_language);
CREATE TABLE atlas_srs_reset_events (event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL);
CREATE INDEX atlas_srs_reset_events_lookup ON atlas_srs_reset_events(owner_id);
ALTER TABLE atlas_srs_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE atlas_srs_card_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE atlas_srs_word_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE atlas_srs_reset_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_srs_owners,atlas_srs_card_events,atlas_srs_word_events,atlas_srs_reset_events FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON atlas_srs_owners,atlas_srs_card_events,atlas_srs_word_events,atlas_srs_reset_events FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON atlas_srs_owners,atlas_srs_card_events,atlas_srs_word_events,atlas_srs_reset_events FROM authenticated; END IF;
END $$;

CREATE FUNCTION atlas_srs_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'SRS generation records are immutable'; END $$;
CREATE FUNCTION atlas_srs_guard_owner_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM auth.users WHERE id=OLD.user_id) THEN RAISE EXCEPTION 'active SRS owner cannot be removed'; END IF;
  RETURN OLD;
END $$;
CREATE FUNCTION atlas_srs_guard_event_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE active boolean;
BEGIN
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.atlas_srs_owners WHERE owner_id=$1)',TG_TABLE_SCHEMA) INTO active USING OLD.owner_id;
  IF active THEN RAISE EXCEPTION 'active SRS events cannot be removed'; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER atlas_srs_owner_delete_guard BEFORE DELETE ON atlas_srs_owners FOR EACH ROW EXECUTE FUNCTION atlas_srs_guard_owner_delete();
CREATE TRIGGER atlas_srs_owner_immutable BEFORE UPDATE OR TRUNCATE ON atlas_srs_owners FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_forbid_mutation();
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['atlas_srs_card_events','atlas_srs_word_events','atlas_srs_reset_events'] LOOP
    EXECUTE format('CREATE TRIGGER atlas_srs_event_delete_guard BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION atlas_srs_guard_event_delete()',relation);
    EXECUTE format('CREATE TRIGGER atlas_srs_event_immutable BEFORE UPDATE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_forbid_mutation()',relation);
  END LOOP;
END $$;

CREATE FUNCTION atlas_srs_record_card_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE owner uuid;
BEGIN
  IF TG_OP<>'INSERT' THEN
    EXECUTE format('SELECT owner_id FROM %I.atlas_srs_owners WHERE user_id=$1',TG_TABLE_SCHEMA) INTO owner USING OLD.user_id;
    IF owner IS NOT NULL THEN EXECUTE format('INSERT INTO %I.atlas_srs_card_events(owner_id,card_id) VALUES ($1,$2)',TG_TABLE_SCHEMA) USING owner,OLD.card_id; END IF;
  END IF;
  IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND (NEW.user_id,NEW.card_id) IS DISTINCT FROM (OLD.user_id,OLD.card_id)) THEN
    EXECUTE format('SELECT owner_id FROM %I.atlas_srs_owners WHERE user_id=$1',TG_TABLE_SCHEMA) INTO owner USING NEW.user_id;
    IF owner IS NOT NULL THEN EXECUTE format('INSERT INTO %I.atlas_srs_card_events(owner_id,card_id) VALUES ($1,$2)',TG_TABLE_SCHEMA) USING owner,NEW.card_id; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE FUNCTION atlas_srs_record_word_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE owner uuid;
BEGIN
  IF TG_OP<>'INSERT' THEN
    EXECUTE format('SELECT owner_id FROM %I.atlas_srs_owners WHERE user_id=$1',TG_TABLE_SCHEMA) INTO owner USING OLD.user_id;
    IF owner IS NOT NULL THEN EXECUTE format('INSERT INTO %I.atlas_srs_word_events(owner_id,word_id,target_language) VALUES ($1,$2,$3)',TG_TABLE_SCHEMA) USING owner,OLD.word_id,OLD.target_language; END IF;
  END IF;
  IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND (NEW.user_id,NEW.word_id,NEW.target_language) IS DISTINCT FROM (OLD.user_id,OLD.word_id,OLD.target_language)) THEN
    EXECUTE format('SELECT owner_id FROM %I.atlas_srs_owners WHERE user_id=$1',TG_TABLE_SCHEMA) INTO owner USING NEW.user_id;
    IF owner IS NOT NULL THEN EXECUTE format('INSERT INTO %I.atlas_srs_word_events(owner_id,word_id,target_language) VALUES ($1,$2,$3)',TG_TABLE_SCHEMA) USING owner,NEW.word_id,NEW.target_language; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER atlas_srs_card_event AFTER INSERT OR UPDATE OR DELETE ON user_cards FOR EACH ROW EXECUTE FUNCTION atlas_srs_record_card_event();
CREATE TRIGGER atlas_srs_word_event AFTER INSERT OR UPDATE OR DELETE ON user_words FOR EACH ROW EXECUTE FUNCTION atlas_srs_record_word_event();
CREATE TRIGGER atlas_srs_no_truncate BEFORE TRUNCATE ON user_cards FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_forbid_mutation();
CREATE TRIGGER atlas_srs_no_truncate BEFORE TRUNCATE ON user_words FOR EACH STATEMENT EXECUTE FUNCTION atlas_srs_forbid_mutation();

-- The owner FK cascades on account deletion. Its deferred cleanup runs after
-- existing auth.users cascades, without acquiring a parent lock in a writer.
CREATE FUNCTION atlas_srs_cleanup_owner() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['atlas_srs_card_events','atlas_srs_word_events','atlas_srs_reset_events'] LOOP
    EXECUTE format('DELETE FROM %I.%I WHERE owner_id=$1',TG_TABLE_SCHEMA,relation) USING OLD.owner_id;
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['atlas_scoped_answer_receipts','atlas_scoped_answer_recoveries'] LOOP
    IF to_regclass(format('%I.%I',TG_TABLE_SCHEMA,relation)) IS NOT NULL THEN
      EXECUTE format('DELETE FROM %I.%I WHERE subject_id=$1',TG_TABLE_SCHEMA,relation) USING OLD.user_id;
    END IF;
  END LOOP;
  RETURN OLD;
END $$;
CREATE CONSTRAINT TRIGGER atlas_srs_owner_cleanup AFTER DELETE ON atlas_srs_owners
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION atlas_srs_cleanup_owner();

COMMIT;
