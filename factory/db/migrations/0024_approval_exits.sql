-- Hand-written: the owner's approval checks the base again before ACCEPTED (temporal.md "The base moved"). A check that cannot read the target after its
-- retries ends the task in BLOCKED `execution`, and a conflict at the approval after `rework.maxRounds` ends it in BLOCKED `rework_limit`: both leave
-- AWAITING_APPROVAL, which had no BLOCKED exit. task_transitions is immutable to UPDATE and DELETE; an INSERT by the migrator is allowed (as 0011).
INSERT INTO task_transitions (from_status, to_status) VALUES ('AWAITING_APPROVAL', 'BLOCKED');
