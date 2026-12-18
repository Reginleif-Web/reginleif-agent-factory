ALTER TABLE "right_answers" ADD COLUMN "scope" text DEFAULT 'exact' NOT NULL;--> statement-breakpoint
ALTER TABLE "right_answers" ADD COLUMN "scope_key" text;--> statement-breakpoint
ALTER TABLE "right_grants" ADD COLUMN "scope" text DEFAULT 'exact' NOT NULL;--> statement-breakpoint
ALTER TABLE "right_grants" ADD COLUMN "scope_key" text;--> statement-breakpoint
ALTER TABLE "right_answers" ADD CONSTRAINT "right_answers_scope" CHECK ("right_answers"."scope" IN ('exact','command','tool') AND (("right_answers"."scope" = 'exact') = ("right_answers"."scope_key" IS NULL)) AND ("right_answers"."scope" = 'exact' OR ("right_answers"."step_kind" = 'chief_engineer' AND "right_answers"."answer" = 'grant')));--> statement-breakpoint
ALTER TABLE "right_grants" ADD CONSTRAINT "right_grants_scope" CHECK ("right_grants"."scope" IN ('exact','command','tool') AND (("right_grants"."scope" = 'exact') = ("right_grants"."scope_key" IS NULL)));
--> statement-breakpoint
-- Hand-written: the width of a grant (governance.md "The width of a grant"). The answer of the chief engineer carries the width the code confirmed,
-- the grant copies it from its answer in the same statement that makes the grant, and the guard refuses a width that does not fit the request.
-- Rows written before this migration read as `exact` (the column default), which is what they always were. Both tables stay immutable: the
-- new columns are not among the ones the content guard lets change.
CREATE OR REPLACE FUNCTION af_0007_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a right_answers; r right_requests; task_status text;
BEGIN
 SELECT * INTO a FROM right_answers WHERE id = NEW.answer_id;
 SELECT * INTO r FROM right_requests WHERE id = NEW.request_id;
 IF a.answer IS DISTINCT FROM 'grant' OR a.request_id IS DISTINCT FROM NEW.request_id OR
    (a.step_kind = 'owner') IS DISTINCT FROM (NEW.clause_id IS NULL) OR
    (a.step_kind = 'owner') IS DISTINCT FROM (NEW.granted_by_run_id IS NULL) OR
    (a.step_kind = 'chief_engineer' AND (NEW.clause_id IS DISTINCT FROM a.clause_id OR NEW.granted_by_run_id IS DISTINCT FROM a.answer_run_id)) OR
    NEW.task_id IS DISTINCT FROM r.task_id OR NEW.session_ref IS DISTINCT FROM r.session_ref OR NEW.participant IS DISTINCT FROM r.participant THEN RAISE EXCEPTION 'grant requires matching grant answer and request'; END IF;
 IF NEW.scope IS DISTINCT FROM a.scope OR NEW.scope_key IS DISTINCT FROM a.scope_key THEN RAISE EXCEPTION 'grant width must follow its answer'; END IF;
 IF NEW.scope = 'tool' AND (r.action IS DISTINCT FROM 'tool' OR NEW.scope_key IS DISTINCT FROM r.target) THEN RAISE EXCEPTION 'tool width must name the requested tool'; END IF;
 IF NEW.scope = 'command' AND (r.action IS DISTINCT FROM 'tool' OR r.target NOT IN ('Bash','PowerShell') OR btrim(NEW.scope_key) = '') THEN RAISE EXCEPTION 'command width is for a shell tool'; END IF;
 -- A concurrent task ending or suspension must either see the new grant or prevent it.
 SELECT status INTO task_status FROM tasks WHERE id = NEW.task_id FOR SHARE;
 IF NEW.ended_at IS NULL AND task_status IN ('ACCEPTED','REJECTED','CANCELLED','FAILED') THEN RAISE EXCEPTION 'grant task has ended'; END IF;
 PERFORM 1 FROM agents agent JOIN task_runs requester ON requester.agent_id = agent.id WHERE requester.id = r.run_id FOR UPDATE OF agent;
 IF EXISTS (SELECT 1 FROM task_runs run JOIN rights_suspensions s ON s.agent_id = run.agent_id AND s.ended_at IS NULL WHERE run.id = r.run_id) THEN RAISE EXCEPTION 'requesting agent suspended'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION af_0007_answer_grant() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r public.right_requests; assignment uuid; confirmation public.confirmations;
BEGIN
 IF NEW.answer IS DISTINCT FROM 'grant' THEN RETURN NEW; END IF;
 SELECT * INTO r FROM public.right_requests WHERE id = NEW.request_id;
 IF NEW.step_kind = 'owner' THEN
  SELECT * INTO confirmation FROM public.confirmations WHERE id::text = NEW.owner_act_ref FOR UPDATE;
  IF confirmation.id IS NULL OR confirmation.actor_id IS NULL OR confirmation.target_id IS DISTINCT FROM r.id OR confirmation.request_hash IS DISTINCT FROM r.request_hash OR confirmation.used_at IS NOT NULL OR confirmation.expires_at IS NULL OR confirmation.expires_at <= now() THEN RAISE EXCEPTION 'invalid owner confirmation'; END IF;
  UPDATE public.confirmations SET used_at = now(), updated_at = now(), row_version = row_version + 1 WHERE id = confirmation.id;
 ELSE
  IF NOT EXISTS (SELECT 1 FROM public.task_runs run WHERE run.id = NEW.answer_run_id AND run.role = 'chief_engineer' AND run.task_id = r.handling_task_id AND run.id IS DISTINCT FROM r.run_id AND NOT EXISTS (SELECT 1 FROM public.rights_suspensions s WHERE s.agent_id = run.agent_id AND s.ended_at IS NULL)) THEN RAISE EXCEPTION 'grant requires independent chief engineer run'; END IF;
 END IF;
 SELECT role_assignment_id INTO assignment FROM public.task_runs WHERE id = r.run_id;
 INSERT INTO public.right_grants(id,request_id,answer_id,task_id,session_ref,participant,role_assignment_id,"right",clause_id,reason,granted_by_run_id,scope,scope_key)
 VALUES (gen_random_uuid(),r.id,NEW.id,r.task_id,r.session_ref,r.participant,assignment,jsonb_build_object('action',r.action,'target',r.target,'conditions',r.conditions),NEW.clause_id,NEW.reason,CASE WHEN NEW.step_kind = 'owner' THEN NULL ELSE NEW.answer_run_id END,NEW.scope,NEW.scope_key);
 RETURN NEW;
END $$;