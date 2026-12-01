CREATE TABLE "chronicle_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "chronicle_entries_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"commit_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"text" text,
	"linked_event_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"erased_at" timestamp with time zone,
	"erased_by" text,
	"erase_reason" text,
	CONSTRAINT "chronicle_entries_seq_unique" UNIQUE("seq"),
	CONSTRAINT "chronicle_entries_author_kind" CHECK ("chronicle_entries"."author_kind" IN ('agent','role','human','system')),
	CONSTRAINT "chronicle_entries_text" CHECK ("chronicle_entries"."erased_at" IS NOT NULL OR "chronicle_entries"."text" IS NOT NULL),
	CONSTRAINT "chronicle_entries_tombstone" CHECK ((("chronicle_entries"."erased_at" IS NULL) = ("chronicle_entries"."erased_by" IS NULL)) AND (("chronicle_entries"."erased_at" IS NULL) = ("chronicle_entries"."erase_reason" IS NULL)) AND ("chronicle_entries"."erase_reason" IS NULL OR "chronicle_entries"."erase_reason" IN ('secret','personal_data')) AND ("chronicle_entries"."erased_at" IS NULL OR "chronicle_entries"."text" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "history_erase_list" (
	"id" uuid PRIMARY KEY NOT NULL,
	"target_table" text NOT NULL,
	"target_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"erased_by" text NOT NULL,
	"erased_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_erase_list_target" UNIQUE("target_table","target_id"),
	CONSTRAINT "history_erase_list_table" CHECK ("history_erase_list"."target_table" IN ('history_events','chronicle_entries')),
	CONSTRAINT "history_erase_list_reason" CHECK ("history_erase_list"."reason" IN ('secret','personal_data'))
);
--> statement-breakpoint
CREATE TABLE "history_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "history_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"commit_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"initiator_kind" text NOT NULL,
	"initiator_id" text NOT NULL,
	"kind" text NOT NULL,
	"rationale" text,
	"related_event_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source_type" text,
	"source_id" uuid,
	"erased_at" timestamp with time zone,
	"erased_by" text,
	"erase_reason" text,
	CONSTRAINT "history_events_seq_unique" UNIQUE("seq"),
	CONSTRAINT "history_events_initiator_kind" CHECK ("history_events"."initiator_kind" IN ('agent','role','human','system')),
	CONSTRAINT "history_events_kind" CHECK ("history_events"."kind" IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension','own_initiative','disagreement','human_intervention','model_replacement','significant_error','activity_without_task','role_change','org_structure_change','consequence','correction','erase','selection_rule')),
	CONSTRAINT "history_events_source_type" CHECK ("history_events"."source_type" IN ('registry_records','regulation_versions','audit_log','task_events','right_grants','rights_suspensions')),
	CONSTRAINT "history_events_source_shape" CHECK (("history_events"."kind" IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension')) = ("history_events"."source_type" IS NOT NULL) AND ("history_events"."source_type" IS NULL) = ("history_events"."source_id" IS NULL)),
	CONSTRAINT "history_events_source_not_copied" CHECK ("history_events"."source_type" IS NULL OR "history_events"."rationale" IS NULL),
	CONSTRAINT "history_events_own_rationale" CHECK ("history_events"."source_type" IS NOT NULL OR "history_events"."erased_at" IS NOT NULL OR "history_events"."rationale" IS NOT NULL),
	CONSTRAINT "history_events_linked" CHECK ("history_events"."kind" NOT IN ('consequence','correction') OR cardinality("history_events"."related_event_ids") >= 1),
	CONSTRAINT "history_events_tombstone" CHECK ((("history_events"."erased_at" IS NULL) = ("history_events"."erased_by" IS NULL)) AND (("history_events"."erased_at" IS NULL) = ("history_events"."erase_reason" IS NULL)) AND ("history_events"."erase_reason" IS NULL OR "history_events"."erase_reason" IN ('secret','personal_data')) AND ("history_events"."erased_at" IS NULL OR "history_events"."rationale" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "chronicle_entries_cursor" ON "chronicle_entries" USING btree ("commit_xid","seq");--> statement-breakpoint
CREATE INDEX "history_events_cursor" ON "history_events" USING btree ("commit_xid","seq");--> statement-breakpoint
CREATE INDEX "history_events_source" ON "history_events" USING btree ("source_type","source_id");--> statement-breakpoint
-- Hand-written part (database.md "Migrations"). Immutable by trigger (H4): UPDATE, DELETE and TRUNCATE are refused for every
-- role, the owner of the schema included. The one exception is the emergency erase (history.md "Emergency erase"): a row may
-- change only when the transaction-local setting af.history_erase names that very row, the row is not erased yet, and the change
-- blanks the text and sets the tombstone, nothing else. Only af_history_erase and af_history_blank set it.
CREATE FUNCTION af_0012_guard_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  blanked text[] := ARRAY['rationale','text','erased_at','erased_by','erase_reason'];
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN ('history_events','chronicle_entries')
     AND current_setting('af.history_erase', true) = OLD.id::text
     AND OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL
     AND (to_jsonb(NEW) - blanked) = (to_jsonb(OLD) - blanked) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'immutable row cannot be changed';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER history_events_immutable BEFORE UPDATE OR DELETE ON history_events FOR EACH ROW EXECUTE FUNCTION af_0012_guard_change();
CREATE TRIGGER chronicle_entries_immutable BEFORE UPDATE OR DELETE ON chronicle_entries FOR EACH ROW EXECUTE FUNCTION af_0012_guard_change();
CREATE TRIGGER history_erase_list_immutable BEFORE UPDATE OR DELETE ON history_erase_list FOR EACH ROW EXECUTE FUNCTION af_refuse_immutable_change();
CREATE TRIGGER history_events_no_truncate BEFORE TRUNCATE ON history_events FOR EACH STATEMENT EXECUTE FUNCTION af_refuse_immutable_change();
CREATE TRIGGER chronicle_entries_no_truncate BEFORE TRUNCATE ON chronicle_entries FOR EACH STATEMENT EXECUTE FUNCTION af_refuse_immutable_change();
CREATE TRIGGER history_erase_list_no_truncate BEFORE TRUNCATE ON history_erase_list FOR EACH STATEMENT EXECUTE FUNCTION af_refuse_immutable_change();
--> statement-breakpoint
-- A link (related_event_ids of a consequence or correction, linked_event_ids of a chronicle entry) names existing history events
-- and never the row itself (history.md "Rows", H7).
CREATE FUNCTION af_0012_check_links() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  ids uuid[];
  wanted integer;
BEGIN
  IF TG_TABLE_NAME = 'history_events' THEN ids := NEW.related_event_ids; ELSE ids := NEW.linked_event_ids; END IF;
  IF cardinality(ids) = 0 THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'history_events' AND NEW.id = ANY(ids) THEN
    RAISE EXCEPTION 'a history event cannot link itself: links must name existing history events';
  END IF;
  SELECT count(DISTINCT x) INTO wanted FROM unnest(ids) AS x;
  IF (SELECT count(*) FROM public.history_events WHERE id = ANY(ids)) <> wanted THEN
    RAISE EXCEPTION 'links must name existing history events';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER history_events_links BEFORE INSERT ON history_events FOR EACH ROW EXECUTE FUNCTION af_0012_check_links();
CREATE TRIGGER chronicle_entries_links BEFORE INSERT ON chronicle_entries FOR EACH ROW EXECUTE FUNCTION af_0012_check_links();
--> statement-breakpoint
-- history.md (c): a write above the size cap is refused, not cut. The repository checks it first with a default of its own; this
-- trigger holds it for every writer of the two tables once the owner has set history.maxEntryBytes (the pattern of
-- registry.clauseMaxBytes in 0006). The secret scan (history.md (b)) runs in code only: the list of patterns is shared with the
-- registry and the audit and a pattern list does not belong in a trigger.
CREATE FUNCTION af_0012_check_size() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  max_bytes integer;
  size integer;
BEGIN
  SELECT (value #>> '{}')::integer INTO max_bytes FROM public.settings WHERE key = 'history.maxEntryBytes';
  -- The erase event is written by the erase function from a table name, an id and a reason, about 100 bytes: a cap the owner sets
  -- below that must never make an emergency erase impossible. The exemption is bounded (256 bytes) so that it is no way round the cap.
  IF TG_TABLE_NAME = 'history_events' THEN
    IF NEW.kind = 'erase' AND octet_length(NEW.rationale) <= 256 THEN RETURN NEW; END IF;
    size := octet_length(NEW.rationale);
  ELSE
    size := octet_length(NEW.text);
  END IF;
  IF max_bytes IS NOT NULL AND size > max_bytes THEN RAISE EXCEPTION 'history entry exceeds history.maxEntryBytes'; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER history_events_size BEFORE INSERT ON history_events FOR EACH ROW EXECUTE FUNCTION af_0012_check_size();
CREATE TRIGGER chronicle_entries_size BEFORE INSERT ON chronicle_entries FOR EACH ROW EXECUTE FUNCTION af_0012_check_size();
--> statement-breakpoint
-- H5: an event that lands in a source table gets its history reference in the same transaction, so a rolled-back source leaves
-- no reference. The reference never carries text (history_events_source_not_copied). The functions are SECURITY DEFINER because
-- the roles that write the source tables hold no right on the history, and none of them may call af_0012_reference directly.
CREATE FUNCTION af_0012_reference(p_kind text, p_source_type text, p_source_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.history_events(id, initiator_kind, initiator_id, kind, source_type, source_id)
  VALUES (gen_random_uuid(), 'system', 'database', p_kind, p_source_type, p_source_id);
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0012_reference(text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
-- A decision record becoming active, or being superseded (history.md "Kinds"); other kinds and statuses are not history.
CREATE FUNCTION af_0012_ref_registry_records() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.kind = 'decision' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    IF NEW.status = 'active' THEN PERFORM public.af_0012_reference('registry_decision', 'registry_records', NEW.id);
    ELSIF NEW.status = 'superseded' THEN PERFORM public.af_0012_reference('registry_supersession', 'registry_records', NEW.id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- A regulation version coming into force, being replaced or revoked; a draft is not yet a change.
CREATE FUNCTION af_0012_ref_regulation_versions() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status IN ('active','superseded','revoked') AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM public.af_0012_reference('regulation_change', 'regulation_versions', NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- The audit actions of note: a policy loosened and a task cleanup. Everything else is already a history row through its own source
-- (registry.status, role.status, right.*, rights.* come from the source tables of the other kinds) or is routine. A denied attempt
-- is not an event. A new action of note is a new migration.
CREATE FUNCTION af_0012_ref_audit_log() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.outcome = 'ok' AND NEW.action IN ('policy.loosen','task.cleanup') THEN
    PERFORM public.af_0012_reference('audit_event_of_note', 'audit_log', NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION af_0012_ref_task_events() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.event_type = 'decision_recorded' THEN
    PERFORM public.af_0012_reference('task_event_of_note', 'task_events', NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- A grant, and its early end by revocation; a grant that ends with its task or session is routine.
CREATE FUNCTION af_0012_ref_right_grants() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.af_0012_reference('right_grant', 'right_grants', NEW.id);
  ELSIF NEW.ended_by = 'revocation' AND OLD.ended_by IS DISTINCT FROM NEW.ended_by THEN
    PERFORM public.af_0012_reference('right_revocation', 'right_grants', NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION af_0012_ref_rights_suspensions() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.af_0012_reference('right_suspension', 'rights_suspensions', NEW.id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER registry_records_history AFTER INSERT OR UPDATE ON registry_records FOR EACH ROW EXECUTE FUNCTION af_0012_ref_registry_records();
CREATE TRIGGER regulation_versions_history AFTER INSERT OR UPDATE ON regulation_versions FOR EACH ROW EXECUTE FUNCTION af_0012_ref_regulation_versions();
CREATE TRIGGER audit_log_history AFTER INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION af_0012_ref_audit_log();
CREATE TRIGGER task_events_history AFTER INSERT ON task_events FOR EACH ROW EXECUTE FUNCTION af_0012_ref_task_events();
CREATE TRIGGER right_grants_history AFTER INSERT OR UPDATE ON right_grants FOR EACH ROW EXECUTE FUNCTION af_0012_ref_right_grants();
CREATE TRIGGER rights_suspensions_history AFTER INSERT ON rights_suspensions FOR EACH ROW EXECUTE FUNCTION af_0012_ref_rights_suspensions();
--> statement-breakpoint
-- H5: the selection rule is itself recorded in the history.
INSERT INTO history_events(id, initiator_kind, initiator_id, kind, rationale) VALUES (gen_random_uuid(), 'system', 'database', 'selection_rule',
  'Events that already land in a source table are recorded by the database itself, in the transaction of the source row: a registry decision becoming active or superseded, a regulation version becoming active, superseded or revoked, an audit entry with outcome ok and action policy.loosen or task.cleanup, a task event decision_recorded, a right grant, its revocation and a rights suspension. The own kinds are recorded by the one who judges the event significant.');
--> statement-breakpoint
-- The emergency erase (history.md "Emergency erase"). Only the text is blanked; the row stays with a tombstone (who, when, why);
-- the erase is itself a history event and the target goes to the erase list that every backup carries. The owner-only rule and
-- the second press are held by the route that calls it (security.md "Second press"): the database cannot tell the owner from
-- another caller of af_api, so the function is granted to af_api alone, never to af_control or a role of an agent.
CREATE FUNCTION af_history_erase(p_table text, p_id uuid, p_reason text, p_by text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  was_erased boolean;
  no_text boolean;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('secret','personal_data') THEN RAISE EXCEPTION 'erase reason must be secret or personal_data'; END IF;
  IF p_table IS NULL OR p_table NOT IN ('history_events','chronicle_entries') THEN RAISE EXCEPTION 'erase table must be history_events or chronicle_entries'; END IF;
  IF p_by IS NULL OR p_by = '' THEN RAISE EXCEPTION 'erase must name who erases'; END IF;
  IF p_table = 'history_events' THEN
    SELECT erased_at IS NOT NULL, rationale IS NULL INTO was_erased, no_text FROM public.history_events WHERE id = p_id FOR UPDATE;
  ELSE
    SELECT erased_at IS NOT NULL, text IS NULL INTO was_erased, no_text FROM public.chronicle_entries WHERE id = p_id FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'row not found'; END IF;
  IF was_erased THEN RETURN; END IF;
  -- A source reference holds no text (H2): there is nothing to blank, and a tombstone on it would claim that something was there.
  IF no_text THEN RAISE EXCEPTION 'row holds no text to erase'; END IF;
  PERFORM set_config('af.history_erase', p_id::text, true);
  IF p_table = 'history_events' THEN
    UPDATE public.history_events SET rationale = NULL, erased_at = now(), erased_by = p_by, erase_reason = p_reason WHERE id = p_id;
  ELSE
    UPDATE public.chronicle_entries SET text = NULL, erased_at = now(), erased_by = p_by, erase_reason = p_reason WHERE id = p_id;
  END IF;
  PERFORM set_config('af.history_erase', '', true);
  INSERT INTO public.history_erase_list(id, target_table, target_id, reason, erased_by) VALUES (gen_random_uuid(), p_table, p_id, p_reason, p_by);
  INSERT INTO public.history_events(id, initiator_kind, initiator_id, kind, rationale, related_event_ids)
  VALUES (gen_random_uuid(), 'human', p_by, 'erase', 'Text of ' || p_table || ' ' || p_id || ' erased, reason ' || p_reason,
    CASE WHEN p_table = 'history_events' THEN ARRAY[p_id] ELSE '{}'::uuid[] END);
END;
$$;
--> statement-breakpoint
-- A restore applies the erase list after loading (history.md "Emergency erase"): a backup older than the erase holds the text, so
-- the entry of the list blanks it again. Idempotent, writes no new event (the erase event is in the history already), and keeps an
-- entry whose row the backup does not hold. Run by the migrator role at restore; no application role may call it.
CREATE FUNCTION af_history_blank(p_table text, p_id uuid, p_reason text, p_by text, p_at timestamptz) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('secret','personal_data') THEN RAISE EXCEPTION 'erase reason must be secret or personal_data'; END IF;
  IF p_table IS NULL OR p_table NOT IN ('history_events','chronicle_entries') THEN RAISE EXCEPTION 'erase table must be history_events or chronicle_entries'; END IF;
  INSERT INTO public.history_erase_list(id, target_table, target_id, reason, erased_by, erased_at) VALUES (gen_random_uuid(), p_table, p_id, p_reason, p_by, p_at)
  ON CONFLICT (target_table, target_id) DO NOTHING;
  PERFORM set_config('af.history_erase', p_id::text, true);
  IF p_table = 'history_events' THEN
    UPDATE public.history_events SET rationale = NULL, erased_at = p_at, erased_by = p_by, erase_reason = p_reason WHERE id = p_id AND erased_at IS NULL;
  ELSE
    UPDATE public.chronicle_entries SET text = NULL, erased_at = p_at, erased_by = p_by, erase_reason = p_reason WHERE id = p_id AND erased_at IS NULL;
  END IF;
  PERFORM set_config('af.history_erase', '', true);
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_history_erase(text, uuid, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION af_history_blank(text, uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION af_history_erase(text, uuid, text, text) TO af_api;
--> statement-breakpoint
GRANT SELECT, INSERT ON history_events, chronicle_entries TO af_api, af_control;
GRANT SELECT ON history_erase_list TO af_api, af_control;
GRANT USAGE, SELECT ON SEQUENCE history_events_seq_seq, chronicle_entries_seq_seq TO af_api, af_control;
GRANT SELECT ON history_events, chronicle_entries, history_erase_list TO af_backup;
GRANT SELECT ON SEQUENCE history_events_seq_seq, chronicle_entries_seq_seq TO af_backup;