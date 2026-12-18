CREATE TABLE "capacity_waits" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Hand-written from here (database.md "Capacity claims", temporal.md "Wake-ups"). The reviewer of a task in VERIFYING and the settler of a dispute
-- in RUNNING are not routed by SelectAgent: RequestReview claims their place in one transaction under the routing lock, like a routing, and when
-- no eligible reviewer fits the limits the task waits. A task in VERIFYING or RUNNING is no waiter to a trigger of 0023 (ASSIGNED and PLANNING are),
-- so the wait is this row; a release of capacity wakes the tasks that have one, with the others. The row is written by RequestReview before its
-- last check and deleted by the claim that ends the wait; a task that leaves its status ends the wait too (the trigger below), so a row is never
-- left to wake a task that does not wait.
CREATE OR REPLACE FUNCTION af_0023_wake_selecting(p_cause text, p_project uuid DEFAULT NULL, p_except uuid DEFAULT NULL) RETURNS void
 LANGUAGE sql SET search_path = pg_catalog, public AS $$
 INSERT INTO public.outbox_events(id,kind,task_id,payload,state,attempts)
 SELECT md5('af_0023:wake:' || pg_current_xact_id()::text || ':' || t.id::text)::uuid, 'wake', t.id, jsonb_build_object('cause',p_cause), 'pending', 0
 FROM public.tasks t
 WHERE (t.status IN ('ASSIGNED','PLANNING')
        OR (t.status IN ('VERIFYING','RUNNING') AND EXISTS (SELECT 1 FROM public.capacity_waits w WHERE w.task_id = t.id)))
   AND t.deleted_at IS NULL
   AND (p_project IS NULL OR t.project_id = p_project) AND t.id IS DISTINCT FROM p_except
 ON CONFLICT (id) DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION af_0026_task_end_capacity_wait() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 DELETE FROM public.capacity_waits WHERE task_id = NEW.id;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION af_0026_task_end_capacity_wait() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER tasks_end_capacity_wait AFTER UPDATE OF status, deleted_at ON tasks FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
 EXECUTE FUNCTION af_0026_task_end_capacity_wait();
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON capacity_waits TO af_control;
