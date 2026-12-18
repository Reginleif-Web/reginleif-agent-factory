-- Hand-written: a state change that needs a review is refused by the database at the write that makes it, on the evidence that is current
-- (database.md "One rule for every review a decision relies on"; architecture.md: VERIFYING -> AWAITING_APPROVAL "checks and review pass",
-- AWAITING_APPROVAL -> ACCEPTED "owner's ACCEPT"). 0025 guarded the rows that hold a review id; it protected nothing on the production path:
-- no code wrote an acceptance row, the trigger took any older passing review of the task, and an outcome with no run skipped every check.
-- 1. af_0028_latest_review(task): the review of the task's latest round (round, then insert time). The one definition: the production
--    acceptance write takes the review it relies on from it, and the guards below judge against it.
-- 2. af_0028_review_gap(task, review): why a review does not support a decision of the task (NULL when it does): of the same task, verdict
--    pass, a review of the work (not the settling of a dispute), independent of every implementer run, and the latest of the task.
-- 3. task_approvals_review (0025) now calls it, so an older passing review no longer supports an acceptance after a later round.
-- 4. tasks_review_evidence: a task moves to ACCEPTED only while its newest `accept` row names a review that still passes the check, and
--    from VERIFYING to AWAITING_APPROVAL only while the latest review of the task passes it.
-- 5. review_finding_outcomes_review (0025) refuses an outcome that names no review or no run: an outcome is the answer of a run to a review
--    (database.md: `run_id` is the implementer's or the settling reviewer's run), so a NULL is never a case to let through.
CREATE FUNCTION af_0028_latest_review(p_task uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
 SELECT id FROM task_reviews WHERE task_id = p_task ORDER BY coalesce(round, 0) DESC, created_at DESC, id DESC LIMIT 1
$$;--> statement-breakpoint
CREATE FUNCTION af_0028_review_gap(p_task uuid, p_review uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE review task_reviews%ROWTYPE;
BEGIN
 IF p_review IS NULL THEN RETURN 'a decision must rely on a review of the task'; END IF;
 SELECT * INTO review FROM task_reviews WHERE id = p_review;
 IF review.task_id IS DISTINCT FROM p_task THEN RETURN 'a decision must rely on a review of the same task'; END IF;
 IF review.verdict IS DISTINCT FROM 'pass' THEN RETURN 'a decision must rely on a review with verdict pass'; END IF;
 IF review.disputes_review_id IS NOT NULL THEN RETURN 'the settling of a dispute is not the review a decision relies on'; END IF;
 IF EXISTS (SELECT 1 FROM task_runs r JOIN agents a ON a.id = r.agent_id JOIN agents reviewer ON reviewer.id = review.reviewer_id
            WHERE r.task_id = review.task_id AND r.role = 'implementer' AND (r.agent_id = review.reviewer_id OR a.provider IS NOT DISTINCT FROM reviewer.provider)) THEN
  RETURN 'the review a decision relies on must be independent of the implementer';
 END IF;
 IF EXISTS (SELECT 1 FROM task_reviews l WHERE l.task_id = review.task_id AND l.id <> review.id
            AND (coalesce(l.round, 0), l.created_at) > (coalesce(review.round, 0), review.created_at)) THEN
  RETURN 'the review a decision relies on must be of the latest round of the task';
 END IF;
 RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION af_0025_approval_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gap text;
BEGIN
 IF NEW.review_id IS NULL THEN RETURN NEW; END IF;
 gap := af_0028_review_gap(NEW.task_id, NEW.review_id);
 IF gap IS NOT NULL THEN RAISE EXCEPTION '%', gap; END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION af_0028_review_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE approval task_approvals%ROWTYPE; gap text;
BEGIN
 IF NEW.status = 'ACCEPTED' THEN
  SELECT * INTO approval FROM task_approvals WHERE task_id = NEW.id AND decision = 'accept' ORDER BY created_at DESC, id DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'a task is accepted only with an acceptance row that names the review it relies on'; END IF;
  gap := af_0028_review_gap(NEW.id, approval.review_id);
 ELSE
  gap := af_0028_review_gap(NEW.id, af_0028_latest_review(NEW.id));
 END IF;
 IF gap IS NOT NULL THEN RAISE EXCEPTION '%', gap; END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER tasks_review_evidence BEFORE UPDATE OF status ON tasks FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status AND (NEW.status = 'ACCEPTED' OR (NEW.status = 'AWAITING_APPROVAL' AND OLD.status = 'VERIFYING')))
 EXECUTE FUNCTION af_0028_review_evidence();--> statement-breakpoint
CREATE OR REPLACE FUNCTION af_0025_outcome_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE review task_reviews%ROWTYPE; run task_runs%ROWTYPE;
BEGIN
 IF NEW.review_id IS NULL OR NEW.run_id IS NULL THEN
  RAISE EXCEPTION 'a finding outcome must name the review it answers and the run that answers it';
 END IF;
 SELECT * INTO review FROM task_reviews WHERE id = NEW.review_id;
 SELECT * INTO run FROM task_runs WHERE id = NEW.run_id;
 IF run.task_id IS DISTINCT FROM review.task_id THEN
  RAISE EXCEPTION 'a finding outcome must rely on a review of the same task';
 END IF;
 IF review.verdict = 'pass' THEN
  RAISE EXCEPTION 'a review with verdict pass has no finding to answer';
 END IF;
 IF NEW.outcome IN ('confirmed', 'dismissed') THEN
  IF run.role IS DISTINCT FROM 'reviewer' OR run.id IS NOT DISTINCT FROM review.run_id
     OR NOT EXISTS (SELECT 1 FROM task_reviews s WHERE s.disputes_review_id = review.id AND s.run_id = run.id AND s.task_id = review.task_id) THEN
   RAISE EXCEPTION 'a settling outcome must come from the settling review run of that review';
  END IF;
 ELSIF run.role IS DISTINCT FROM 'implementer' THEN
  RAISE EXCEPTION 'an answer to a finding must come from an implementer run';
 END IF;
 RETURN NEW;
END $$;
