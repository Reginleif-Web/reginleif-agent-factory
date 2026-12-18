CREATE TABLE "capacity_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"decision_key" text NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid,
	"agent_id" uuid NOT NULL,
	"worker_id" uuid NOT NULL,
	"exclusive_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"release_reason" text
);
--> statement-breakpoint
ALTER TABLE "capacity_claims" ADD CONSTRAINT "capacity_claims_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capacity_claims" ADD CONSTRAINT "capacity_claims_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "capacity_claims_live_task" ON "capacity_claims" USING btree ("task_id") WHERE "capacity_claims"."released_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "capacity_claims_live_exclusive" ON "capacity_claims" USING btree ("exclusive_key") WHERE "capacity_claims"."released_at" IS NULL AND "capacity_claims"."exclusive_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "capacity_claims_live" ON "capacity_claims" USING btree ("project_id","agent_id","worker_id") WHERE "capacity_claims"."released_at" IS NULL;
--> statement-breakpoint
-- Hand-written from here (database.md "Capacity claims"). A task holds capacity while it is PLANNING, ASSIGNED, RUNNING or VERIFYING (the states in
-- which it holds an agent); the routing activity (SelectAgent) writes the claim in the transaction of its decision, under the routing lock. The
-- claim is released by the task leaving those states, so no caller can end, cancel, block or delete a task and forget its capacity: the release is a
-- trigger on the task row, in the same transaction as the status write. SECURITY DEFINER because the role that writes the status owns no right on
-- the claims. Idempotent: only live claims are touched.
CREATE OR REPLACE FUNCTION af_0022_task_release_claims() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 UPDATE public.capacity_claims
    SET released_at = now(), release_reason = CASE WHEN NEW.deleted_at IS NOT NULL THEN 'task_deleted' ELSE 'task_left_' || lower(coalesce(NEW.status, 'unknown')) END
  WHERE task_id = NEW.id AND released_at IS NULL;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER tasks_release_capacity AFTER UPDATE OF status, deleted_at ON tasks FOR EACH ROW
 WHEN ((OLD.status IS DISTINCT FROM NEW.status OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
       AND (NEW.deleted_at IS NOT NULL OR NEW.status IS NULL OR NEW.status NOT IN ('PLANNING','ASSIGNED','RUNNING','VERIFYING')))
 EXECUTE FUNCTION af_0022_task_release_claims();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON capacity_claims TO af_control;
--> statement-breakpoint
-- Tasks that hold an agent when this migration runs keep their place: one claim each, on the machine of the task's newest run (a task with no
-- run row has no machine to name and is left out; it is claimed afresh by its next routing). The exclusive key of a Codex agent is the adapter
-- type 'codex' of F/adapters/machine-exclusive.ts. A conflict (two tasks claiming one exclusive machine) leaves the later one out.
INSERT INTO capacity_claims (id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key)
SELECT DISTINCT ON (t.id) gen_random_uuid(), 'backfill:' || t.id, t.id, t.project_id, t.assigned_agent_id, r.worker_id,
       CASE WHEN a.adapter_type = 'codex' THEN 'codex@' || r.worker_id END
  FROM tasks t
  JOIN agents a ON a.id = t.assigned_agent_id
  JOIN task_runs r ON r.task_id = t.id AND r.worker_id IS NOT NULL
 WHERE t.status IN ('PLANNING','ASSIGNED','RUNNING','VERIFYING') AND t.deleted_at IS NULL
 ORDER BY t.id, r.created_at DESC
ON CONFLICT DO NOTHING;