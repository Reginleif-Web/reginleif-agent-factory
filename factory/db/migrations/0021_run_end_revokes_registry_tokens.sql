-- Hand-written: the registry token of a run (api_tokens.role = 'registry', run_id set) is the run's own for the run's life. It expires at start + the run's
-- time limit + the hook's wait, as a backstop, but a run that has ended no longer has a reason to call the registry, and a leaked secret must not file
-- requests whose grants (per task and participant) would benefit the next run (security.md, T5). Every path that ends a run writes the status of
-- task_runs, so the revocation is a trigger on that write, in the same transaction: no caller can end a run and forget its tokens. Idempotent: only
-- tokens not yet revoked are touched, and a run that is ended again changes nothing. The ended statuses are the ones task_runs_status (0004) names as
-- final; `cancelling` and `unclear` are not final, the run may still call.
CREATE OR REPLACE FUNCTION af_0021_run_end_revokes_tokens() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 UPDATE public.api_tokens SET revoked_at = now(), updated_at = now(), row_version = row_version + 1
  WHERE run_id = NEW.id AND role = 'registry' AND revoked_at IS NULL;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_runs_end_revokes_registry_tokens AFTER UPDATE OF status ON task_runs FOR EACH ROW
 WHEN (NEW.status IN ('finished','failed','died','cancelled') AND OLD.status IS DISTINCT FROM NEW.status)
 EXECUTE FUNCTION af_0021_run_end_revokes_tokens();
--> statement-breakpoint
-- Runs that ended before this migration: their tokens are closed now.
UPDATE api_tokens SET revoked_at = now(), updated_at = now(), row_version = row_version + 1
 WHERE role = 'registry' AND revoked_at IS NULL AND run_id IN (SELECT id FROM task_runs WHERE status IN ('finished','failed','died','cancelled'));
