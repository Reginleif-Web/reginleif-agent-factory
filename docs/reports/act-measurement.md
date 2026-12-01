# Measurement of the start-required settings (package 11)

STATUS: DRAFT. No measurement has run yet: the pre-flight refused to start because this machine was not idle (the Android emulator was running and the CPU was above 15 percent). Every key that needs a sample is therefore pending; the owner values of 1 December are set. The harness itself was exercised on a trial stack at a small scale (all 28 measurements ran end to end), but those figures are not measurements and are not used here. Run the full program on an idle machine: node measure/main.ts --out <dir> --report-id act-measurement-2026-12-01.

Report id: `act-measurement-2026-12-01`. Every value written to the settings table carries the source `measure:act-measurement-2026-12-01` (measured or derived) or `owner:2026-12-01` (an owner's choice), in the column `settings.source` (migration 0018).

Machine: 24 logical CPUs (13th Gen Intel(R) Core(TM) i7-13700KF), 64 GiB, win32. Node v24.16.0. PostgreSQL 16, the real Temporal server on wall-clock time (namespace `af-measure`), the real API, the real executor as its own process with real Git over a disposable repository of 2,000 files and a local bare remote, the stand-in agent under the real runner.

Status counts: pending 72, derived 1, owner 9.

Regimes: `idle` is a quiet machine (the pre-flight refuses to start otherwise); `busy` adds two processes that spin on one CPU core each and a third that writes to the stack's PostgreSQL as fast as it can. The rules use the busy figures; idle ones are recorded below.

## Values

| Key | Value | Status | Rule | n | Statistic | Regime | How |
|---|---|---|---|---|---|---|---|
| `act.PrepareTask.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of PrepareTask are missing BLOCKED: busy-regime samples of PrepareTask are missing |
| `act.PrepareTask.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.PrepareTask.S is pending: busy-regime samples of PrepareTask are missing BLOCKED: act.PrepareTask.S is pending: busy-regime samples of PrepareTask are missing |
| `act.ResolveDependencies.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of ResolveDependencies are missing BLOCKED: busy-regime samples of ResolveDependencies are missing |
| `act.ResolveDependencies.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.ResolveDependencies.S is pending: busy-regime samples of ResolveDependencies are missing BLOCKED: act.ResolveDependencies.S is pending: busy-regime samples of ResolveDependencies are missing |
| `act.SelectAgent.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of SelectAgent are missing BLOCKED: busy-regime samples of SelectAgent are missing |
| `act.SelectAgent.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.SelectAgent.S is pending: busy-regime samples of SelectAgent are missing BLOCKED: act.SelectAgent.S is pending: busy-regime samples of SelectAgent are missing |
| `act.ReadDecision.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of ReadDecision are missing BLOCKED: busy-regime samples of ReadDecision are missing |
| `act.ReadDecision.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.ReadDecision.S is pending: busy-regime samples of ReadDecision are missing BLOCKED: act.ReadDecision.S is pending: busy-regime samples of ReadDecision are missing |
| `act.RecordDecisionOutcome.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of RecordDecisionOutcome are missing BLOCKED: busy-regime samples of RecordDecisionOutcome are missing |
| `act.RecordDecisionOutcome.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.RecordDecisionOutcome.S is pending: busy-regime samples of RecordDecisionOutcome are missing BLOCKED: act.RecordDecisionOutcome.S is pending: busy-regime samples of RecordDecisionOutcome are missing |
| `act.PersistTaskEvent.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of PersistTaskEvent are missing BLOCKED: busy-regime samples of PersistTaskEvent are missing |
| `act.PersistTaskEvent.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.PersistTaskEvent.S is pending: busy-regime samples of PersistTaskEvent are missing BLOCKED: act.PersistTaskEvent.S is pending: busy-regime samples of PersistTaskEvent are missing |
| `act.NotifyUser.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of NotifyUser are missing BLOCKED: busy-regime samples of NotifyUser are missing |
| `act.NotifyUser.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.NotifyUser.S is pending: busy-regime samples of NotifyUser are missing BLOCKED: act.NotifyUser.S is pending: busy-regime samples of NotifyUser are missing |
| `act.CreateChildTasks.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of CreateChildTasks are missing BLOCKED: busy-regime samples of CreateChildTasks are missing |
| `act.CreateChildTasks.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.CreateChildTasks.S is pending: busy-regime samples of CreateChildTasks are missing BLOCKED: act.CreateChildTasks.S is pending: busy-regime samples of CreateChildTasks are missing |
| `act.RequestReview.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of RequestReview are missing BLOCKED: busy-regime samples of RequestReview are missing |
| `act.RequestReview.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.RequestReview.S is pending: busy-regime samples of RequestReview are missing BLOCKED: act.RequestReview.S is pending: busy-regime samples of RequestReview are missing |
| `act.RecordRun.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of RecordRun are missing BLOCKED: busy-regime samples of RecordRun are missing |
| `act.RecordRun.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.RecordRun.S is pending: busy-regime samples of RecordRun are missing BLOCKED: act.RecordRun.S is pending: busy-regime samples of RecordRun are missing |
| `act.RecordReview.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of RecordReview are missing BLOCKED: busy-regime samples of RecordReview are missing |
| `act.RecordReview.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.RecordReview.S is pending: busy-regime samples of RecordReview are missing BLOCKED: act.RecordReview.S is pending: busy-regime samples of RecordReview are missing |
| `act.LoadSettings.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of LoadSettings are missing BLOCKED: busy-regime samples of LoadSettings are missing |
| `act.RecordPrecedent.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of RecordPrecedent are missing BLOCKED: busy-regime samples of RecordPrecedent are missing |
| `act.RecordPrecedent.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.RecordPrecedent.S is pending: busy-regime samples of RecordPrecedent are missing BLOCKED: act.RecordPrecedent.S is pending: busy-regime samples of RecordPrecedent are missing |
| `act.AskQuestionGate.S` | - | pending | R-derived-by-setting | 0 | n/a | n/a | pending: registry.gateTimeoutMs is unset BLOCKED: registry.gateTimeoutMs is unset |
| `act.AskQuestionGate.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.AskQuestionGate.S is pending: registry.gateTimeoutMs is unset BLOCKED: act.AskQuestionGate.S is pending: registry.gateTimeoutMs is unset |
| `act.ChooseBlockHandler.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of ChooseBlockHandler are missing BLOCKED: busy-regime samples of ChooseBlockHandler are missing |
| `act.CaptureRegulationVersion.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of CaptureRegulationVersion are missing BLOCKED: busy-regime samples of CaptureRegulationVersion are missing |
| `act.CaptureRegulationVersion.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.CaptureRegulationVersion.S is pending: busy-regime samples of CaptureRegulationVersion are missing BLOCKED: act.CaptureRegulationVersion.S is pending: busy-regime samples of CaptureRegulationVersion are missing |
| `act.AskChiefEngineer.S` | - | pending | R-S-live | 0 | n/a | n/a | pending: live samples of AskChiefEngineer are missing BLOCKED: live samples of AskChiefEngineer are missing |
| `act.AskChiefEngineer.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.AskChiefEngineer.S is pending: live samples of AskChiefEngineer are missing BLOCKED: act.AskChiefEngineer.S is pending: live samples of AskChiefEngineer are missing |
| `act.AnswerBlock.S` | - | pending | R-S-live | 0 | n/a | n/a | pending: live samples of AnswerBlock are missing BLOCKED: live samples of AnswerBlock are missing |
| `act.AnswerBlock.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.AnswerBlock.S is pending: live samples of AnswerBlock are missing BLOCKED: act.AnswerBlock.S is pending: live samples of AnswerBlock are missing |
| `act.PrepareWorkspace.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of PrepareWorkspace are missing BLOCKED: busy-regime samples of PrepareWorkspace are missing |
| `act.PrepareWorkspace.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.PrepareWorkspace.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.PrepareWorkspace.S is pending: busy-regime samples of PrepareWorkspace are missing BLOCKED: act.PrepareWorkspace.S is pending: busy-regime samples of PrepareWorkspace are missing |
| `act.InspectWorkspace.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of InspectWorkspace are missing BLOCKED: busy-regime samples of InspectWorkspace are missing |
| `act.InspectWorkspace.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.StartAgentExecution.S` | - | pending | R-S-live | 0 | n/a | n/a | pending: live samples of StartAgentExecution are missing BLOCKED: live samples of StartAgentExecution are missing |
| `act.StartAgentExecution.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.StartAgentExecution.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.StartAgentExecution.S is pending: live samples of StartAgentExecution are missing BLOCKED: act.StartAgentExecution.S is pending: live samples of StartAgentExecution are missing |
| `act.MonitorExecution.S` | - | pending | R-derived-by-setting | 0 | n/a | n/a | pending: the max_run_seconds ceiling is unset BLOCKED: the max_run_seconds ceiling is unset |
| `act.MonitorExecution.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.MonitorExecution.H` | - | pending | R-H | 0 | n/a | n/a | pending: beat-gap samples of MonitorExecution are missing BLOCKED: beat-gap samples of MonitorExecution are missing |
| `act.StopExecution.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of StopExecution are missing BLOCKED: busy-regime samples of StopExecution are missing |
| `act.StopExecution.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.StopExecution.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.StopExecution.S is pending: busy-regime samples of StopExecution are missing BLOCKED: act.StopExecution.S is pending: busy-regime samples of StopExecution are missing |
| `act.CollectResults.S` | - | pending | R-S-live | 0 | n/a | n/a | pending: live samples of CollectResults are missing BLOCKED: live samples of CollectResults are missing |
| `act.CollectResults.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.CollectResults.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.CollectResults.S is pending: live samples of CollectResults are missing BLOCKED: act.CollectResults.S is pending: live samples of CollectResults are missing |
| `act.UploadResults.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of UploadResults are missing BLOCKED: busy-regime samples of UploadResults are missing |
| `act.UploadResults.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.UploadResults.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.UploadResults.S is pending: busy-regime samples of UploadResults are missing BLOCKED: act.UploadResults.S is pending: busy-regime samples of UploadResults are missing |
| `act.RunAutomatedChecks.S` | `1810` | derived | R-derived-by-setting | 0 | n/a | n/a | checkTimeoutSeconds 1800 + margin 10 (the R-S-machine floor) = 1810 |
| `act.RunAutomatedChecks.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.RunAutomatedChecks.H` | - | pending | R-H | 0 | n/a | n/a | pending: beat-gap samples of RunAutomatedChecks are missing BLOCKED: beat-gap samples of RunAutomatedChecks are missing |
| `act.PublishArtifacts.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of PublishArtifacts are missing BLOCKED: busy-regime samples of PublishArtifacts are missing |
| `act.PublishArtifacts.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.PublishArtifacts.C` | - | pending | R-C | 0 | n/a | n/a | pending: act.PublishArtifacts.S is pending: busy-regime samples of PublishArtifacts are missing BLOCKED: act.PublishArtifacts.S is pending: busy-regime samples of PublishArtifacts are missing |
| `act.CleanupWorkspace.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of CleanupWorkspace are missing BLOCKED: busy-regime samples of CleanupWorkspace are missing |
| `act.CleanupWorkspace.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.SweepExecutionFolders.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of SweepExecutionFolders are missing BLOCKED: busy-regime samples of SweepExecutionFolders are missing |
| `act.SweepExecutionFolders.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.RunGpuJob.S` | - | pending | R-derived-by-setting | 0 | n/a | n/a | pending: gpu.maxSeconds is unset BLOCKED: gpu.maxSeconds is unset |
| `act.RunGpuJob.Q` | - | pending | R-Q | 0 | n/a | n/a | pending: liveness.silenceSeconds is not computed BLOCKED: liveness.silenceSeconds is not computed |
| `act.RunGpuJob.H` | - | pending | R-derived-by-setting | 0 | n/a | n/a | pending: gpu.maxSeconds is unset BLOCKED: gpu.maxSeconds is unset |
| `act.ReconcileMachine.S` | - | pending | R-S-machine | 0 | n/a | n/a | pending: busy-regime samples of ReconcileMachine are missing BLOCKED: busy-regime samples of ReconcileMachine are missing |
| `act.MachineLiveness.S` | - | pending | R-S-local | 0 | n/a | n/a | pending: busy-regime samples of MachineLiveness are missing BLOCKED: busy-regime samples of MachineLiveness are missing |
| `liveness.silenceSeconds` | - | pending | R-liveness | 0 | n/a | n/a | pending: liveness arrival jitter samples are missing BLOCKED: liveness arrival jitter samples are missing |
| `liveness.intervalSeconds` | - | pending | R-liveness | 0 | n/a | n/a | pending: liveness.silenceSeconds is pending: liveness arrival jitter samples are missing BLOCKED: liveness.silenceSeconds is pending: liveness arrival jitter samples are missing |
| `stop.orderSeconds` | - | pending | R-stop | 0 | n/a | n/a | pending: activity-path stop samples are missing BLOCKED: activity-path stop samples are missing |
| `chiefEngineer.model` | `claude-opus-5-5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): claude-opus-5-5 |
| `chiefEngineer.maxSeconds` | - | pending | R-chief | 0 | n/a | n/a | pending: live samples of the chief engineer run (wall seconds) are missing BLOCKED: live samples of the chief engineer run (wall seconds) are missing |
| `attempt.max` | `5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 5 |
| `rework.maxRounds` | `5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 5 |
| `autoFix.max` | `2` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 2 |
| `retention.logSeconds` | `2592000` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 2592000 |
| `retention.artifactSeconds` | `7776000` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 7776000 |
| `retention.executionSeconds` | `604800` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 604800 |
| `retention.sweepSeconds` | `3600` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 3600 |
| `artifacts.root` | `C:\Users\Mikhail\.raf\factory\artifacts` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): <factory root>/artifacts, factory root C:\Users\Mikhail\.raf\factory |

## Not written yet

The Control Worker refuses to start while any of these is unset, and says which. They are not written.

- `act.PrepareTask.S` (pending): busy-regime samples of PrepareTask are missing
- `act.PrepareTask.C` (pending): act.PrepareTask.S is pending: busy-regime samples of PrepareTask are missing
- `act.ResolveDependencies.S` (pending): busy-regime samples of ResolveDependencies are missing
- `act.ResolveDependencies.C` (pending): act.ResolveDependencies.S is pending: busy-regime samples of ResolveDependencies are missing
- `act.SelectAgent.S` (pending): busy-regime samples of SelectAgent are missing
- `act.SelectAgent.C` (pending): act.SelectAgent.S is pending: busy-regime samples of SelectAgent are missing
- `act.ReadDecision.S` (pending): busy-regime samples of ReadDecision are missing
- `act.ReadDecision.C` (pending): act.ReadDecision.S is pending: busy-regime samples of ReadDecision are missing
- `act.RecordDecisionOutcome.S` (pending): busy-regime samples of RecordDecisionOutcome are missing
- `act.RecordDecisionOutcome.C` (pending): act.RecordDecisionOutcome.S is pending: busy-regime samples of RecordDecisionOutcome are missing
- `act.PersistTaskEvent.S` (pending): busy-regime samples of PersistTaskEvent are missing
- `act.PersistTaskEvent.C` (pending): act.PersistTaskEvent.S is pending: busy-regime samples of PersistTaskEvent are missing
- `act.NotifyUser.S` (pending): busy-regime samples of NotifyUser are missing
- `act.NotifyUser.C` (pending): act.NotifyUser.S is pending: busy-regime samples of NotifyUser are missing
- `act.CreateChildTasks.S` (pending): busy-regime samples of CreateChildTasks are missing
- `act.CreateChildTasks.C` (pending): act.CreateChildTasks.S is pending: busy-regime samples of CreateChildTasks are missing
- `act.RequestReview.S` (pending): busy-regime samples of RequestReview are missing
- `act.RequestReview.C` (pending): act.RequestReview.S is pending: busy-regime samples of RequestReview are missing
- `act.RecordRun.S` (pending): busy-regime samples of RecordRun are missing
- `act.RecordRun.C` (pending): act.RecordRun.S is pending: busy-regime samples of RecordRun are missing
- `act.RecordReview.S` (pending): busy-regime samples of RecordReview are missing
- `act.RecordReview.C` (pending): act.RecordReview.S is pending: busy-regime samples of RecordReview are missing
- `act.LoadSettings.S` (pending): busy-regime samples of LoadSettings are missing
- `act.RecordPrecedent.S` (pending): busy-regime samples of RecordPrecedent are missing
- `act.RecordPrecedent.C` (pending): act.RecordPrecedent.S is pending: busy-regime samples of RecordPrecedent are missing
- `act.AskQuestionGate.S` (pending): registry.gateTimeoutMs is unset
- `act.AskQuestionGate.C` (pending): act.AskQuestionGate.S is pending: registry.gateTimeoutMs is unset
- `act.ChooseBlockHandler.S` (pending): busy-regime samples of ChooseBlockHandler are missing
- `act.CaptureRegulationVersion.S` (pending): busy-regime samples of CaptureRegulationVersion are missing
- `act.CaptureRegulationVersion.C` (pending): act.CaptureRegulationVersion.S is pending: busy-regime samples of CaptureRegulationVersion are missing
- `act.AskChiefEngineer.S` (pending): live samples of AskChiefEngineer are missing
- `act.AskChiefEngineer.C` (pending): act.AskChiefEngineer.S is pending: live samples of AskChiefEngineer are missing
- `act.AnswerBlock.S` (pending): live samples of AnswerBlock are missing
- `act.AnswerBlock.C` (pending): act.AnswerBlock.S is pending: live samples of AnswerBlock are missing
- `act.PrepareWorkspace.S` (pending): busy-regime samples of PrepareWorkspace are missing
- `act.PrepareWorkspace.Q` (pending): liveness.silenceSeconds is not computed
- `act.PrepareWorkspace.C` (pending): act.PrepareWorkspace.S is pending: busy-regime samples of PrepareWorkspace are missing
- `act.InspectWorkspace.S` (pending): busy-regime samples of InspectWorkspace are missing
- `act.InspectWorkspace.Q` (pending): liveness.silenceSeconds is not computed
- `act.StartAgentExecution.S` (pending): live samples of StartAgentExecution are missing
- `act.StartAgentExecution.Q` (pending): liveness.silenceSeconds is not computed
- `act.StartAgentExecution.C` (pending): act.StartAgentExecution.S is pending: live samples of StartAgentExecution are missing
- `act.MonitorExecution.S` (pending): the max_run_seconds ceiling is unset
- `act.MonitorExecution.Q` (pending): liveness.silenceSeconds is not computed
- `act.MonitorExecution.H` (pending): beat-gap samples of MonitorExecution are missing
- `act.StopExecution.S` (pending): busy-regime samples of StopExecution are missing
- `act.StopExecution.Q` (pending): liveness.silenceSeconds is not computed
- `act.StopExecution.C` (pending): act.StopExecution.S is pending: busy-regime samples of StopExecution are missing
- `act.CollectResults.S` (pending): live samples of CollectResults are missing
- `act.CollectResults.Q` (pending): liveness.silenceSeconds is not computed
- `act.CollectResults.C` (pending): act.CollectResults.S is pending: live samples of CollectResults are missing
- `act.UploadResults.S` (pending): busy-regime samples of UploadResults are missing
- `act.UploadResults.Q` (pending): liveness.silenceSeconds is not computed
- `act.UploadResults.C` (pending): act.UploadResults.S is pending: busy-regime samples of UploadResults are missing
- `act.RunAutomatedChecks.Q` (pending): liveness.silenceSeconds is not computed
- `act.RunAutomatedChecks.H` (pending): beat-gap samples of RunAutomatedChecks are missing
- `act.PublishArtifacts.S` (pending): busy-regime samples of PublishArtifacts are missing
- `act.PublishArtifacts.Q` (pending): liveness.silenceSeconds is not computed
- `act.PublishArtifacts.C` (pending): act.PublishArtifacts.S is pending: busy-regime samples of PublishArtifacts are missing
- `act.CleanupWorkspace.S` (pending): busy-regime samples of CleanupWorkspace are missing
- `act.CleanupWorkspace.Q` (pending): liveness.silenceSeconds is not computed
- `act.SweepExecutionFolders.S` (pending): busy-regime samples of SweepExecutionFolders are missing
- `act.SweepExecutionFolders.Q` (pending): liveness.silenceSeconds is not computed
- `act.RunGpuJob.S` (pending): gpu.maxSeconds is unset
- `act.RunGpuJob.Q` (pending): liveness.silenceSeconds is not computed
- `act.RunGpuJob.H` (pending): gpu.maxSeconds is unset
- `act.ReconcileMachine.S` (pending): busy-regime samples of ReconcileMachine are missing
- `act.MachineLiveness.S` (pending): busy-regime samples of MachineLiveness are missing
- `liveness.silenceSeconds` (pending): liveness arrival jitter samples are missing
- `liveness.intervalSeconds` (pending): liveness.silenceSeconds is pending: liveness arrival jitter samples are missing
- `stop.orderSeconds` (pending): activity-path stop samples are missing
- `chiefEngineer.maxSeconds` (pending): live samples of the chief engineer run (wall seconds) are missing

## Samples, idle against busy

Seconds, taken inside the window of the case that measures the activity (the setup calls of other cases are not counted).

| Metric | Idle | Busy |
|---|---|---|
| Worker heartbeat lateness at the API (arrival gap minus 1 s) | no samples | no samples |
| Stop order to confirmation, activity path | no samples | no samples |
| Stop order to confirmation, heartbeat path | no samples | no samples |
| Worker restart to first poll | no samples | no samples |

## Stand-ins and limits of this run

- Artifact upload: the API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content` (api.md lists them; `api/handlers` has none). UploadResults was timed against a stand-in that checksums the bytes and writes them to one file, so its S is without the server's own database work. Measure it again when the handlers exist.
- The pull request step of PublishArtifacts is not timed (it needs a real private GitHub repository); only the push to a local bare remote is.
- RecordPrecedent and CaptureRegulationVersion are in the catalog and built by factories, but `createControlActivities` does not register them with the Control Worker; they were timed through the driver's own worker with the same factories. A workflow that calls them today would find no activity. RecordPrecedent writes through RegistryService and does not embed (the embedding is the API's background pass), so its S is a database write, not the embedder's 110 ms.
- The stop-order phase calls the real stop effect (`createStopRunEffect`, `temporalStop`) in the driver's process against the real Control Worker process (which serves the workflow that carries the order to the machine) and the real executor; the relay's own outbox loop is not in the timing.
- Heartbeat gaps are taken at the activity's own heartbeat call (the SDK offers no interceptor for it in this version); the SDK's throttle only spaces what it forwards, so the accepted gaps are at least these.
- The Temporal server runs in a container: Q (queue wait) was recorded as observed only, from the server's scheduled time, and is not an input of any rule. R-Q uses the restart-to-first-poll time.

## Findings of the run

- Concurrent PrepareWorkspace on one repository: two calls at once, one failed with `git config --local failed (255): error: could not lock config file .git/config: File exists`. The worker's Git layer does not serialize worktree creation per repository (seen in the harness trial; the full run repeats it as a probe).
- The liveness pass (MachineLiveness) over 50 `workers` rows is serial and its tail grew under the busy regime: in the harness trial p99 was 2.9 s and the maximum 7.0 s against 0.25 s idle, so 5 x p99 broke the 10 s workflow-task bound (the rule reports a violation, never a clamp). The trial machine was not idle (an Android emulator was running), so the figures are not measurements; the full run decides. The pass flips every worker's state in its own transaction in turn.
- RecordPrecedent and CaptureRegulationVersion are in the activity catalog but not registered by `createControlActivities`: the Control Worker does not serve them. Nothing in the workflows calls them yet.
- RecordPrecedent returns a registry row with a bigint `row_version`, which a Temporal JSON result cannot carry; the measured wrapper returns only {id, kind, status}.
- ChooseBlockHandler is described as pure, but the wired activity reads the chief engineer setting, agents, workers and the policy.
- The API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content`, so UploadResults cannot succeed against the real API today.
- The pre-flight refused the full run: the Android emulator (qemu-system-x86_64.exe) of this machine was running and the CPU was above the limit; nothing of this run is a measurement yet.

Sample file: `E:\Github\reginleif-agent-factory\.tmp\act-measure-real\samples.jsonl`. The sample and window files of one run hold everything above.
