# Measurement of the start-required settings (package 11)

Report id: `act-measurement-2026-12-02`. Every value written to the settings table carries the source `measure:act-measurement-2026-12-02` (measured or derived) or `owner:2026-12-01` (an owner's choice), in the column `settings.source` (migration 0018).

Owner decision of 2 Dec (source `owner:2026-12-02`): registry.gateTimeoutMs 5000 ms, gpu.maxSeconds 7200 s, and the max_run_seconds ceiling 7200 s. The first two are settings rows with that source; the ceiling is a limit of the execution policy, not a settings row, and only sets act.MonitorExecution.S. The keys that depend on them (act.AskQuestionGate.S and .C, act.MonitorExecution.S, act.RunGpuJob.S and .H) are derived from them by the rules.

Machine: 24 logical CPUs (13th Gen Intel(R) Core(TM) i7-13700KF), 64 GiB, win32. Node v24.16.0. PostgreSQL 16, the real Temporal server on wall-clock time (namespace `af-measure`), the real API, the real executor as its own process with real Git over a disposable repository of 2,000 files and a local bare remote, the stand-in agent under the real runner.

Status counts: measured 34, derived 40, owner 12.

Regimes: `idle` is the run without added load; `busy` adds two processes that spin on one CPU core each and a third that writes to the stack's PostgreSQL as fast as it can. The rules use the busy figures; idle ones are recorded below. Both regimes ran under the machine's normal working load (section Machine load during the run): the figures, and every value derived from them, include it.

## Values

| Key | Value | Status | Rule | n | Statistic | Regime | How |
|---|---|---|---|---|---|---|---|
| `act.PrepareTask.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.005987; clamp(ceil(5 x 0.005987 = 0.029937), 2, 9) = 2 |
| `act.PrepareTask.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.ResolveDependencies.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.012126; clamp(ceil(5 x 0.012126 = 0.060632), 2, 9) = 2 |
| `act.ResolveDependencies.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.SelectAgent.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.013008; clamp(ceil(5 x 0.013008 = 0.065042), 2, 9) = 2 |
| `act.SelectAgent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.ReadDecision.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.007611; clamp(ceil(5 x 0.007611 = 0.038054), 2, 9) = 2 |
| `act.ReadDecision.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordDecisionOutcome.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.003754; clamp(ceil(5 x 0.003754 = 0.018769), 2, 9) = 2 |
| `act.RecordDecisionOutcome.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.PersistTaskEvent.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.006447; clamp(ceil(5 x 0.006447 = 0.032236), 2, 9) = 2 |
| `act.PersistTaskEvent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 (outage pace: at least 1 s) |
| `act.NotifyUser.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.007668; clamp(ceil(5 x 0.007668 = 0.03834), 2, 9) = 2 |
| `act.NotifyUser.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.CreateChildTasks.S` | `2` | measured | R-S-local | 100 | p99 of 100 | busy | p99 of 100 = 0.072761; clamp(ceil(5 x 0.072761 = 0.363805), 2, 9) = 2 |
| `act.CreateChildTasks.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RequestReview.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.003679; clamp(ceil(5 x 0.003679 = 0.018397), 2, 9) = 2 |
| `act.RequestReview.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordRun.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.020579; clamp(ceil(5 x 0.020579 = 0.102896), 2, 9) = 2 |
| `act.RecordRun.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordReview.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.005915; clamp(ceil(5 x 0.005915 = 0.029574), 2, 9) = 2 |
| `act.RecordReview.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.LoadSettings.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.003756; clamp(ceil(5 x 0.003756 = 0.018782), 2, 9) = 2 |
| `act.RecordPrecedent.S` | `2` | measured | R-S-local | 100 | p99 of 100 | busy | p99 of 100 = 0.004605; clamp(ceil(5 x 0.004605 = 0.023024), 2, 9) = 2 |
| `act.RecordPrecedent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.AskQuestionGate.S` | `6` | derived | R-derived-by-setting | 200 | p99 of 200 | busy | ceil(registry.gateTimeoutMs 5000 / 1000) + DB margin ceil(5 x p99 of 200 0.01839) = 5 + 1 = 6 |
| `act.AskQuestionGate.C` | `18` | derived | R-C | 0 | n/a | n/a | 3 x S 6 = 18 |
| `act.ReadBlockFacts.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.009825; clamp(ceil(5 x 0.009825 = 0.049127), 2, 9) = 2 |
| `act.ChooseBlockHandler.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.000022; clamp(ceil(5 x 0.000022 = 0.000112), 2, 9) = 2 |
| `act.CaptureRegulationVersion.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.004615; clamp(ceil(5 x 0.004615 = 0.023073), 2, 9) = 2 |
| `act.CaptureRegulationVersion.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.AskChiefEngineer.S` | `6` | measured | R-S-live | 7 | 3 x max of 7 | n/a | max(2, ceil(3 x max 1.84 = 5.52)) = 6 |
| `act.AskChiefEngineer.C` | `18` | derived | R-C | 0 | n/a | n/a | 3 x S 6 = 18 |
| `act.AnswerBlock.S` | `6` | measured | R-S-live | 16 | 3 x max of 16 | n/a | max(2, ceil(3 x max 1.786 = 5.358)) = 6 |
| `act.AnswerBlock.C` | `18` | derived | R-C | 0 | n/a | n/a | 3 x S 6 = 18 |
| `act.PrepareWorkspace.S` | `11` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 2.175709; max(10, ceil(5 x 2.175709 = 10.878545)) = 11 |
| `act.PrepareWorkspace.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.PrepareWorkspace.C` | `123` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 11 = 123 |
| `act.InspectWorkspace.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 0.621461; max(10, ceil(5 x 0.621461 = 3.107304)) = 10 |
| `act.InspectWorkspace.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.StartAgentExecution.S` | `10` | measured | R-S-live | 8 | 3 x max of 8 | n/a | max(10, ceil(3 x max 1.819 = 5.457)) = 10 |
| `act.StartAgentExecution.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.StartAgentExecution.C` | `120` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 10 = 120 |
| `act.MonitorExecution.S` | `7200` | derived | R-derived-by-setting | 0 | n/a | n/a | longest run the policy allows (max_run_seconds ceiling 7200); no margin: S >= the ceiling |
| `act.MonitorExecution.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.MonitorExecution.H` | `15` | measured | R-H | 268 | p99 of 268 | busy | beat gap p99 of 268 = 2.333277; max(15, ceil(5 x 2.333277 = 11.666385)) = 15; SDK throttle point: H - min(0.8 x H, 60) = 3 >= gap 2.333277 |
| `act.StopExecution.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 0.470007; max(10, ceil(5 x 0.470007 = 2.350033)) = 10 |
| `act.StopExecution.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.StopExecution.C` | `120` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 10 = 120 |
| `act.CollectResults.S` | `10` | measured | R-S-live | 8 | 3 x max of 8 | n/a | max(10, ceil(3 x max 0.016 = 0.048)) = 10 |
| `act.CollectResults.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.CollectResults.C` | `120` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 10 = 120 |
| `act.UploadResults.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 0.411119; max(10, ceil(5 x 0.411119 = 2.055593)) = 10 |
| `act.UploadResults.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.UploadResults.C` | `120` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 10 = 120 |
| `act.RunAutomatedChecks.S` | `1810` | derived | R-derived-by-setting | 0 | n/a | n/a | checkTimeoutSeconds 1800 + margin 10 (the R-S-machine floor) = 1810 |
| `act.RunAutomatedChecks.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.RunAutomatedChecks.H` | `26` | measured | R-H | 296 | p99 of 296 | busy | beat gap p99 of 296 = 5.01494; max(15, ceil(5 x 5.01494 = 25.0747)) = 26; SDK throttle point: H - min(0.8 x H, 60) = 5.2 >= gap 5.01494 |
| `act.PublishArtifacts.S` | `10` | measured | R-S-machine | 50 | max of 50 | busy | max of 50 = 1.157484; max(10, ceil(5 x 1.157484 = 5.78742)) = 10 |
| `act.PublishArtifacts.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.PublishArtifacts.C` | `120` | derived | R-C | 0 | n/a | n/a | Q 90 + 3 x S 10 = 120 |
| `act.CleanupWorkspace.S` | `13` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 2.51148; max(10, ceil(5 x 2.51148 = 12.557399)) = 13 |
| `act.CleanupWorkspace.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.SweepExecutionFolders.S` | `10` | measured | R-S-machine | 15 | max of 15 | busy | max of 15 = 0.934835; max(10, ceil(5 x 0.934835 = 4.674177)) = 10 |
| `act.SweepExecutionFolders.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.RunGpuJob.S` | `7210` | derived | R-derived-by-setting | 0 | n/a | n/a | gpu.maxSeconds 7200 + margin 10 (the R-S-machine floor) = 7210 |
| `act.RunGpuJob.Q` | `90` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 45 = 90, ceil(3 x max restart-to-first-poll 1.083254) = 4) = 90 |
| `act.RunGpuJob.H` | `26` | derived | R-derived-by-setting | 0 | n/a | n/a | no GPU beat is measured (no generator adapter): the larger of the measured heartbeat timeouts, max(15, 26) = 26; gpu.maxSeconds 7200 is set |
| `act.ReconcileMachine.S` | `10` | measured | R-S-machine | 25 | max of 25 | busy | max of 25 = 0.014447; max(10, ceil(5 x 0.014447 = 0.072235)) = 10 |
| `act.MachineLiveness.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.011984; clamp(ceil(5 x 0.011984 = 0.059919), 2, 9) = 2 |
| `liveness.silenceSeconds` | `45` | measured | R-liveness | 306 | p99 of 306 | busy | jitter p99 of 306 = 3.074304; heartbeatMs 15000; max(3 x 15 = 45, 15 + 5 x 3.074304 = 30.37152) = 45; ceil -> 45 |
| `liveness.intervalSeconds` | `15` | derived | R-liveness | 0 | n/a | n/a | ceil(liveness.silenceSeconds 45 / 3) = 15 |
| `stop.orderSeconds` | `167` | measured | R-stop | 80 | max of 40 (activity), max of 40 (heartbeat) | busy | p99 activity path 55.598796, heartbeat path 18.925366; ceil(3 x 55.598796) = 167; floor heartbeatMs 15000 / 1000 + p99 kill-and-verify 0.470007 -> 16; max = 167 |
| `chiefEngineer.model` | `claude-opus-5-5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): claude-opus-5-5 |
| `chiefEngineer.maxSeconds` | `120` | measured | R-chief | 3 | 5 x max of 3 | n/a | max(120, ceil(5 x max 18.047 = 90.235)) = 120 |
| `attempt.max` | `5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 5 |
| `rework.maxRounds` | `5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 5 |
| `autoFix.max` | `2` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 2 |
| `retention.logSeconds` | `2592000` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 2592000 |
| `retention.artifactSeconds` | `7776000` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 7776000 |
| `retention.executionSeconds` | `604800` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 604800 |
| `retention.sweepSeconds` | `3600` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 3600 |
| `artifacts.root` | `C:\Users\Mikhail\.raf\factory\artifacts` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): <factory root>/artifacts, factory root C:\Users\Mikhail\.raf\factory |
| `artifacts.maxBytes` | `268435456` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): 268435456 |
| `registry.gateTimeoutMs` | `5000` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-02): 5000 |
| `gpu.maxSeconds` | `7200` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-02): 7200 |

## Not written yet

Every key has a value.

## Samples, idle against busy

Seconds, taken inside the window of the case that measures the activity (the setup calls of other cases are not counted).

| Metric | Idle | Busy |
|---|---|---|
| PrepareTask S | n 200; median 0.003 s; p95 0.004 s; p99 0.007 s; max 0.029 s | n 200; median 0.003 s; p95 0.004 s; p99 0.006 s; max 0.007 s |
| ResolveDependencies S | n 200; median 0.008 s; p95 0.010 s; p99 0.011 s; max 0.012 s | n 200; median 0.008 s; p95 0.010 s; p99 0.012 s; max 0.030 s |
| SelectAgent S | n 200; median 0.008 s; p95 0.011 s; p99 0.014 s; max 0.024 s | n 200; median 0.009 s; p95 0.011 s; p99 0.013 s; max 0.015 s |
| ReadDecision S | n 200; median 0.004 s; p95 0.005 s; p99 0.007 s; max 0.008 s | n 200; median 0.005 s; p95 0.005 s; p99 0.008 s; max 0.011 s |
| RecordDecisionOutcome S | n 200; median 0.002 s; p95 0.002 s; p99 0.004 s; max 0.007 s | n 200; median 0.002 s; p95 0.002 s; p99 0.004 s; max 0.006 s |
| PersistTaskEvent S | n 200; median 0.004 s; p95 0.006 s; p99 0.007 s; max 0.007 s | n 200; median 0.004 s; p95 0.005 s; p99 0.006 s; max 0.009 s |
| NotifyUser S | n 200; median 0.002 s; p95 0.003 s; p99 0.003 s; max 0.008 s | n 200; median 0.002 s; p95 0.003 s; p99 0.008 s; max 0.010 s |
| CreateChildTasks S | n 100; median 0.044 s; p95 0.052 s; p99 0.060 s; max 0.063 s | n 100; median 0.050 s; p95 0.058 s; p99 0.073 s; max 0.717 s |
| RequestReview S | n 200; median 0.003 s; p95 0.004 s; p99 0.006 s; max 0.007 s | n 200; median 0.003 s; p95 0.003 s; p99 0.004 s; max 0.004 s |
| RecordRun S | n 200; median 0.008 s; p95 0.019 s; p99 0.022 s; max 0.023 s | n 200; median 0.008 s; p95 0.019 s; p99 0.021 s; max 0.022 s |
| RecordReview S | n 200; median 0.004 s; p95 0.005 s; p99 0.006 s; max 0.006 s | n 200; median 0.004 s; p95 0.005 s; p99 0.006 s; max 0.010 s |
| LoadSettings S | n 200; median 0.002 s; p95 0.002 s; p99 0.002 s; max 0.003 s | n 200; median 0.002 s; p95 0.002 s; p99 0.004 s; max 0.005 s |
| RecordPrecedent S | n 100; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.114 s | n 100; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.006 s |
| ReadBlockFacts S | n 200; median 0.004 s; p95 0.008 s; p99 0.009 s; max 0.010 s | n 200; median 0.005 s; p95 0.009 s; p99 0.010 s; max 0.010 s |
| ChooseBlockHandler S | n 200; median 0.000 s; p95 0.000 s; p99 0.000 s; max 0.000 s | n 200; median 0.000 s; p95 0.000 s; p99 0.000 s; max 0.000 s |
| CaptureRegulationVersion S | n 200; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.005 s | n 200; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.005 s |
| MachineLiveness S | n 200; median 0.007 s; p95 0.010 s; p99 0.012 s; max 0.014 s | n 200; median 0.008 s; p95 0.010 s; p99 0.012 s; max 0.014 s |
| PrepareWorkspace S | n 100; median 1.818 s; p95 1.910 s; p99 1.974 s; max 2.094 s | n 100; median 1.973 s; p95 2.087 s; p99 2.176 s; max 2.189 s |
| InspectWorkspace S | n 100; median 0.516 s; p95 0.564 s; p99 0.604 s; max 0.615 s | n 100; median 0.553 s; p95 0.579 s; p99 0.621 s; max 0.682 s |
| StopExecution S | n 100; median 0.379 s; p95 0.419 s; p99 0.445 s; max 0.447 s | n 100; median 0.410 s; p95 0.440 s; p99 0.470 s; max 0.494 s |
| UploadResults S | n 100; median 0.051 s; p95 0.407 s; p99 0.416 s; max 0.442 s | n 100; median 0.046 s; p95 0.394 s; p99 0.411 s; max 0.416 s |
| PublishArtifacts S | n 50; median 0.900 s; p95 0.970 s; p99 1.198 s; max 1.198 s | n 50; median 1.075 s; p95 1.145 s; p99 1.157 s; max 1.157 s |
| CleanupWorkspace S | n 100; median 1.692 s; p95 2.213 s; p99 2.251 s; max 2.252 s | n 100; median 1.817 s; p95 2.474 s; p99 2.511 s; max 2.590 s |
| SweepExecutionFolders S | n 15; median 0.726 s; p95 0.834 s; p99 0.834 s; max 0.834 s | n 15; median 0.752 s; p95 0.935 s; p99 0.935 s; max 0.935 s |
| ReconcileMachine S | n 25; median 0.009 s; p95 0.011 s; p99 0.011 s; max 0.011 s | n 25; median 0.010 s; p95 0.012 s; p99 0.014 s; max 0.014 s |
| MonitorExecution heartbeat gap | n 28; median 2.289 s; p95 2.302 s; p99 2.302 s; max 2.302 s | n 268; median 2.301 s; p95 2.321 s; p99 2.333 s; max 2.339 s |
| RunAutomatedChecks heartbeat gap | n 28; median 5.001 s; p95 5.012 s; p99 5.012 s; max 5.012 s | n 296; median 5.002 s; p95 5.014 s; p99 5.015 s; max 5.015 s |
| AskQuestionGate S | n 200; median 0.009 s; p95 0.015 s; p99 0.019 s; max 0.063 s | n 200; median 0.010 s; p95 0.016 s; p99 0.018 s; max 0.020 s |
| Worker heartbeat lateness at the API (arrival gap minus 1 s) | n 89; median 0.012 s; p95 0.077 s; p99 3.126 s; max 3.126 s | n 306; median 0.012 s; p95 1.052 s; p99 3.074 s; max 10.137 s |
| Stop order to confirmation, activity path | no samples | n 40; median 1.012 s; p95 24.269 s; p99 55.599 s; max 55.599 s |
| Stop order to confirmation, heartbeat path | no samples | n 40; median 11.112 s; p95 12.166 s; p99 18.925 s; max 18.925 s |
| Worker restart to first poll | n 10; median 1.042 s; p95 1.083 s; p99 1.083 s; max 1.083 s | no samples |

## Machine load during the run

The measurements ran under the machine's normal working load, by the owner's decision (2 Dec): the timeouts must hold in real conditions, so an Android emulator, game engines and other agents' programs were not stopped. The pre-flight refused only battery power and another test or measurement run; background load was recorded, never a reason to refuse. The values above include this load; the margins of the rules R-* are applied on top of it.

At start (2026-12-02T06:09:18.158Z): 24 logical CPUs; CPU load samples 23, 17, 20, 31, 11 percent (mean 20.4, peak 31). Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: qemu-system-x86_64 (pid 17520) 48 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; System (pid 4) 16 percent CPU; Docker Desktop#3 (pid 20668) 16 percent CPU: "C:\Program Files\Docker\Docker\frontend\Docker Desktop.exe" --type=renderer --user-data-dir="C:\Users\Mikh...; explorer (pid 2536) 16 percent CPU: C:\WINDOWS\Explorer.EXE; Docker Desktop#1 (pid 12360) 10 percent CPU: "C:\Program Files\Docker\Docker\frontend\Docker Desktop.exe" --type=gpu-process --user-data-dir="C:\Users\M...; WmiPrvSE#3 (pid 5380) 10 percent CPU; vmmemWSL (pid 23492) 5 percent CPU; DCv2 (pid 19900) 5 percent CPU: "C:\Program Files\WindowsApps\9426MICRO-STARINTERNATION.MSICenter_2.0.76.0_x64__kzh8wxbdkxb8p\DCv2\DCv2.exe...; NVDisplay.Container (pid 3052) 5 percent CPU; netsimd (pid 16572) 5 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\netsimd.exe --host-dns=192.168.2.2,fd1c:5fad:aa1c::1; csrss#1 (pid 1588) 5 percent CPU; steam (pid 16440) 5 percent CPU: "C:\Program Files (x86)\Steam\steam.exe" -silent.

At start (2026-12-02T10:15:15.752Z): 24 logical CPUs; CPU load samples 16, 8, 9, 14, 17 percent (mean 12.8, peak 17). Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: qemu-system-x86_64 (pid 17520) 60 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; svchost#63 (pid 2484) 38 percent CPU; bun#4 (pid 12384) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; WmiPrvSE#3 (pid 22840) 5 percent CPU.

Per case: the machine's CPU use over the case (mean and the highest 2-second reading; it includes this run's own processes and the busy-regime spinners), the mean use by processes outside this run, and the five busiest processes outside it (share of the whole machine; a process that started and ended inside the case is not seen). The Docker Desktop processes and `vmmemWSL` carry this run's own PostgreSQL and Temporal containers, so they are part of the measured stack and not background load.

| Case | Regime | CPU mean | CPU max | Outside the run, mean | Busiest outside the run |
|---|---|---|---|---|---|
| PrepareTask | idle | 17% | 19% | 12.9% | vmmemWSL 6.9%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.5% |
| PrepareTask | busy | 30% | 32% | 15.3% | vmmemWSL 7.4%, qemu-system-x86_64.exe 2.4%, MsMpEng.exe 1.7%, com.docker.backend.exe 1.5% |
| ResolveDependencies | idle | 15% | 17% | 11.9% | vmmemWSL 6.4%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.8% |
| ResolveDependencies | busy | 26% | 33% | 14.2% | vmmemWSL 7.0%, qemu-system-x86_64.exe 2.4%, com.docker.backend.exe 2.1%, MsMpEng.exe 1.2% |
| SelectAgent | idle | 15% | 17% | 11.6% | vmmemWSL 6.3%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.7% |
| SelectAgent | busy | 29% | 31% | 16.1% | vmmemWSL 9.6%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.3%, com.docker.backend.exe 1.1% |
| ReadDecision | idle | 15% | 16% | 11.8% | vmmemWSL 6.0%, qemu-system-x86_64.exe 2.9%, MsMpEng.exe 1.3%, com.docker.backend.exe 0.5% |
| ReadDecision | busy | 28% | 29% | 16.3% | vmmemWSL 9.5%, qemu-system-x86_64.exe 2.9%, MsMpEng.exe 1.7%, com.docker.backend.exe 0.7% |
| RecordDecisionOutcome | idle | 19% | 21% | 13.7% | vmmemWSL 7.1%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.5%, Memory Compression 0.7% |
| RecordDecisionOutcome | busy | 29% | 30% | 16.8% | vmmemWSL 9.9%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.9%, com.docker.backend.exe 0.9% |
| PersistTaskEvent | idle | 15% | 15% | 12.1% | vmmemWSL 5.9%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.3%, com.docker.backend.exe 0.4% |
| PersistTaskEvent | busy | 28% | 32% | 15.1% | vmmemWSL 8.0%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.5%, com.docker.backend.exe 1.3% |
| NotifyUser | idle | 15% | 15% | 11.2% | vmmemWSL 5.1%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.4%, com.docker.backend.exe 0.3% |
| NotifyUser | busy | 29% | 36% | 16.8% | vmmemWSL 8.2%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 2.6%, MsMpEng.exe 1.5% |
| CreateChildTasks | idle | 11% | 13% | 8.5% | vmmemWSL 3.9%, qemu-system-x86_64.exe 2.4%, com.docker.backend.exe 0.9%, MsMpEng.exe 0.5% |
| CreateChildTasks | busy | 26% | 28% | 13.7% | vmmemWSL 5.8%, qemu-system-x86_64.exe 2.6%, com.docker.backend.exe 2.0%, MsMpEng.exe 1.3% |
| RequestReview | idle | 17% | 19% | 13.2% | vmmemWSL 6.0%, qemu-system-x86_64.exe 3.1%, MsMpEng.exe 2.3%, com.docker.backend.exe 0.5% |
| RequestReview | busy | 28% | 29% | 15.4% | vmmemWSL 7.7%, qemu-system-x86_64.exe 3.0%, MsMpEng.exe 1.7%, com.docker.backend.exe 1.3% |
| RecordRun | idle | 15% | 16% | 12.1% | vmmemWSL 5.6%, qemu-system-x86_64.exe 3.1%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.7% |
| RecordRun | busy | 28% | 29% | 15.1% | vmmemWSL 7.8%, qemu-system-x86_64.exe 3.0%, com.docker.backend.exe 1.7%, MsMpEng.exe 1.3% |
| RecordReview | idle | 12% | 17% | 10.1% | vmmemWSL 4.3%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.1%, browser.exe 0.4% |
| RecordReview | busy | 29% | 30% | 16.2% | vmmemWSL 7.8%, qemu-system-x86_64.exe 3.0%, com.docker.backend.exe 1.6%, MsMpEng.exe 1.4% |
| LoadSettings | idle | 14% | 20% | 10.6% | vmmemWSL 5.4%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 0.9%, com.docker.backend.exe 0.5% |
| LoadSettings | busy | 26% | 32% | 14.3% | vmmemWSL 6.8%, qemu-system-x86_64.exe 2.6%, com.docker.backend.exe 2.4%, MsMpEng.exe 1.0% |
| RecordPrecedent | idle | 13% | 13% | 10.0% | vmmemWSL 4.9%, qemu-system-x86_64.exe 2.5%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.5% |
| RecordPrecedent | busy | 29% | 29% | 16.3% | vmmemWSL 8.7%, qemu-system-x86_64.exe 2.9%, MsMpEng.exe 1.4%, com.docker.backend.exe 1.4% |
| ReadBlockFacts | idle | 11% | 16% | 8.5% | vmmemWSL 3.5%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 0.6%, com.docker.backend.exe 0.4% |
| ReadBlockFacts | busy | 28% | 29% | 15.9% | vmmemWSL 9.5%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.3%, com.docker.backend.exe 1.0% |
| ChooseBlockHandler | idle | 13% | 16% | 9.9% | vmmemWSL 4.5%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.4% |
| ChooseBlockHandler | busy | 26% | 28% | 14.1% | vmmemWSL 8.4%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 1.3%, com.docker.backend.exe 0.7% |
| CaptureRegulationVersion | idle | 11% | 16% | 8.8% | vmmemWSL 3.5%, qemu-system-x86_64.exe 2.6%, MsMpEng.exe 0.7%, com.docker.backend.exe 0.5% |
| CaptureRegulationVersion | busy | 28% | 30% | 15.3% | vmmemWSL 7.8%, qemu-system-x86_64.exe 3.0%, com.docker.backend.exe 1.6%, MsMpEng.exe 1.2% |
| MachineLiveness | idle | 14% | 15% | 11.2% | vmmemWSL 5.6%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.7% |
| MachineLiveness | busy | 30% | 32% | 16.8% | vmmemWSL 7.8%, com.docker.backend.exe 3.6%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.1% |
| PrepareWorkspace | idle | 17% | 25% | 11.4% | MsMpEng.exe 4.7%, qemu-system-x86_64.exe 2.6%, SearchIndexer.exe 0.9%, vmmemWSL 0.8% |
| PrepareWorkspace | busy | 29% | 34% | 15.0% | MsMpEng.exe 4.6%, vmmemWSL 3.9%, qemu-system-x86_64.exe 2.7%, SearchIndexer.exe 0.9% |
| InspectWorkspace | idle | 14% | 17% | 8.6% | MsMpEng.exe 2.8%, qemu-system-x86_64.exe 2.5%, vmmemWSL 1.2%, System 0.5% |
| InspectWorkspace | busy | 27% | 31% | 12.8% | vmmemWSL 4.0%, MsMpEng.exe 3.2%, qemu-system-x86_64.exe 2.6%, com.docker.backend.exe 0.8% |
| StopExecution | idle | 16% | 21% | 9.9% | MsMpEng.exe 3.5%, qemu-system-x86_64.exe 2.8%, vmmemWSL 0.9%, System 0.6% |
| StopExecution | busy | 28% | 39% | 14.0% | vmmemWSL 4.2%, MsMpEng.exe 3.6%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 0.7% |
| UploadResults | idle | 13% | 16% | 7.1% | qemu-system-x86_64.exe 2.7%, vmmemWSL 1.5%, System 0.7%, MsMpEng.exe 0.6% |
| UploadResults | busy | 26% | 28% | 10.5% | vmmemWSL 4.2%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 1.2%, MsMpEng.exe 0.6% |
| PublishArtifacts | idle | 14% | 20% | 8.8% | MsMpEng.exe 3.1%, qemu-system-x86_64.exe 2.7%, vmmemWSL 0.8%, SearchIndexer.exe 0.5% |
| PublishArtifacts | busy | 27% | 35% | 13.2% | vmmemWSL 4.1%, MsMpEng.exe 3.3%, qemu-system-x86_64.exe 2.5%, com.docker.backend.exe 0.7% |
| CleanupWorkspace | idle | 14% | 20% | 8.7% | MsMpEng.exe 2.9%, qemu-system-x86_64.exe 2.7%, vmmemWSL 0.7%, System 0.5% |
| CleanupWorkspace | busy | 27% | 33% | 12.9% | vmmemWSL 3.6%, MsMpEng.exe 3.1%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 1.0% |
| SweepExecutionFolders | idle | 18% | 23% | 13.8% | MsMpEng.exe 6.9%, qemu-system-x86_64.exe 2.7%, vmmemWSL 1.0%, System 0.9% |
| SweepExecutionFolders | busy | 32% | 34% | 18.5% | MsMpEng.exe 8.0%, vmmemWSL 3.5%, qemu-system-x86_64.exe 2.8%, System 1.2% |
| ReconcileMachine | idle | 15% | 15% | 9.7% | vmmemWSL 4.0%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.3%, com.docker.backend.exe 0.5% |
| ReconcileMachine | busy | 29% | 29% | 16.8% | vmmemWSL 8.7%, qemu-system-x86_64.exe 3.2%, svchost.exe 1.5%, MsMpEng.exe 1.2% |
| MonitorExecution | idle | 10% | 20% | 6.1% | qemu-system-x86_64.exe 2.8%, MsMpEng.exe 0.9%, vmmemWSL 0.7%, System 0.4% |
| RunAutomatedChecks | idle | 10% | 20% | 6.1% | qemu-system-x86_64.exe 2.8%, MsMpEng.exe 0.9%, vmmemWSL 0.7%, System 0.4% |
| MonitorExecution | busy | 23% | 40% | 9.5% | vmmemWSL 3.7%, qemu-system-x86_64.exe 2.5%, MsMpEng.exe 0.9%, com.docker.backend.exe 0.8% |
| RunAutomatedChecks | busy | 23% | 40% | 9.5% | vmmemWSL 3.7%, qemu-system-x86_64.exe 2.5%, MsMpEng.exe 0.9%, com.docker.backend.exe 0.8% |
| restart | idle | 9% | 11% | 5.5% | qemu-system-x86_64.exe 2.4%, vmmemWSL 0.8%, com.docker.backend.exe 0.4%, svchost.exe 0.4% |
| stop orders | busy | 26% | 53% | 13.2% | vmmemWSL 6.0%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.3%, com.docker.backend.exe 1.2% |
| AskQuestionGate | idle | 15% | 17% | 12.0% | vmmemWSL 5.2%, qemu-system-x86_64.exe 3.1%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.6%, svchost.exe 0.3% |
| AskQuestionGate | busy | 32% | 37% | 17.8% | vmmemWSL 7.9%, qemu-system-x86_64.exe 2.9%, MsMpEng.exe 1.8%, com.docker.backend.exe 1.6%, System 1.3% |

Cases with a large spread (slowest sample more than 3 times the median):

- PrepareTask S, idle: max 0.029 s against median 0.003 s (8.5 times). Load of the case: CPU mean 17%, max 19%; busiest outside the run: vmmemWSL 6.9%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.5%.
- ResolveDependencies S, busy: max 0.030 s against median 0.008 s (3.6 times). Load of the case: CPU mean 26%, max 33%; busiest outside the run: vmmemWSL 7.0%, qemu-system-x86_64.exe 2.4%, com.docker.backend.exe 2.1%, MsMpEng.exe 1.2%.
- RecordDecisionOutcome S, idle: max 0.007 s against median 0.002 s (4.4 times). Load of the case: CPU mean 19%, max 21%; busiest outside the run: vmmemWSL 7.1%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.5%, Memory Compression 0.7%.
- RecordDecisionOutcome S, busy: max 0.006 s against median 0.002 s (3.7 times). Load of the case: CPU mean 29%, max 30%; busiest outside the run: vmmemWSL 9.9%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.9%, com.docker.backend.exe 0.9%.
- NotifyUser S, idle: max 0.008 s against median 0.002 s (3.6 times). Load of the case: CPU mean 15%, max 15%; busiest outside the run: vmmemWSL 5.1%, qemu-system-x86_64.exe 2.8%, MsMpEng.exe 1.4%, com.docker.backend.exe 0.3%.
- NotifyUser S, busy: max 0.010 s against median 0.002 s (4.1 times). Load of the case: CPU mean 29%, max 36%; busiest outside the run: vmmemWSL 8.2%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 2.6%, MsMpEng.exe 1.5%.
- CreateChildTasks S, busy: max 0.717 s against median 0.050 s (14.3 times). Load of the case: CPU mean 26%, max 28%; busiest outside the run: vmmemWSL 5.8%, qemu-system-x86_64.exe 2.6%, com.docker.backend.exe 2.0%, MsMpEng.exe 1.3%.
- RecordPrecedent S, idle: max 0.114 s against median 0.003 s (38.1 times). Load of the case: CPU mean 13%, max 13%; busiest outside the run: vmmemWSL 4.9%, qemu-system-x86_64.exe 2.5%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.5%.
- ChooseBlockHandler S, idle: max 0.000 s against median 0.000 s (11.0 times). Load of the case: CPU mean 13%, max 16%; busiest outside the run: vmmemWSL 4.5%, qemu-system-x86_64.exe 2.7%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.4%.
- UploadResults S, idle: max 0.442 s against median 0.051 s (8.7 times). Load of the case: CPU mean 13%, max 16%; busiest outside the run: qemu-system-x86_64.exe 2.7%, vmmemWSL 1.5%, System 0.7%, MsMpEng.exe 0.6%.
- UploadResults S, busy: max 0.416 s against median 0.046 s (9.1 times). Load of the case: CPU mean 26%, max 28%; busiest outside the run: vmmemWSL 4.2%, qemu-system-x86_64.exe 2.7%, com.docker.backend.exe 1.2%, MsMpEng.exe 0.6%.
- AskQuestionGate S, idle: max 0.063 s against median 0.009 s (6.7 times). Load of the case: CPU mean 15%, max 17%; busiest outside the run: vmmemWSL 5.2%, qemu-system-x86_64.exe 3.1%, MsMpEng.exe 1.2%, com.docker.backend.exe 0.6%, svchost.exe 0.3%.

## Live runs

Real Claude runs through the real adapter, the real `raf exec` runner and the real `claude` program, on an invented tiny repository; the chief engineer runs go through the real Control Worker steps over a disposable database. A step is a sample of its activity only when it succeeded and its run finished. Tokens are what the adapter reports; a figure it did not report is not counted as zero.

| Run | Role | Model | Status | Wall s | Tokens in | Tokens out | Outcome |
|---|---|---|---|---|---|---|---|
| I1 | implement | haiku | finished | 33.374 | 441734 | 3027 | collected |
| I2 | implement | haiku | finished | 39.856 | 493830 | 3660 | collected |
| I3 | implement | haiku | finished | 34.792 | 441148 | 3442 | collected |
| I4 | implement | haiku | finished | 23.571 | 290777 | 53 | died |
| R1 | review | haiku | finished | 23.228 | 284835 | 1303 | review |
| R2 | review | haiku | finished | 25.204 | 285330 | 1767 | review |
| S1 | settle | haiku | finished | 21.087 | 236546 | 1263 | settled |
| P1 | plan | haiku | finished | 18.744 | 93405 | 1111 | schemaFinding |
| C1 | chief_engineer | claude-opus-5-5 | finished | 15.717 | 93925 | 327 | answered |
| C3 | chief_engineer | claude-opus-5-5 | finished | 18.047 | 94479 | 492 | answered |
| C4 | chief_engineer | claude-opus-5-5 | finished | 17.857 | 94465 | 501 | answered |

Tokens per role (sum of the figures the adapter gave; the count says how many runs gave one):

- implement: 4 runs, input 1667489, output 10182 tokens (given by 4 and 4 of the runs).
- review: 2 runs, input 570165, output 3070 tokens (given by 2 and 2 of the runs).
- settle: 1 runs, input 236546, output 1263 tokens (given by 1 and 1 of the runs).
- plan: 1 runs, input 93405, output 1111 tokens (given by 1 and 1 of the runs).
- chief_engineer: 3 runs, input 282869, output 1320 tokens (given by 3 and 3 of the runs).

Samples of the live activities, seconds:

| Sample | n | Median | p95 | Max |
|---|---|---|---|---|
| StartAgentExecution | 8 | 1.010 | 1.819 | 1.819 |
| CollectResults | 8 | 0.002 | 0.016 | 0.016 |
| AskChiefEngineer | 7 | 0.340 | 1.840 | 1.840 |
| AnswerBlock | 16 | 0.323 | 1.786 | 1.786 |
| chiefEngineerRunS | 3 | 17.857 | 18.047 | 18.047 |

Live samples with a large spread (slowest more than 3 times the median):

- CollectResults: max 0.016 s against median 0.002 s (8.0 times); the slowest sample is from run I1.
- AskChiefEngineer: max 1.840 s against median 0.340 s (5.4 times); the slowest sample is from run C1.
- AnswerBlock: max 1.786 s against median 0.323 s (5.5 times); the slowest sample is from run C4.

Background load at the start of the live runs (2026-12-02T09:53:34.852Z): 24 logical CPUs, CPU mean 6.6%, peak 12%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: qemu-system-x86_64 (pid 17520) 44 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; svchost#63 (pid 2484) 11 percent CPU; WmiPrvSE#3 (pid 20444) 11 percent CPU; System (pid 4) 11 percent CPU; svchost#41 (pid 4812) 5 percent CPU; dwm (pid 2052) 5 percent CPU.

Machine CPU use over the live runs (the runs' own processes included): 64 readings, mean 7.7%, highest 15%; most console windows seen at once: 1.

Background load at the start of the live runs (2026-12-02T10:55:12.197Z): 24 logical CPUs, CPU mean 39.4%, peak 53%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: MsMpEng (pid 5116) 442 percent CPU; node#6 (pid 16452) 79 percent CPU: node  ../.tmp/stress.ts 30 24 ; qemu-system-x86_64 (pid 17520) 42 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; System (pid 4) 15 percent CPU; WmiPrvSE#3 (pid 20960) 10 percent CPU; csrss#1 (pid 1588) 10 percent CPU; conhost#30 (pid 1616) 5 percent CPU; bun#4 (pid 12384) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; bun#2 (pid 17824) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; gamingservices (pid 6280) 5 percent CPU.

Background load at the start of the live runs (2026-12-02T10:56:44.964Z): 24 logical CPUs, CPU mean 38.4%, peak 47%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: MsMpEng (pid 5116) 326 percent CPU; qemu-system-x86_64 (pid 17520) 63 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; node#6 (pid 16452) 21 percent CPU: node  ../.tmp/stress.ts 30 24 ; csrss#1 (pid 1588) 15 percent CPU; WmiPrvSE#3 (pid 27636) 10 percent CPU; dwm (pid 2052) 10 percent CPU; System (pid 4) 10 percent CPU; vmmemWSL (pid 23492) 5 percent CPU; svchost#46 (pid 5020) 5 percent CPU; claude (pid 4012) 5 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --dangerously-load-development-channels plugin:telegram-hub@telegram...; gamingservices (pid 6280) 5 percent CPU; bun#4 (pid 12384) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts.

Background load at the start of the live runs (2026-12-02T11:01:03.848Z): 24 logical CPUs, CPU mean 9.8%, peak 18%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: svchost#63 (pid 2484) 91 percent CPU; qemu-system-x86_64 (pid 17520) 53 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; MsMpEng (pid 5116) 26 percent CPU; WmiPrvSE#3 (pid 26852) 10 percent CPU.

Background load at the start of the live runs (2026-12-02T11:04:30.221Z): 24 logical CPUs, CPU mean 16.0%, peak 18%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: vmmemWSL (pid 23492) 103 percent CPU; qemu-system-x86_64 (pid 17520) 54 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; claude (pid 4012) 10 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --dangerously-load-development-channels plugin:telegram-hub@telegram...; System (pid 4) 5 percent CPU; wsl#3 (pid 23900) 5 percent CPU: C:\WINDOWS\System32\wsl.exe -d docker-desktop -e /usr/bin/vpnkit-bridge --pid-file=/run/vpnkit-bridge.pid g...; WmiPrvSE#3 (pid 26852) 5 percent CPU.

Background load at the start of the live runs (2026-12-02T11:18:00.541Z): 24 logical CPUs, CPU mean 10.6%, peak 19%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: MsMpEng (pid 5116) 45 percent CPU; qemu-system-x86_64 (pid 17520) 28 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; svchost#65 (pid 5072) 22 percent CPU; WmiPrvSE#3 (pid 22120) 11 percent CPU; System (pid 4) 11 percent CPU; node#8 (pid 11748) 11 percent CPU: C:\nvm4w\nodejs\node.exe --use-largepages=off --trace-event-file-pattern=node_trace.${rotation}.log --v8-po...; svchost#1 (pid 1268) 5 percent CPU; lsass (pid 1756) 5 percent CPU; browser#6 (pid 22740) 5 percent CPU: "C:\Program Files\Yandex\YandexBrowser\Application\browser.exe" --type=renderer --user-id=F607DA7B-53A5-413....

Background load at the start of the live runs (2026-12-02T11:19:00.966Z): 24 logical CPUs, CPU mean 7.0%, peak 20%. Programs open that load a machine: qemu-system-x86_64.exe (pid 17520). Busiest processes: qemu-system-x86_64 (pid 17520) 70 percent CPU: C:\Users\Mikhail\AppData\Local\Android\Sdk\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe -avd lasttra...; vmmemWSL (pid 23492) 10 percent CPU; System (pid 4) 5 percent CPU; WmiPrvSE#3 (pid 22120) 5 percent CPU.

Machine CPU use over the live runs (the runs' own processes included): 81 readings, mean 25.5%, highest 43%; most console windows seen at once: 1.

## Stand-ins and limits of this run

- Artifact upload: the API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content` (api.md lists them; `api/handlers` has none). UploadResults was timed against a stand-in that checksums the bytes and writes them to one file, so its S is without the server's own database work. Measure it again when the handlers exist.
- The pull request step of PublishArtifacts is not timed (it needs a real private GitHub repository); only the push to a local bare remote is.
- RecordPrecedent writes through RegistryService and does not embed (the embedding is the API's background pass), so its S is a database write, not the embedder's 110 ms.
- The stop-order phase calls the real stop effect (`createStopRunEffect`, `temporalStop`) in the driver's process against the real Control Worker process (which serves the workflow that carries the order to the machine) and the real executor; the relay's own outbox loop is not in the timing.
- Heartbeat gaps are taken at the activity's own heartbeat call (the SDK offers no interceptor for it in this version); the SDK's throttle only spaces what it forwards, so the accepted gaps are at least these.
- The Temporal server runs in a container: Q (queue wait) was recorded as observed only, from the server's scheduled time, and is not an input of any rule. R-Q uses the restart-to-first-poll time.

## Findings of the run

None recorded.


Sample file: `E:\Github\reginleif-agent-factory\.tmp\p4m-run\samples.jsonl`. The sample and window files of one run hold everything above.
