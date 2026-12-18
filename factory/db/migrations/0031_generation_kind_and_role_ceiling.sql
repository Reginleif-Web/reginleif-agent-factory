ALTER TABLE "task_approvals" DROP CONSTRAINT "task_approvals_review";--> statement-breakpoint
ALTER TABLE "task_runs" DROP CONSTRAINT "task_runs_role";--> statement-breakpoint
ALTER TABLE "execution_policies" ADD COLUMN "egress_providers" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "kind" text DEFAULT 'code' NOT NULL;--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_role" CHECK ("task_runs"."role" IN ('planner','implementer','generator','tester','reviewer','chief_engineer'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_kind" CHECK ("tasks"."kind" IN ('code','generation'));--> statement-breakpoint
-- Hand-written from here (database.md "Task kind", "Run roles and independence", "Policies, limits and budgets").
-- 1. The kind of a task is fixed when the task is made: a task that changed kind would change which evidence its acceptance needs.
CREATE FUNCTION af_0031_task_kind_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'the kind of a task never changes (task %)', OLD.id;
END $$;--> statement-breakpoint
CREATE TRIGGER tasks_kind_fixed BEFORE UPDATE OF kind ON tasks FOR EACH ROW WHEN (OLD.kind IS DISTINCT FROM NEW.kind) EXECUTE FUNCTION af_0031_task_kind_fixed();--> statement-breakpoint
-- 2. The role ceiling: a run takes a role that writes into a working copy (`implementer`) or makes files and texts (`generator`) only for an agent that may. An agent
-- states its roles in `capabilities.roles` (agent-adapters.md getCapabilities); an agent whose capabilities state none is one registered before roles were
-- recorded, and keeps working as before. The provider is no part of the rule: a Codex agent is of provider `openai`, and the model APIs declare their roles
-- (without `implementer`) when they are registered, so the data of the agent is the ceiling (owner's decision: OpenAI and LM Studio never implement code).
CREATE FUNCTION af_0031_run_role_ceiling() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE agent agents%ROWTYPE; roles jsonb;
BEGIN
 IF NEW.role NOT IN ('implementer','generator') OR NEW.agent_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO agent FROM agents WHERE id = NEW.agent_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 roles := agent.capabilities -> 'roles';
 IF jsonb_typeof(roles) = 'array' AND NOT (roles ? NEW.role) THEN
  RAISE EXCEPTION 'agent % does not state the role % in its capabilities', agent.id, NEW.role;
 END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER task_runs_role_ceiling BEFORE INSERT OR UPDATE OF role, agent_id ON task_runs FOR EACH ROW EXECUTE FUNCTION af_0031_run_role_ceiling();--> statement-breakpoint
-- 3. The review evidence of 0025 and 0029 is the evidence of a task that changes code. A generation task makes files or text for the owner: no review, and only the
-- owner accepts it, never a policy (database.md "Task kind"). Code tasks are judged exactly as before.
--  a. The CHECK task_approvals_review (an `accept` names a review) read only its own row, which cannot know the task's kind: the trigger takes it over, with the
--     same name in its message.
CREATE OR REPLACE FUNCTION af_0025_approval_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gap text; task_kind text;
BEGIN
 IF NEW.decision = 'accept' THEN
  SELECT kind INTO task_kind FROM tasks WHERE id = NEW.task_id;
  IF task_kind = 'generation' THEN
   IF NEW.approval_type IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION 'a generation task is accepted only by the owner, never by a policy';
   END IF;
  ELSIF NEW.review_id IS NULL THEN
   RAISE EXCEPTION 'task_approvals_review: an accept must rely on a review of the task';
  END IF;
 END IF;
 IF NEW.review_id IS NULL THEN RETURN NEW; END IF;
 gap := af_0029_review_gap(NEW.task_id, NEW.review_id);
 IF gap IS NOT NULL THEN RAISE EXCEPTION '%', gap; END IF;
 RETURN NEW;
END $$;--> statement-breakpoint
--  b. A generation task relies on no review: no review is no gap. A review that is named is still judged.
CREATE OR REPLACE FUNCTION af_0029_review_gap(p_task uuid, p_review uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE review task_reviews%ROWTYPE;
BEGIN
 IF p_review IS NULL THEN
  IF EXISTS (SELECT 1 FROM tasks WHERE id = p_task AND kind = 'generation') THEN RETURN NULL; END IF;
  RETURN 'a decision must rely on a review of the task';
 END IF;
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
--  c. The move of the task: a generation task reaches AWAITING_APPROVAL on its checks alone and ACCEPTED on the newest `accept` row, which must be the owner's (manual).
CREATE OR REPLACE FUNCTION af_0029_review_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE approval task_approvals%ROWTYPE; gap text;
BEGIN
 IF NEW.kind = 'generation' THEN
  IF NEW.status = 'ACCEPTED' THEN
   SELECT * INTO approval FROM task_approvals WHERE task_id = NEW.id AND decision = 'accept' ORDER BY created_at DESC, id DESC LIMIT 1;
   IF NOT FOUND THEN RAISE EXCEPTION 'a generation task is accepted only with the acceptance row of the owner'; END IF;
   IF approval.approval_type IS DISTINCT FROM 'manual' THEN RAISE EXCEPTION 'a generation task is accepted only by the owner, never by a policy'; END IF;
  END IF;
  RETURN NEW;
 END IF;
 IF NEW.status = 'ACCEPTED' THEN
  SELECT * INTO approval FROM task_approvals WHERE task_id = NEW.id AND decision = 'accept' ORDER BY created_at DESC, id DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'a task is accepted only with an acceptance row that names the review it relies on'; END IF;
  gap := af_0029_review_gap(NEW.id, approval.review_id);
 ELSE
  gap := af_0029_review_gap(NEW.id, af_0029_latest_review(NEW.id));
 END IF;
 IF gap IS NOT NULL THEN RAISE EXCEPTION '%', gap; END IF;
 RETURN NEW;
END $$;
