ALTER TABLE "capacity_claims" ADD COLUMN "reserved_tokens" double precision;--> statement-breakpoint
ALTER TABLE "capacity_claims" ADD COLUMN "reserved_cost" double precision;--> statement-breakpoint
-- A claim that is live when this migration runs stands for a run granted its allowance before reservations existed: the allowance is in its routing decision
-- (the `agent_routed` event under the claim's decision key), so the run is reserved from now on like any later one.
UPDATE "capacity_claims" c SET
 "reserved_tokens" = (e.payload #>> '{allowance,tokens}')::double precision,
 "reserved_cost" = (e.payload #>> '{allowance,cost}')::double precision
FROM "task_events" e
WHERE c.released_at IS NULL AND e.task_id = c.task_id AND e.dedupe_key = c.decision_key AND jsonb_typeof(e.payload -> 'allowance') = 'object';
