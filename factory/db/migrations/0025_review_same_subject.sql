ALTER TABLE "task_approvals" ADD COLUMN "review_id" uuid;--> statement-breakpoint
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_review_id_task_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."task_reviews"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_review" CHECK ("task_approvals"."decision" IS DISTINCT FROM 'accept' OR "task_approvals"."review_id" IS NOT NULL);--> statement-breakpoint
-- Hand-written: review-same-subject (testing.md; database.md "One rule for every review a decision relies on"). The rows that hold a task_reviews id
-- are task_approvals.review_id (the acceptance) and review_finding_outcomes.review_id (an answer to a review, the settling of a round). Each is
-- refused when the review is of another task, has a verdict that does not support it, or is authored by the subject's own agent or provider.
-- The acceptance row holds the review's id, never a copy of its verdict; an `accept` without one is refused by task_approvals_review.
CREATE FUNCTION af_0025_approval_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE review task_reviews%ROWTYPE;
BEGIN
 IF NEW.review_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO review FROM task_reviews WHERE id = NEW.review_id;
 IF review.task_id IS DISTINCT FROM NEW.task_id THEN
  RAISE EXCEPTION 'a decision must rely on a review of the same task';
 END IF;
 IF review.verdict IS DISTINCT FROM 'pass' THEN
  RAISE EXCEPTION 'a decision must rely on a review with verdict pass';
 END IF;
 IF EXISTS (SELECT 1 FROM task_runs r JOIN agents a ON a.id = r.agent_id JOIN agents reviewer ON reviewer.id = review.reviewer_id
            WHERE r.task_id = review.task_id AND r.role = 'implementer' AND (r.agent_id = review.reviewer_id OR a.provider IS NOT DISTINCT FROM reviewer.provider)) THEN
  RAISE EXCEPTION 'the review a decision relies on must be independent of the implementer';
 END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER task_approvals_review BEFORE INSERT ON task_approvals FOR EACH ROW EXECUTE FUNCTION af_0025_approval_review();--> statement-breakpoint
CREATE FUNCTION af_0025_outcome_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE review task_reviews%ROWTYPE; run task_runs%ROWTYPE;
BEGIN
 IF NEW.review_id IS NULL OR NEW.run_id IS NULL THEN RETURN NEW; END IF;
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
END $$;--> statement-breakpoint
CREATE TRIGGER review_finding_outcomes_review BEFORE INSERT ON review_finding_outcomes FOR EACH ROW EXECUTE FUNCTION af_0025_outcome_review();