-- Hand-written. Two classes of defect that 0027 and 0029 closed at one site and left open at another.
--  1. One definition of "a run has ended" (db/run-statuses.ts; RecordRun sets finished_at by it; temporal.md "Run rows"): finished, failed, died, cancelled.
--     `unclear` is not an end (the run ended and the worker cannot tell how; a later inspection settles it), so the run still occupies its machine, agent and
--     project and its claim and budget reservation stay. 0023 and 0027 named created / starting / running / cancelling as the occupying list, so running ->
--     unclear released the claim and its reservation and woke the waiters while the load (now) counts the run. The triggers below take the end list, so a
--     claim is released and the waiters are woken when the run is recorded as ended, from `unclear` too. A claim 0027 released at a move to `unclear` is not
--     reopened: its run is counted by the load, and the reservation of such a run is taken afresh by the next routing.
--  2. The review evidence is checked at every move into the gated state, whatever the previous state: 0029 guarded AWAITING_APPROVAL only from VERIFYING, so
--     VERIFYING -> PAUSED -> AWAITING_APPROVAL (a resume, states.ts) went unchecked. The guard function is unchanged; only the trigger condition widens.
DROP TRIGGER task_runs_end_claim ON task_runs;
--> statement-breakpoint
DROP TRIGGER task_runs_end_claim_insert ON task_runs;
--> statement-breakpoint
DROP TRIGGER task_runs_wake_capacity ON task_runs;
--> statement-breakpoint
-- The end list of ENDED_RUN_STATUSES (db/run-statuses.ts).
CREATE TRIGGER task_runs_end_claim AFTER UPDATE OF status ON task_runs FOR EACH ROW
 WHEN (COALESCE(OLD.status,'') NOT IN ('finished','failed','died','cancelled') AND NEW.status IN ('finished','failed','died','cancelled'))
 EXECUTE FUNCTION af_0027_run_ended();
--> statement-breakpoint
CREATE TRIGGER task_runs_end_claim_insert AFTER INSERT ON task_runs FOR EACH ROW
 WHEN (NEW.status IN ('finished','failed','died','cancelled'))
 EXECUTE FUNCTION af_0027_run_ended();
--> statement-breakpoint
-- A run that has not ended is load in every scope: its end, or its move to another machine, frees a place.
CREATE TRIGGER task_runs_wake_capacity AFTER UPDATE OF status, worker_id ON task_runs FOR EACH ROW
 WHEN (COALESCE(OLD.status,'') NOT IN ('finished','failed','died','cancelled')
       AND (NEW.status IN ('finished','failed','died','cancelled') OR NEW.worker_id IS DISTINCT FROM OLD.worker_id))
 EXECUTE FUNCTION af_0023_wake_on_change();
--> statement-breakpoint
DROP TRIGGER tasks_review_evidence ON tasks;
--> statement-breakpoint
CREATE TRIGGER tasks_review_evidence BEFORE UPDATE OF status ON tasks FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('ACCEPTED','AWAITING_APPROVAL'))
 EXECUTE FUNCTION af_0029_review_evidence();
