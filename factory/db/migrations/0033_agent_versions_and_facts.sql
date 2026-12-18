CREATE TABLE "agent_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"config_hash" text NOT NULL,
	"provider" text,
	"adapter_type" text,
	"model" text,
	"instructions_hash" text,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_versions_agent_version" UNIQUE("agent_id","version"),
	CONSTRAINT "agent_versions_agent_config" UNIQUE("agent_id","config_hash"),
	CONSTRAINT "agent_versions_version" CHECK ("agent_versions"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "personnel_facts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"agent_version_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"run_id" uuid,
	"source_type" text NOT NULL,
	"source_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personnel_facts_source" UNIQUE("source_type","source_id"),
	CONSTRAINT "personnel_facts_source_type" CHECK ("personnel_facts"."source_type" IN ('run_check','task_review','review_finding_outcome','task_run'))
);
--> statement-breakpoint
ALTER TABLE "task_runs" ADD COLUMN "agent_version_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_facts" ADD CONSTRAINT "personnel_facts_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_facts" ADD CONSTRAINT "personnel_facts_agent_version_id_agent_versions_id_fk" FOREIGN KEY ("agent_version_id") REFERENCES "public"."agent_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_facts" ADD CONSTRAINT "personnel_facts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_facts" ADD CONSTRAINT "personnel_facts_run_id_task_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."task_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personnel_facts_version" ON "personnel_facts" USING btree ("agent_version_id","created_at");--> statement-breakpoint
CREATE INDEX "personnel_facts_agent" ON "personnel_facts" USING btree ("agent_id","created_at");--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_agent_version_id_agent_versions_id_fk" FOREIGN KEY ("agent_version_id") REFERENCES "public"."agent_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written from here (database.md "Personnel tables", personnel.md "Who is an agent", "Facts and score"). Versions of the configuration of an agent, and one fact per
-- source row of its work. Nothing here is written by a route or by an agent: the versions by a trigger on `agents`, the facts by triggers on the tables that hold
-- their sources, in the transaction of the source row; no database role the API or the control component use has INSERT, UPDATE or DELETE on either table.
-- 1. The configuration of an agent: provider, adapter, model (`configuration.model`), instructions (`configuration.instructions`, kept as its hash) and tools
--    (`capabilities.tools`, sorted). What the adapter verified, the usage-limit gate and the concurrency limit are not part of it: they are the state of the agent, not its
--    configuration. The hash is over the canonical text of the jsonb, so equal configurations have equal hashes.
CREATE FUNCTION af_0033_config(p_provider text, p_adapter text, p_configuration jsonb, p_capabilities jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT jsonb_build_object(
  'provider', p_provider, 'adapterType', p_adapter, 'model', p_configuration ->> 'model',
  'instructionsHash', CASE WHEN p_configuration ->> 'instructions' IS NULL THEN NULL ELSE encode(sha256(convert_to(p_configuration ->> 'instructions', 'UTF8')), 'hex') END,
  'tools', CASE WHEN jsonb_typeof(p_capabilities -> 'tools') = 'array'
                THEN (SELECT coalesce(jsonb_agg(DISTINCT t ORDER BY t), '[]'::jsonb) FROM jsonb_array_elements_text(p_capabilities -> 'tools') AS t)
                ELSE '[]'::jsonb END)
$$;--> statement-breakpoint
CREATE FUNCTION af_0033_config_hash(p_config jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT encode(sha256(convert_to(p_config::text, 'UTF8')), 'hex')
$$;--> statement-breakpoint
-- 2. The version of the agent's present configuration: new when the agent never had it, the old one when it has it again (a return to a configuration is that
--    configuration, with the facts it earned). Under the lock of the agent row (the caller's write to `agents`), so the numbers are contiguous.
CREATE FUNCTION af_0033_register_agent_version(p agents) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE cfg jsonb;
BEGIN
 cfg := public.af_0033_config(p.provider, p.adapter_type, p.configuration, p.capabilities);
 INSERT INTO public.agent_versions (id, agent_id, version, config_hash, provider, adapter_type, model, instructions_hash, tools)
 SELECT gen_random_uuid(), p.id, coalesce(max(v.version), 0) + 1, public.af_0033_config_hash(cfg), p.provider, p.adapter_type,
        cfg ->> 'model', cfg ->> 'instructionsHash', cfg -> 'tools'
   FROM public.agent_versions v WHERE v.agent_id = p.id
 ON CONFLICT (agent_id, config_hash) DO NOTHING;
END $$;--> statement-breakpoint
CREATE FUNCTION af_0033_agent_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 PERFORM public.af_0033_register_agent_version(NEW);
 RETURN NEW;
END $$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0033_register_agent_version(agents), af_0033_agent_changed() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agents_version AFTER INSERT OR UPDATE OF provider, adapter_type, capabilities, configuration ON agents FOR EACH ROW EXECUTE FUNCTION af_0033_agent_changed();--> statement-breakpoint
CREATE TRIGGER agent_versions_immutable BEFORE UPDATE OR DELETE ON agent_versions FOR EACH ROW EXECUTE FUNCTION af_refuse_immutable_change();--> statement-breakpoint
-- Every agent that exists now has its first version. Runs that ended before this migration have none (the configuration they ran under was not recorded, and a
-- guess would put their facts under a version they may not belong to); a run that is live now is of the agent's present configuration.
SELECT af_0033_register_agent_version(a) FROM agents a;--> statement-breakpoint
-- 3. The version a run used: set when the run is made (the agent's present configuration), and never changed afterwards.
CREATE FUNCTION af_0033_run_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 IF TG_OP = 'UPDATE' AND OLD.agent_version_id IS NOT NULL AND (NEW.agent_version_id IS DISTINCT FROM OLD.agent_version_id OR NEW.agent_id IS DISTINCT FROM OLD.agent_id) THEN
  RAISE EXCEPTION 'the configuration version a run used never changes (run %)', OLD.id;
 END IF;
 IF NEW.agent_id IS NULL THEN
  IF NEW.agent_version_id IS NOT NULL THEN RAISE EXCEPTION 'a run names a version of an agent only with the agent'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.agent_version_id IS NULL THEN
  SELECT v.id INTO NEW.agent_version_id FROM public.agents a
    JOIN public.agent_versions v ON v.agent_id = a.id AND v.config_hash = public.af_0033_config_hash(public.af_0033_config(a.provider, a.adapter_type, a.configuration, a.capabilities))
   WHERE a.id = NEW.agent_id;
 ELSIF NOT EXISTS (SELECT 1 FROM public.agent_versions v WHERE v.id = NEW.agent_version_id AND v.agent_id = NEW.agent_id) THEN
  RAISE EXCEPTION 'the version % is not a version of agent %', NEW.agent_version_id, NEW.agent_id;
 END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0033_run_version() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER task_runs_version BEFORE INSERT OR UPDATE OF agent_id, agent_version_id ON task_runs FOR EACH ROW EXECUTE FUNCTION af_0033_run_version();--> statement-breakpoint
UPDATE task_runs r SET agent_version_id = v.id
  FROM agents a JOIN agent_versions v ON v.agent_id = a.id AND v.config_hash = af_0033_config_hash(af_0033_config(a.provider, a.adapter_type, a.configuration, a.capabilities))
 WHERE a.id = r.agent_id AND r.agent_version_id IS NULL AND COALESCE(r.status, '') NOT IN ('finished','failed','died','cancelled');--> statement-breakpoint
-- 4. The facts. `af_0033_fact` makes the one fact of a source row about the agent configuration of a run; a run with no agent or no recorded version has none
--    (unique on the source: a repeat, or two triggers of one source, make one), and neither has a source that says nothing (a review with no verdict). The kind is
--    what happened, a word of the source's own list.
CREATE FUNCTION af_0033_fact(p_source_type text, p_source_id uuid, p_run uuid, p_kind text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
 INSERT INTO public.personnel_facts (id, agent_id, agent_version_id, task_id, run_id, source_type, source_id, kind)
 SELECT gen_random_uuid(), r.agent_id, r.agent_version_id, r.task_id, r.id, p_source_type, p_source_id, p_kind
   FROM public.task_runs r WHERE r.id = p_run AND r.agent_id IS NOT NULL AND r.agent_version_id IS NOT NULL AND p_kind IS NOT NULL
 ON CONFLICT (source_type, source_id) DO NOTHING
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0033_fact(text, uuid, uuid, text) FROM PUBLIC;--> statement-breakpoint
CREATE FUNCTION af_0033_fact_from_source() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE subject uuid;
BEGIN
 CASE TG_NAME
  WHEN 'run_checks_fact' THEN
   -- A check that ran and passed or failed says something about the run it checked; one that did not run says nothing.
   PERFORM public.af_0033_fact('run_check', NEW.id, NEW.run_id, 'check_' || NEW.status);
  WHEN 'task_runs_fact', 'task_runs_fact_insert' THEN
   PERFORM public.af_0033_fact('task_run', NEW.id, NEW.id, 'run_' || NEW.status);
  WHEN 'task_reviews_fact' THEN
   -- A review judges the work of the task: the fact is about the implementer run that was the latest before it, and its kind says whether it was a settling.
   SELECT r.id INTO subject FROM public.task_runs r
    WHERE r.task_id = NEW.task_id AND r.role = 'implementer' AND r.agent_version_id IS NOT NULL AND r.created_at <= NEW.created_at
    ORDER BY r.created_at DESC, r.id DESC LIMIT 1;
   IF subject IS NOT NULL THEN
    PERFORM public.af_0033_fact('task_review', NEW.id, subject, CASE WHEN NEW.disputes_review_id IS NULL THEN 'review_' ELSE 'settle_' END || NEW.verdict);
   END IF;
  WHEN 'review_finding_outcomes_fact' THEN
   -- The answer of a run to a finding: the fact is about the run that answered (the implementer's, or the settling reviewer's).
   PERFORM public.af_0033_fact('review_finding_outcome', NEW.id, NEW.run_id, 'finding_' || NEW.outcome);
 END CASE;
 RETURN NEW;
END $$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0033_fact_from_source() FROM PUBLIC;--> statement-breakpoint
-- The end list of ENDED_RUN_STATUSES (db/run-statuses.ts): `unclear` is not an end.
CREATE TRIGGER task_runs_fact AFTER UPDATE OF status ON task_runs FOR EACH ROW
 WHEN (COALESCE(OLD.status,'') NOT IN ('finished','failed','died','cancelled') AND NEW.status IN ('finished','failed','died','cancelled'))
 EXECUTE FUNCTION af_0033_fact_from_source();--> statement-breakpoint
CREATE TRIGGER task_runs_fact_insert AFTER INSERT ON task_runs FOR EACH ROW
 WHEN (NEW.status IN ('finished','failed','died','cancelled'))
 EXECUTE FUNCTION af_0033_fact_from_source();--> statement-breakpoint
CREATE TRIGGER run_checks_fact AFTER INSERT ON run_checks FOR EACH ROW WHEN (NEW.status IN ('passed','failed')) EXECUTE FUNCTION af_0033_fact_from_source();--> statement-breakpoint
CREATE TRIGGER task_reviews_fact AFTER INSERT ON task_reviews FOR EACH ROW EXECUTE FUNCTION af_0033_fact_from_source();--> statement-breakpoint
CREATE TRIGGER review_finding_outcomes_fact AFTER INSERT ON review_finding_outcomes FOR EACH ROW EXECUTE FUNCTION af_0033_fact_from_source();--> statement-breakpoint
CREATE TRIGGER personnel_facts_immutable BEFORE UPDATE OR DELETE ON personnel_facts FOR EACH ROW EXECUTE FUNCTION af_refuse_immutable_change();--> statement-breakpoint
-- Read only for the server: the API and the control component read versions and facts; nothing is granted to write them (af_backup reads by the default privileges).
GRANT SELECT ON agent_versions, personnel_facts TO af_api, af_control;