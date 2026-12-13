-- Hand-written. The record is append-only (AD-2, AD-22): PostgreSQL refuses UPDATE, DELETE and TRUNCATE on
-- record.events and record.images, whoever runs them, with SQLSTATE KR001.
--
-- Statement level, so a zero-row UPDATE is refused too, and so is INSERT ... ON CONFLICT DO UPDATE; INSERT ... ON
-- CONFLICT DO NOTHING works.
--
-- ENABLE ALWAYS: a trigger in the default (origin) mode does not fire when a session sets
-- session_replication_role = replica, which a superuser such as the app role may do. ALWAYS fires in every mode.
--
-- Limit (AD-2): the PoC has one database role, which owns these tables and could drop the trigger. A separate role
-- that owns the record is deferred.
CREATE FUNCTION record.refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'record.% is append-only: % refused', TG_TABLE_NAME, TG_OP USING ERRCODE = 'KR001';
END $$;
--> statement-breakpoint
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON record.events
  FOR EACH STATEMENT EXECUTE FUNCTION record.refuse_change();
--> statement-breakpoint
CREATE TRIGGER images_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON record.images
  FOR EACH STATEMENT EXECUTE FUNCTION record.refuse_change();
--> statement-breakpoint
ALTER TABLE record.events ENABLE ALWAYS TRIGGER events_append_only;
--> statement-breakpoint
ALTER TABLE record.images ENABLE ALWAYS TRIGGER images_append_only;
