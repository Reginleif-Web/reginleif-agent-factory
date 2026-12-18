CREATE TABLE "gpu_leases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"worker_id" uuid NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"granted_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"release_reason" text
);
--> statement-breakpoint
ALTER TABLE "gpu_leases" ADD CONSTRAINT "gpu_leases_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gpu_leases_open_task" ON "gpu_leases" USING btree ("task_id") WHERE "gpu_leases"."released_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "gpu_leases_held_machine" ON "gpu_leases" USING btree ("worker_id") WHERE "gpu_leases"."granted_at" IS NOT NULL AND "gpu_leases"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "gpu_leases_queue" ON "gpu_leases" USING btree ("worker_id","priority" DESC,"requested_at","id") WHERE "gpu_leases"."granted_at" IS NULL AND "gpu_leases"."released_at" IS NULL;--> statement-breakpoint
-- Hand-written from here (database.md "The graphics card"). The queue for the card of a machine: a row is the request of one task (made once: the unique index on
-- the open rows of a task), the head of the queue is the open, ungranted request with the highest priority and, among equal ones, the earliest `requested_at`
-- (the index `gpu_leases_queue` is that order). A granted row holds the card; the unique index `gpu_leases_held_machine` makes a second grant on one machine
-- impossible whatever the code does. A grant never takes the card from the holder: there is no preemption.
-- Three releases, each in the transaction of the change that ends the need, so no caller can end a task or a run and leave its place in the queue or on the card:
--  1. the task leaves PLANNING, ASSIGNED, RUNNING and VERIFYING (the states in which it holds an agent: a request waits in the first two), or is deleted: the one trigger
--     on the task row that releases the capacity (0027) takes the lease last, after the wait row and the claim, the order of every writer of the three tables;
--  2. the run that took the card over ends (`af_0027_run_ended`, the end list of db/run-statuses.ts): the card is free while the task's files are being checked;
--  3. a release wakes the waiting tasks of every project (the card is shared by all of them), like the release of a claim on a limited machine (0023).
CREATE OR REPLACE FUNCTION af_0022_task_release_claims() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 -- The wait row first, the claim after, the lease last: the one order of every writer of the three tables.
 DELETE FROM public.capacity_waits WHERE task_id = NEW.id;
 IF NEW.deleted_at IS NOT NULL OR NEW.status IS NULL OR NEW.status NOT IN ('PLANNING','ASSIGNED','RUNNING','VERIFYING') THEN
  UPDATE public.capacity_claims
     SET released_at = now(), release_reason = CASE WHEN NEW.deleted_at IS NOT NULL THEN 'task_deleted' ELSE 'task_left_' || lower(coalesce(NEW.status, 'unknown')) END
   WHERE task_id = NEW.id AND released_at IS NULL;
  UPDATE public.gpu_leases
     SET released_at = now(), release_reason = CASE WHEN NEW.deleted_at IS NOT NULL THEN 'task_deleted' ELSE 'task_left_' || lower(coalesce(NEW.status, 'unknown')) END
   WHERE task_id = NEW.id AND released_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- A granted lease covers the gap between the decision and the run that takes the card over, and the run itself: the run's end frees it (a request not yet granted is not touched).
CREATE OR REPLACE FUNCTION af_0027_run_ended() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 UPDATE public.capacity_claims SET released_at = now(), release_reason = 'run_ended'
  WHERE task_id = NEW.task_id AND released_at IS NULL AND created_at <= NEW.created_at;
 UPDATE public.gpu_leases SET released_at = now(), release_reason = 'run_ended'
  WHERE task_id = NEW.task_id AND released_at IS NULL AND granted_at IS NOT NULL AND granted_at <= NEW.created_at;
 IF TG_OP = 'INSERT' THEN PERFORM public.af_0027_wake_run_freed(NEW.task_id, NEW.agent_id, NEW.worker_id); END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION af_0023_wake_on_change() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 CASE TG_NAME
  WHEN 'tasks_wake_dependents' THEN
   PERFORM public.af_0023_wake_dependents(NEW.id);
  WHEN 'capacity_claims_wake' THEN
   -- A claim counts only until a run of its task exists since it was made (db/repo/capacity-claims.ts `load`): the release of one that a run took over frees
   -- nothing (the run counts, and its end wakes: task_runs_wake_capacity).
   IF NOT EXISTS (SELECT 1 FROM public.task_runs r WHERE r.task_id = NEW.task_id AND r.created_at >= NEW.created_at) THEN
    IF NEW.project_id IS NOT NULL THEN PERFORM public.af_0023_wake_selecting('capacity', NEW.project_id, NEW.task_id); END IF;
    IF NEW.exclusive_key IS NOT NULL
       OR EXISTS (SELECT 1 FROM public.agents a WHERE a.id = NEW.agent_id AND a.concurrency_limit IS NOT NULL)
       OR EXISTS (SELECT 1 FROM public.workers w WHERE w.id = NEW.worker_id AND w.concurrency_limit IS NOT NULL) THEN
     PERFORM public.af_0023_wake_selecting('capacity', NULL, NEW.task_id);
    END IF;
   END IF;
  WHEN 'gpu_leases_wake' THEN
   -- The card is shared by every project: the end of a lease, or of a request that may have been the head, can let any waiting task go on.
   PERFORM public.af_0023_wake_selecting('gpu', NULL, NEW.task_id);
  WHEN 'task_dependencies_wake' THEN
   PERFORM public.af_0023_wake_task(NEW.task_id, jsonb_build_object('cause','dependency_removed','task_id',NEW.depends_on_task_id));
  WHEN 'task_runs_wake_capacity' THEN
   -- A live run is load in every scope (agent, project, the project's agent, machine, exclusive adapter): its end, or its move to another machine, frees a place.
   PERFORM public.af_0027_wake_run_freed(OLD.task_id, OLD.agent_id, OLD.worker_id);
  WHEN 'workers_wake', 'workers_wake_insert', 'agents_wake', 'agents_wake_insert' THEN
   PERFORM public.af_0023_wake_selecting(TG_TABLE_NAME);
  WHEN 'execution_policies_wake' THEN
   PERFORM public.af_0023_wake_selecting('policy', NEW.project_id);
  WHEN 'projects_wake' THEN
   PERFORM public.af_0023_wake_selecting('project', NEW.id);
 END CASE;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER gpu_leases_wake AFTER UPDATE OF released_at ON gpu_leases FOR EACH ROW
 WHEN (OLD.released_at IS NULL AND NEW.released_at IS NOT NULL)
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON gpu_leases TO af_control;
