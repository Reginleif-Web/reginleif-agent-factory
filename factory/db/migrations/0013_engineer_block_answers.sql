CREATE TABLE "block_answers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"block_kind" text NOT NULL,
	"step_kind" text NOT NULL,
	"choice" text,
	"answer" text,
	"reason" text NOT NULL,
	"basis" jsonb NOT NULL,
	"answered_by" jsonb NOT NULL,
	"run_id" uuid,
	"supersedes_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "block_answers_supersedes_id_unique" UNIQUE("supersedes_id"),
	CONSTRAINT "block_answers_task_step" UNIQUE("task_id","step"),
	CONSTRAINT "block_answers_step_kind" CHECK ("block_answers"."step_kind" IN ('chief_engineer','code','owner')),
	CONSTRAINT "block_answers_block_kind" CHECK ("block_answers"."block_kind" IN ('scope','dependency','execution','usage_limit','agent_question','check_environment','rework_limit','safe_stop','physical_unknown','maintenance','quarantine')),
	CONSTRAINT "block_answers_content" CHECK ("block_answers"."choice" IS NOT NULL OR "block_answers"."answer" IS NOT NULL),
	CONSTRAINT "block_answers_override" CHECK (("block_answers"."step_kind" = 'owner') = ("block_answers"."supersedes_id" IS NOT NULL)),
	CONSTRAINT "block_answers_run" CHECK ("block_answers"."step_kind" = 'owner' OR "block_answers"."run_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_event_type";--> statement-breakpoint
ALTER TABLE "block_answers" ADD CONSTRAINT "block_answers_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "block_answers" ADD CONSTRAINT "block_answers_run_id_task_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."task_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "block_answers" ADD CONSTRAINT "block_answers_supersedes_id_block_answers_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."block_answers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_event_type" CHECK ("notifications"."event_type" IN ('worker_offline','workflow_failed','task_blocked','approval_required','infrastructure_unavailable','backup_failed','retry_limit_exceeded','budget_exceeded','no_machine_available','no_eligible_agent','usage_limit_wait','cancel_unconfirmed','cleanup_stuck','decision_refused','engineer_decision'));
--> statement-breakpoint
-- Hand-written part. The owner's decision (governance.md "Blocks and questions"): the chief engineer answers every non-dangerous
-- block and agent question at once, the owner sees each decision and can override it, a dangerous operation stays the owner's.
-- 1. af_task_guard (last defined in 0011) refused `scope` and `agent_question` entering BLOCKED with any handler but the owner.
--    The rule is now in code (rights/blocks.ts: the list of security.md decides), so the two lines that held it are gone and the
--    rest of the function is the one of 0011.
CREATE OR REPLACE FUNCTION af_task_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_row tasks%ROWTYPE; limit_depth integer; project_deleted timestamptz;
BEGIN
 IF (NEW.block_kind IS NULL) <> (NEW.block_handler IS NULL) OR
    (NEW.status IS DISTINCT FROM 'BLOCKED' AND (NEW.block_kind IS NOT NULL OR NEW.block_handler IS NOT NULL)) THEN
   RAISE EXCEPTION 'block kind and handler require BLOCKED';
 END IF;
 IF NEW.project_id IS NOT NULL THEN
   SELECT deleted_at INTO project_deleted FROM projects WHERE id = NEW.project_id FOR UPDATE;
   IF project_deleted IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.origin_type IS DISTINCT FROM 'standing'
      AND (NEW.status IS NULL OR NEW.status NOT IN ('ACCEPTED','REJECTED','CANCELLED','FAILED')) THEN
     RAISE EXCEPTION 'project is deleted';
   END IF;
 END IF;
 IF NEW.parent_task_id IS NULL THEN NEW.depth := 0;
 ELSE
   SELECT * INTO parent_row FROM tasks WHERE id = NEW.parent_task_id FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'parent task missing'; END IF;
   IF parent_row.project_id IS DISTINCT FROM NEW.project_id THEN RAISE EXCEPTION 'parent in different project'; END IF;
   NEW.depth := parent_row.depth + 1;
   SELECT max_child_depth INTO limit_depth FROM execution_policies
     WHERE project_id = NEW.project_id OR project_id IS NULL
     ORDER BY (project_id IS NOT NULL) DESC, version DESC NULLS LAST LIMIT 1;
   IF NEW.depth > limit_depth THEN RAISE EXCEPTION 'maximum child depth exceeded'; END IF;
 END IF;
 IF TG_OP = 'UPDATE' THEN
   IF OLD.status IS DISTINCT FROM NEW.status AND NOT EXISTS (SELECT 1 FROM task_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN
     RAISE EXCEPTION 'illegal task transition';
   END IF;
   IF OLD.status = 'BLOCKED' AND NEW.status IS DISTINCT FROM 'BLOCKED'
      AND NEW.status NOT IN ('CANCELLED','CANCELLING','PAUSED','PLANNING')
      AND NEW.status IS DISTINCT FROM (CASE OLD.block_kind
       WHEN 'scope' THEN 'PLANNING' WHEN 'dependency' THEN 'READY' WHEN 'execution' THEN 'ASSIGNED'
       WHEN 'usage_limit' THEN 'ASSIGNED' WHEN 'agent_question' THEN 'ASSIGNED'
       WHEN 'check_environment' THEN 'VERIFYING' WHEN 'rework_limit' THEN 'REWORK_REQUIRED' END) THEN
     RAISE EXCEPTION 'invalid blocked target';
   END IF;
   IF OLD.status = 'BLOCKED' AND NEW.status = 'BLOCKED' AND
      (NEW.block_kind IS DISTINCT FROM OLD.block_kind OR (NEW.block_handler IS DISTINCT FROM OLD.block_handler AND NOT (OLD.block_handler = 'chief_engineer' AND NEW.block_handler = 'owner'))) THEN
     RAISE EXCEPTION 'invalid block handler change';
   END IF;
 END IF;
 IF NEW.deleted_at IS NOT NULL AND (NEW.origin_type = 'standing' OR NEW.status IS NULL OR NEW.status NOT IN ('ACCEPTED','REJECTED','CANCELLED','FAILED')) THEN RAISE EXCEPTION 'task cannot be deleted'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- 2. block_answers is the immutable ledger of the answers (database.md "Block answers"). One writer rule per role: the Control Worker
--    writes the chief engineer's step and the code's step, the API writes the owner's override. An engineer or code step needs
--    the task BLOCKED with the chief engineer as handler, of that very kind, and a run of the chief engineer of this task whose
--    agent is not suspended (the same independence the right answers have); an override names the engineer's answer it supersedes
--    (once: `supersedes_id` is unique), never a `call_owner` row and never an owner's row. The steps of a task are contiguous.
CREATE FUNCTION af_0013_block_answer_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  task_row public.tasks%ROWTYPE;
  previous public.block_answers%ROWTYPE;
  target public.block_answers%ROWTYPE;
  run_row public.task_runs%ROWTYPE;
BEGIN
  IF (session_user = 'af_api' AND NEW.step_kind IS DISTINCT FROM 'owner') OR (session_user = 'af_control' AND NEW.step_kind = 'owner') THEN
    RAISE EXCEPTION 'block answer not permitted for role';
  END IF;
  SELECT * INTO task_row FROM public.tasks WHERE id = NEW.task_id FOR UPDATE;
  IF NOT FOUND OR task_row.origin_type = 'standing' THEN RAISE EXCEPTION 'invalid block answer task'; END IF;
  SELECT * INTO previous FROM public.block_answers WHERE task_id = NEW.task_id ORDER BY step DESC LIMIT 1;
  IF NEW.step IS DISTINCT FROM coalesce(previous.step, 0) + 1 THEN RAISE EXCEPTION 'invalid block answer order'; END IF;
  IF NEW.step_kind = 'owner' THEN
    SELECT * INTO target FROM public.block_answers WHERE id = NEW.supersedes_id;
    IF target.id IS NULL OR target.task_id IS DISTINCT FROM NEW.task_id OR target.step_kind IS DISTINCT FROM 'chief_engineer'
       OR target.choice IS NOT DISTINCT FROM 'call_owner' OR target.block_kind IS DISTINCT FROM NEW.block_kind THEN
      RAISE EXCEPTION 'owner override requires an answer of the chief engineer';
    END IF;
  ELSE
    IF task_row.status IS DISTINCT FROM 'BLOCKED' OR task_row.block_handler IS DISTINCT FROM 'chief_engineer' OR task_row.block_kind IS DISTINCT FROM NEW.block_kind THEN
      RAISE EXCEPTION 'block answer requires a block handled by the chief engineer';
    END IF;
    SELECT * INTO run_row FROM public.task_runs WHERE id = NEW.run_id;
    IF run_row.id IS NULL OR run_row.role IS DISTINCT FROM 'chief_engineer' OR run_row.task_id IS DISTINCT FROM NEW.task_id OR run_row.agent_id IS NULL
       OR EXISTS (SELECT 1 FROM public.rights_suspensions WHERE agent_id = run_row.agent_id AND ended_at IS NULL) THEN
      RAISE EXCEPTION 'invalid chief engineer run';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER block_answers_guard BEFORE INSERT ON block_answers FOR EACH ROW EXECUTE FUNCTION af_0013_block_answer_guard();
CREATE TRIGGER block_answers_immutable BEFORE UPDATE OR DELETE ON block_answers FOR EACH ROW EXECUTE FUNCTION af_refuse_immutable_change();
CREATE TRIGGER block_answers_no_truncate BEFORE TRUNCATE ON block_answers FOR EACH STATEMENT EXECUTE FUNCTION af_refuse_immutable_change();
--> statement-breakpoint
GRANT SELECT, INSERT ON block_answers TO af_api, af_control;
GRANT SELECT ON block_answers TO af_backup;