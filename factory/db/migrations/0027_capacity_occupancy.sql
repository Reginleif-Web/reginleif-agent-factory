-- Hand-written (database.md "Capacity claims", "Occupancy"). A limit counts exactly what occupies the resource now: the live runs, for every scope, and a claim
-- only for the gap between a routing decision and the run that takes it over. Three changes make three defects of one class impossible:
--  1. a claim ends with the run that took it over (below), and the load counts a claim only until a run of its task exists since it was made
--     (db/repo/capacity-claims.ts `load`): a task that waits for a reviewer or a settler holds nothing of its finished implementer's, and a run that is still
--     live after its task left a holding status (a cancel not confirmed yet, a block) counts for the agent, the project and the project's agent too;
--  2. the end of a run wakes the waiters of every scope the run was counted in (0023 woke only for a machine with a limit and for the exclusive adapter);
--  3. the wait row and the claim row of a task are taken in one order, the wait row first: by one trigger on the task row and by the reviewer's placement.

-- 3. One trigger on the task row ends the wait and releases the claim. 0026 had a trigger of its own for the wait, and AFTER triggers of one event run in
-- name order, so a status write took the wait row first and the claim second, while the placement of a reviewer took the claim first (40P01).
DROP TRIGGER tasks_end_capacity_wait ON tasks;
--> statement-breakpoint
DROP FUNCTION af_0026_task_end_capacity_wait();
--> statement-breakpoint
DROP TRIGGER tasks_release_capacity ON tasks;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION af_0022_task_release_claims() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 -- The wait row first, the claim after: the one order of every writer of the two tables (RequestReview takes them in it too).
 DELETE FROM public.capacity_waits WHERE task_id = NEW.id;
 IF NEW.deleted_at IS NOT NULL OR NEW.status IS NULL OR NEW.status NOT IN ('PLANNING','ASSIGNED','RUNNING','VERIFYING') THEN
  UPDATE public.capacity_claims
     SET released_at = now(), release_reason = CASE WHEN NEW.deleted_at IS NOT NULL THEN 'task_deleted' ELSE 'task_left_' || lower(coalesce(NEW.status, 'unknown')) END
   WHERE task_id = NEW.id AND released_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER tasks_release_capacity AFTER UPDATE OF status, deleted_at ON tasks FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
 EXECUTE FUNCTION af_0022_task_release_claims();
--> statement-breakpoint

-- 2. What the end of a run frees: the waiters of its task's project (the project limit and `maxTasksPerAgent` count there), and the waiters of every project when
-- the run was on a limited agent or machine or an exclusive adapter (the agent's and the machine's limits and the exclusive adapter count over all projects).
CREATE FUNCTION af_0027_wake_run_freed(p_task uuid, p_agent uuid, p_worker uuid) RETURNS void
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE p_project uuid;
BEGIN
 SELECT t.project_id INTO p_project FROM public.tasks t WHERE t.id = p_task;
 IF p_project IS NOT NULL THEN PERFORM public.af_0023_wake_selecting('capacity', p_project, p_task); END IF;
 IF EXISTS (SELECT 1 FROM public.agents a WHERE a.id = p_agent AND (a.concurrency_limit IS NOT NULL OR a.adapter_type IN ('codex')))
    OR EXISTS (SELECT 1 FROM public.workers w WHERE w.id = p_worker AND w.concurrency_limit IS NOT NULL) THEN
  PERFORM public.af_0023_wake_selecting('capacity', NULL, p_task);
 END IF;
END $$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0027_wake_run_freed(uuid,uuid,uuid) FROM PUBLIC;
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

-- 1. A claim covers the gap between a decision and its run. A run made after the claim takes the place over, and when it ends (or is recorded as ended) the
-- claim has nothing left to cover, in whatever status the task is: a task in VERIFYING that waits for a reviewer holds no place of the implementer's run.
-- The run's own wake is task_runs_wake_capacity (an update); a run recorded as ended at its insert frees the place with no update, so the insert wakes too.
CREATE FUNCTION af_0027_run_ended() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 UPDATE public.capacity_claims SET released_at = now(), release_reason = 'run_ended'
  WHERE task_id = NEW.task_id AND released_at IS NULL AND created_at <= NEW.created_at;
 IF TG_OP = 'INSERT' THEN PERFORM public.af_0027_wake_run_freed(NEW.task_id, NEW.agent_id, NEW.worker_id); END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- The run statuses that occupy a machine (OCCUPYING_RUN_STATUSES of db/repo/capacity-claims.ts).
CREATE TRIGGER task_runs_end_claim AFTER UPDATE OF status ON task_runs FOR EACH ROW
 WHEN (OLD.status IN ('created','starting','running','cancelling') AND COALESCE(NEW.status,'') NOT IN ('created','starting','running','cancelling'))
 EXECUTE FUNCTION af_0027_run_ended();
--> statement-breakpoint
CREATE TRIGGER task_runs_end_claim_insert AFTER INSERT ON task_runs FOR EACH ROW
 WHEN (COALESCE(NEW.status,'') NOT IN ('created','starting','running','cancelling'))
 EXECUTE FUNCTION af_0027_run_ended();
--> statement-breakpoint

-- Claims that exist when this migration runs. The backfill of 0022 made its claims now, after the runs they stand for: dated at their run, so the run covers them.
-- Then every live claim whose run has ended since is over (the trigger above ends it from now on).
UPDATE capacity_claims c SET created_at = LEAST(c.created_at, (SELECT max(r.created_at) FROM task_runs r WHERE r.task_id = c.task_id))
 WHERE c.decision_key LIKE 'backfill:%' AND c.released_at IS NULL AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = c.task_id);
--> statement-breakpoint
UPDATE capacity_claims c SET released_at = now(), release_reason = 'run_ended'
 WHERE c.released_at IS NULL
   AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = c.task_id AND r.created_at >= c.created_at AND COALESCE(r.status,'') NOT IN ('created','starting','running','cancelling'));
