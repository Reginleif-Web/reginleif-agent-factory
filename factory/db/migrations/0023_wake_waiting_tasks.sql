-- Hand-written: the `wake` outbox rows of the waiting tasks (temporal.md "Wake-ups", database.md "Wake rows").
-- A task parks in WAITING_DEPENDENCIES, and in ASSIGNED / PLANNING after NoEligibleAgent, until the `wake` Signal; the outbox relay could
-- deliver a `wake` row but nothing wrote one, so a dependent never started after its dependency was ACCEPTED and a task parked on a full
-- limit never retried. Every change that can end such a wait is a write to one of the tables below, so the row is written by a trigger on
-- that write, in the same transaction: no caller can make the change and forget the wake, and a rolled-back change leaves no row.
--   dependents:  tasks.status reaches a final state; a dependency edge is removed (the dependents in READY / WAITING_DEPENDENCIES)
--   capacity:    a capacity claim is released (0022: by the task leaving PLANNING / ASSIGNED / RUNNING / VERIFYING, by its deletion, or replaced by
--                the task's next decision): the waiters of the claim's project, and every project when the claim was on a limited agent or machine
--                or an exclusive adapter; a run leaves created / starting / running / cancelling on a machine that has a concurrency limit or runs
--                an exclusive adapter, and no claim of its task covers it (a reviewer's run: the load counts it on its own)
--   machines:    a machine is added online, comes back online, or changes capabilities / platform / concurrency limit while online
--   agents:      an enabled agent is added, enabled or restored, or changes adapter / provider / capabilities / concurrency limit; its
--                usage-limit gate is lifted or its reset time moves earlier
--   policy:      a new execution policy version (the project's own, or the global one: every project)
--   project:     the project gets its repository
-- Routing rules only rank the agents that pass the filters, never admit one, so they are no cause; an `allow_agent` decision reaches the
-- workflow as an Update and wakes it that way. A gate whose reset time has passed is a change of no table: af_0023_settle_expired_gates()
-- lifts it (the Control Worker calls it on a timer), and that write is a cause like any other.
-- One row per task and transaction: the id is derived from the transaction and the task, so several causes of one transaction, or a repeat of
-- one, write one row. Delivery is the relay's (at least once, a Signal that finds nothing to do is harmless).
CREATE FUNCTION af_0023_wake_task(p_task uuid, p_payload jsonb) RETURNS void
 LANGUAGE sql SET search_path = pg_catalog, public AS $$
 INSERT INTO public.outbox_events(id,kind,task_id,payload,state,attempts)
 SELECT md5('af_0023:wake:' || pg_current_xact_id()::text || ':' || t.id::text)::uuid, 'wake', t.id, p_payload, 'pending', 0
 FROM public.tasks t
 WHERE t.id = p_task AND t.status IN ('READY','WAITING_DEPENDENCIES')
 ON CONFLICT (id) DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION af_0023_wake_dependents(p_dependency uuid) RETURNS void
 LANGUAGE sql SET search_path = pg_catalog, public AS $$
 INSERT INTO public.outbox_events(id,kind,task_id,payload,state,attempts)
 SELECT md5('af_0023:wake:' || pg_current_xact_id()::text || ':' || t.id::text)::uuid, 'wake', t.id,
        jsonb_build_object('cause','dependency','task_id',p_dependency), 'pending', 0
 FROM public.task_dependencies d JOIN public.tasks t ON t.id = d.task_id
 WHERE d.depends_on_task_id = p_dependency AND d.removed_at IS NULL AND t.status IN ('READY','WAITING_DEPENDENCIES')
 ON CONFLICT (id) DO NOTHING;
$$;
--> statement-breakpoint
-- The tasks that wait for an agent: ASSIGNED (before or after NoEligibleAgent) and PLANNING (the planner's selection). `p_project` NULL: every project.
CREATE FUNCTION af_0023_wake_selecting(p_cause text, p_project uuid DEFAULT NULL, p_except uuid DEFAULT NULL) RETURNS void
 LANGUAGE sql SET search_path = pg_catalog, public AS $$
 INSERT INTO public.outbox_events(id,kind,task_id,payload,state,attempts)
 SELECT md5('af_0023:wake:' || pg_current_xact_id()::text || ':' || t.id::text)::uuid, 'wake', t.id, jsonb_build_object('cause',p_cause), 'pending', 0
 FROM public.tasks t
 WHERE t.status IN ('ASSIGNED','PLANNING') AND t.deleted_at IS NULL
   AND (p_project IS NULL OR t.project_id = p_project) AND t.id IS DISTINCT FROM p_except
 ON CONFLICT (id) DO NOTHING;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0023_wake_task(uuid,jsonb), af_0023_wake_dependents(uuid), af_0023_wake_selecting(text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION af_0023_wake_on_change() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 CASE TG_NAME
  WHEN 'tasks_wake_dependents' THEN
   PERFORM public.af_0023_wake_dependents(NEW.id);
  WHEN 'capacity_claims_wake' THEN
   -- The project limit and `maxTasksPerAgent` are counted per project; the agent's and the machine's limits and the exclusive adapter over all of them
   -- (RoutingLoad of control/routing.ts). A claim on an unlimited agent and machine and no exclusive adapter frees nothing outside its project.
   IF NEW.project_id IS NOT NULL THEN PERFORM public.af_0023_wake_selecting('capacity', NEW.project_id, NEW.task_id); END IF;
   IF NEW.exclusive_key IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.agents a WHERE a.id = NEW.agent_id AND a.concurrency_limit IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.workers w WHERE w.id = NEW.worker_id AND w.concurrency_limit IS NOT NULL) THEN
    PERFORM public.af_0023_wake_selecting('capacity', NULL, NEW.task_id);
   END IF;
  WHEN 'task_dependencies_wake' THEN
   PERFORM public.af_0023_wake_task(NEW.task_id, jsonb_build_object('cause','dependency_removed','task_id',NEW.depends_on_task_id));
  WHEN 'task_runs_wake_capacity' THEN
   -- A run is load only where no live claim of its task is on the same machine (db/repo/capacity-claims.ts `load`), and only a machine with a
   -- limit, or an exclusive adapter (adapters/machine-exclusive.ts), has a slot a run could free.
   IF NOT EXISTS (SELECT 1 FROM public.capacity_claims c WHERE c.task_id = OLD.task_id AND c.released_at IS NULL AND c.worker_id = OLD.worker_id)
      AND (EXISTS (SELECT 1 FROM public.workers w WHERE w.id = OLD.worker_id AND w.concurrency_limit IS NOT NULL)
           OR EXISTS (SELECT 1 FROM public.agents a WHERE a.id = OLD.agent_id AND a.adapter_type IN ('codex'))) THEN
    PERFORM public.af_0023_wake_selecting('capacity');
   END IF;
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
REVOKE EXECUTE ON FUNCTION af_0023_wake_on_change() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER tasks_wake_dependents AFTER UPDATE OF status ON tasks FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('ACCEPTED','REJECTED','CANCELLED','FAILED'))
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
-- Every end of a claim (migration 0022) passes through `released_at`: the status trigger of `tasks` and the routing's own release write it.
CREATE TRIGGER capacity_claims_wake AFTER UPDATE OF released_at ON capacity_claims FOR EACH ROW
 WHEN (OLD.released_at IS NULL AND NEW.released_at IS NOT NULL)
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER task_dependencies_wake AFTER UPDATE OF removed_at ON task_dependencies FOR EACH ROW
 WHEN (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL)
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
-- The run statuses that occupy a machine (OCCUPYING_RUN_STATUSES of db/repo/capacity-claims.ts).
CREATE TRIGGER task_runs_wake_capacity AFTER UPDATE OF status, worker_id ON task_runs FOR EACH ROW
 WHEN (OLD.status IN ('created','starting','running','cancelling')
       AND (COALESCE(NEW.status,'') NOT IN ('created','starting','running','cancelling') OR NEW.worker_id IS DISTINCT FROM OLD.worker_id))
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER workers_wake_insert AFTER INSERT ON workers FOR EACH ROW WHEN (NEW.status = 'online')
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER workers_wake AFTER UPDATE OF status, capabilities, platform, concurrency_limit ON workers FOR EACH ROW
 WHEN (NEW.status = 'online' AND (OLD.status IS DISTINCT FROM 'online' OR NEW.capabilities IS DISTINCT FROM OLD.capabilities
       OR NEW.platform IS DISTINCT FROM OLD.platform OR NEW.concurrency_limit IS DISTINCT FROM OLD.concurrency_limit))
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER agents_wake_insert AFTER INSERT ON agents FOR EACH ROW WHEN (NEW.enabled IS TRUE AND NEW.deleted_at IS NULL)
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
-- The gate (routing.ts `gateBlocked`): `gateBlocked` true is a gate; `gateResetAt` (ISO 8601, UTC, so text order is time order) its end. A gate
-- that is set, or moves later, makes the agent less available and wakes nobody; one that is lifted or ends earlier can admit it.
CREATE TRIGGER agents_wake AFTER UPDATE OF enabled, capabilities, concurrency_limit, adapter_type, provider, configuration, deleted_at ON agents FOR EACH ROW
 WHEN (NEW.enabled IS TRUE AND NEW.deleted_at IS NULL AND (
       OLD.enabled IS DISTINCT FROM TRUE OR OLD.deleted_at IS NOT NULL
       OR NEW.capabilities IS DISTINCT FROM OLD.capabilities OR NEW.concurrency_limit IS DISTINCT FROM OLD.concurrency_limit
       OR NEW.adapter_type IS DISTINCT FROM OLD.adapter_type OR NEW.provider IS DISTINCT FROM OLD.provider
       OR (OLD.configuration->>'gateBlocked' = 'true' AND (
             NEW.configuration->>'gateBlocked' IS DISTINCT FROM 'true'
             OR (OLD.configuration->>'gateResetAt' IS NOT NULL AND NEW.configuration->>'gateResetAt' IS NOT NULL
                 AND (NEW.configuration->>'gateResetAt') COLLATE "C" < (OLD.configuration->>'gateResetAt') COLLATE "C")))))
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER execution_policies_wake AFTER INSERT ON execution_policies FOR EACH ROW
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
CREATE TRIGGER projects_wake AFTER UPDATE OF repository_url ON projects FOR EACH ROW
 WHEN (OLD.repository_url IS NULL AND NEW.repository_url IS NOT NULL)
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
-- The time-based cause. Only a gate with a reset time that reads as a time is lifted; one without, or that does not parse, stays (the router
-- reads both as blocked too), and the other keys of `configuration` are kept.
CREATE FUNCTION af_0023_gate_expired(cfg jsonb) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
 IF jsonb_typeof(cfg) IS DISTINCT FROM 'object' OR cfg->>'gateBlocked' IS DISTINCT FROM 'true' OR cfg->>'gateResetAt' IS NULL THEN RETURN false; END IF;
 RETURN (cfg->>'gateResetAt')::timestamptz <= now();
EXCEPTION WHEN others THEN
 RETURN false;
END $$;
--> statement-breakpoint
CREATE FUNCTION af_0023_settle_expired_gates() RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE lifted integer;
BEGIN
 UPDATE public.agents SET configuration = (configuration - 'gateResetAt') || jsonb_build_object('gateBlocked', false), updated_at = now(), row_version = row_version + 1
  WHERE public.af_0023_gate_expired(configuration);
 GET DIAGNOSTICS lifted = ROW_COUNT;
 RETURN lifted;
END $$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0023_gate_expired(jsonb), af_0023_settle_expired_gates() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION af_0023_settle_expired_gates() TO af_control;
