# Measurement of the start-required settings (package 11)

Report id: `act-measurement-2026-12-13`. Every value written to the settings table carries the source `measure:act-measurement-2026-12-13` (measured or derived) or `owner:2026-12-01` (an owner's choice), in the column `settings.source` (migration 0018).

Owner decision of 2 Dec (source `owner:2026-12-02`): registry.gateTimeoutMs 5000 ms, gpu.maxSeconds 7200 s, and the max_run_seconds ceiling 7200 s. The first two are settings rows with that source; the ceiling is a limit of the execution policy, not a settings row, and only sets act.MonitorExecution.S. The keys that depend on them (act.AskQuestionGate.S and .C, act.MonitorExecution.S, act.RunGpuJob.S and .H) are derived from them by the rules.

Machine: 24 logical CPUs (13th Gen Intel(R) Core(TM) i7-13700KF), 64 GiB, win32. Node v24.16.0. PostgreSQL 16, the real Temporal server on wall-clock time (namespace `af-measure`), the real API, the real executor as its own process with real Git over a disposable repository of 2,000 files and a local bare remote, the stand-in agent under the real runner.

Status counts: measured 35, derived 42, owner 12 (CheckBaseMerge.S, .Q and .C added by the re-measurement of phase 5a, section below).

Regimes: `idle` is the run without added load; `busy` adds two processes that spin on one CPU core each and a third that writes to the stack's PostgreSQL as fast as it can. The rules use the busy figures; idle ones are recorded below. Both regimes ran under the machine's normal working load (section Machine load during the run): the figures, and every value derived from them, include it.

## Values

| Key | Value | Status | Rule | n | Statistic | Regime | How |
|---|---|---|---|---|---|---|---|
| `act.PrepareTask.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.004861; clamp(ceil(5 x 0.004861 = 0.024305), 2, 9) = 2 |
| `act.PrepareTask.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.ResolveDependencies.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.045533; clamp(ceil(5 x 0.045533 = 0.227667), 2, 9) = 2 |
| `act.ResolveDependencies.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.SelectAgent.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.031624; clamp(ceil(5 x 0.031624 = 0.158121), 2, 9) = 2 |
| `act.SelectAgent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.ReadDecision.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.007532; clamp(ceil(5 x 0.007532 = 0.037659), 2, 9) = 2 |
| `act.ReadDecision.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordDecisionOutcome.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.012485; clamp(ceil(5 x 0.012485 = 0.062425), 2, 9) = 2 |
| `act.RecordDecisionOutcome.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.PersistTaskEvent.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.065275; clamp(ceil(5 x 0.065275 = 0.326377), 2, 9) = 2 |
| `act.PersistTaskEvent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 (outage pace: at least 1 s) |
| `act.NotifyUser.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.007077; clamp(ceil(5 x 0.007077 = 0.035387), 2, 9) = 2 |
| `act.NotifyUser.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.CreateChildTasks.S` | `2` | measured | R-S-local | 100 | p99 of 100 | busy | p99 of 100 = 0.117828; clamp(ceil(5 x 0.117828 = 0.589142), 2, 9) = 2 |
| `act.CreateChildTasks.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RequestReview.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.022604; clamp(ceil(5 x 0.022604 = 0.113019), 2, 9) = 2 |
| `act.RequestReview.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordRun.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.049711; clamp(ceil(5 x 0.049711 = 0.248557), 2, 9) = 2 |
| `act.RecordRun.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.RecordReview.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.08291; clamp(ceil(5 x 0.08291 = 0.414551), 2, 9) = 2 |
| `act.RecordReview.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.LoadSettings.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.009946; clamp(ceil(5 x 0.009946 = 0.049731), 2, 9) = 2 |
| `act.RecordPrecedent.S` | `2` | measured | R-S-local | 100 | p99 of 100 | busy | p99 of 100 = 0.013267; clamp(ceil(5 x 0.013267 = 0.066335), 2, 9) = 2 |
| `act.RecordPrecedent.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.AskQuestionGate.S` | `6` | derived | R-derived-by-setting | 200 | p99 of 200 | busy | ceil(registry.gateTimeoutMs 5000 / 1000) + DB margin ceil(5 x p99 of 200 0.078905) = 5 + 1 = 6 |
| `act.AskQuestionGate.C` | `18` | derived | R-C | 0 | n/a | n/a | 3 x S 6 = 18 |
| `act.ReadBlockFacts.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.011972; clamp(ceil(5 x 0.011972 = 0.059859), 2, 9) = 2 |
| `act.ChooseBlockHandler.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.00003; clamp(ceil(5 x 0.00003 = 0.000149), 2, 9) = 2 |
| `act.CaptureRegulationVersion.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.003788; clamp(ceil(5 x 0.003788 = 0.018938), 2, 9) = 2 |
| `act.CaptureRegulationVersion.C` | `6` | derived | R-C | 0 | n/a | n/a | 3 x S 2 = 6 |
| `act.AskChiefEngineer.S` | `12` | measured | R-S-live | 14 | 3 x max of 14 | n/a | max(10, ceil(3 x max 3.712 = 11.136)) = 12 |
| `act.AskChiefEngineer.C` | `36` | derived | R-C | 0 | n/a | n/a | 3 x S 12 = 36 |
| `act.AnswerBlock.S` | `20` | measured | R-S-live | 16 | 3 x max of 16 | n/a | max(10, ceil(3 x max 6.508 = 19.524)) = 20 |
| `act.AnswerBlock.C` | `60` | derived | R-C | 0 | n/a | n/a | 3 x S 20 = 60 |
| `act.PrepareWorkspace.S` | `17` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 3.210102; max(10, ceil(5 x 3.210102 = 16.050512)) = 17 |
| `act.PrepareWorkspace.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.PrepareWorkspace.C` | `371` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 17 = 371 |
| `act.InspectWorkspace.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 0.765522; max(10, ceil(5 x 0.765522 = 3.827611)) = 10 |
| `act.InspectWorkspace.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.StartAgentExecution.S` | `19` | measured | R-S-machine+adapter | 108 | p99 of 100 of the whole activity + 3 x max of 8 real adapter starts | busy | whole activity p99 of 100 = 0.051036; ceil(5 x 0.051036 = 0.255179) = 1; plus the real adapter's start, ceil(3 x max 5.972 = 17.916) = 18; max(10, 1 + 18) = 19 |
| `act.StartAgentExecution.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.StartAgentExecution.C` | `377` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 19 = 377 |
| `act.MonitorExecution.S` | `7200` | derived | R-derived-by-setting | 0 | n/a | n/a | longest run the policy allows (max_run_seconds ceiling 7200); no margin: S >= the ceiling |
| `act.MonitorExecution.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.MonitorExecution.H` | `18` | measured | R-H | 208 | p99 of 208 | busy | beat gap p99 of 208 = 3.435641; max(15, ceil(5 x 3.435641 = 17.178207)) = 18; SDK throttle point: H - min(0.8 x H, 60) = 3.6 >= gap 3.435641 |
| `act.StopExecution.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 1.213102; max(10, ceil(5 x 1.213102 = 6.065508)) = 10 |
| `act.StopExecution.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.StopExecution.C` | `350` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 10 = 350 |
| `act.CollectResults.S` | `38` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 7.579852; max(10, ceil(5 x 7.579852 = 37.899261)) = 38 |
| `act.CollectResults.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.CollectResults.C` | `434` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 38 = 434 |
| `act.UploadResults.S` | `10` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 0.640691; max(10, ceil(5 x 0.640691 = 3.203453)) = 10 |
| `act.UploadResults.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.UploadResults.C` | `350` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 10 = 350 |
| `act.RunAutomatedChecks.S` | `1810` | derived | R-derived-by-setting | 0 | n/a | n/a | checkTimeoutSeconds 1800 + margin 10 (the R-S-machine floor) = 1810 |
| `act.RunAutomatedChecks.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.RunAutomatedChecks.H` | `26` | measured | R-H | 296 | p99 of 296 | busy | beat gap p99 of 296 = 5.018571; max(15, ceil(5 x 5.018571 = 25.092853)) = 26; SDK throttle point: H - min(0.8 x H, 60) = 5.2 >= gap 5.018571 |
| `act.PublishArtifacts.S` | `262` | measured | R-S-machine | 50 | max of 50 | busy | max of 50 = 52.22122; max(10, ceil(5 x 52.22122 = 261.106099)) = 262 |
| `act.PublishArtifacts.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.PublishArtifacts.C` | `1106` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 262 = 1106 |
| `act.CheckBaseMerge.S` | `10` | measured | R-S-machine | 50 | max of 50 | busy | max of 50 = 0.880761; max(10, ceil(5 x 0.880761 = 4.403805)) = 10 |
| `act.CheckBaseMerge.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.CheckBaseMerge.C` | `350` | derived | R-C | 0 | n/a | n/a | Q 320 + 3 x S 10 = 350 |
| `act.CleanupWorkspace.S` | `44` | measured | R-S-machine | 100 | p99 of 100 | busy | p99 of 100 = 8.707673; max(10, ceil(5 x 8.707673 = 43.538363)) = 44 |
| `act.CleanupWorkspace.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.SweepExecutionFolders.S` | `10` | measured | R-S-machine | 15 | max of 15 | busy | max of 15 = 0.933917; max(10, ceil(5 x 0.933917 = 4.669586)) = 10 |
| `act.SweepExecutionFolders.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.RunGpuJob.S` | `7210` | derived | R-derived-by-setting | 0 | n/a | n/a | gpu.maxSeconds 7200 + margin 10 (the R-S-machine floor) = 7210 |
| `act.RunGpuJob.Q` | `320` | derived | R-Q | 10 | max of 10 | n/a | max(2 x liveness.silenceSeconds 160 = 320, ceil(3 x max restart-to-first-poll 39.509699) = 119) = 320 |
| `act.RunGpuJob.H` | `26` | derived | R-derived-by-setting | 0 | n/a | n/a | no GPU beat is measured (no generator adapter): the larger of the measured heartbeat timeouts, max(18, 26) = 26; gpu.maxSeconds 7200 is set |
| `act.ReconcileMachine.S` | `10` | measured | R-S-machine | 25 | max of 25 | busy | max of 25 = 0.015558; max(10, ceil(5 x 0.015558 = 0.077789)) = 10 |
| `act.MachineLiveness.S` | `2` | measured | R-S-local | 200 | p99 of 200 | busy | p99 of 200 = 0.011805; clamp(ceil(5 x 0.011805 = 0.059026), 2, 9) = 2 |
| `liveness.silenceSeconds` | `160` | measured | R-liveness | 192 | p99 of 192 | busy | jitter p99 of 192 = 28.840938; heartbeatMs 15000; max(3 x 15 = 45, 15 + 5 x 28.840938 = 159.204692) = 159.204692; ceil -> 160 |
| `liveness.intervalSeconds` | `54` | derived | R-liveness | 0 | n/a | n/a | ceil(liveness.silenceSeconds 160 / 3) = 54 |
| `stop.orderSeconds` | `267` | measured | R-stop | 80 | max of 40 (activity), max of 40 (heartbeat) | busy | p99 activity path 5.065877, heartbeat path 88.857982; ceil(3 x 88.857982) = 267; floor heartbeatMs 15000 / 1000 + p99 kill-and-verify 1.213102 -> 17; max = 267 |
| `chiefEngineer.model` | `claude-opus-5-5` | owner | R-owner | 0 | n/a | n/a | owner choice (owner:2026-12-01): claude-opus-5-5 |
| `chiefEngineer.maxSeconds` | `148` | measured | R-chief | 4 | 5 x max of 4 | n/a | max(120, ceil(5 x max 29.469 = 147.345)) = 148 |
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
| PrepareTask S | n 200; median 0.004 s; p95 0.005 s; p99 0.006 s; max 0.029 s | n 200; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.007 s |
| ResolveDependencies S | n 200; median 0.010 s; p95 0.014 s; p99 0.029 s; max 0.051 s | n 200; median 0.009 s; p95 0.015 s; p99 0.046 s; max 0.068 s |
| SelectAgent S | n 200; median 0.020 s; p95 0.025 s; p99 0.030 s; max 0.149 s | n 200; median 0.020 s; p95 0.026 s; p99 0.032 s; max 0.035 s |
| ReadDecision S | n 200; median 0.005 s; p95 0.007 s; p99 0.008 s; max 0.014 s | n 200; median 0.004 s; p95 0.005 s; p99 0.008 s; max 0.016 s |
| RecordDecisionOutcome S | n 200; median 0.002 s; p95 0.003 s; p99 0.010 s; max 2.855 s | n 200; median 0.002 s; p95 0.003 s; p99 0.012 s; max 1.856 s |
| PersistTaskEvent S | n 200; median 0.006 s; p95 0.008 s; p99 0.022 s; max 0.280 s | n 200; median 0.005 s; p95 0.007 s; p99 0.065 s; max 3.014 s |
| NotifyUser S | n 200; median 0.003 s; p95 0.004 s; p99 0.009 s; max 1.068 s | n 200; median 0.003 s; p95 0.004 s; p99 0.007 s; max 0.058 s |
| CreateChildTasks S | n 100; median 0.051 s; p95 0.065 s; p99 0.111 s; max 0.528 s | n 100; median 0.052 s; p95 0.063 s; p99 0.118 s; max 4.103 s |
| RequestReview S | n 200; median 0.017 s; p95 0.020 s; p99 0.024 s; max 0.064 s | n 200; median 0.017 s; p95 0.020 s; p99 0.023 s; max 0.026 s |
| RecordRun S | n 200; median 0.018 s; p95 0.022 s; p99 0.040 s; max 0.069 s | n 200; median 0.018 s; p95 0.021 s; p99 0.050 s; max 0.980 s |
| RecordReview S | n 200; median 0.005 s; p95 0.006 s; p99 0.011 s; max 0.025 s | n 200; median 0.005 s; p95 0.007 s; p99 0.083 s; max 1.730 s |
| LoadSettings S | n 200; median 0.002 s; p95 0.008 s; p99 0.010 s; max 0.050 s | n 200; median 0.002 s; p95 0.008 s; p99 0.010 s; max 0.014 s |
| RecordPrecedent S | n 100; median 0.004 s; p95 0.010 s; p99 1.403 s; max 4.234 s | n 100; median 0.004 s; p95 0.010 s; p99 0.013 s; max 0.482 s |
| AskQuestionGate S | n 200; median 0.012 s; p95 0.022 s; p99 0.043 s; max 0.097 s | n 200; median 0.011 s; p95 0.021 s; p99 0.079 s; max 0.503 s |
| ReadBlockFacts S | n 200; median 0.005 s; p95 0.009 s; p99 0.011 s; max 0.016 s | n 200; median 0.005 s; p95 0.009 s; p99 0.012 s; max 0.014 s |
| ChooseBlockHandler S | n 200; median 0.000 s; p95 0.000 s; p99 0.000 s; max 0.000 s | n 200; median 0.000 s; p95 0.000 s; p99 0.000 s; max 0.000 s |
| CaptureRegulationVersion S | n 200; median 0.003 s; p95 0.004 s; p99 0.005 s; max 0.009 s | n 200; median 0.003 s; p95 0.003 s; p99 0.004 s; max 0.007 s |
| MachineLiveness S | n 200; median 0.009 s; p95 0.010 s; p99 0.013 s; max 0.015 s | n 200; median 0.008 s; p95 0.010 s; p99 0.012 s; max 1.707 s |
| PrepareWorkspace S | n 100; median 2.944 s; p95 8.878 s; p99 9.259 s; max 9.272 s | n 100; median 2.899 s; p95 3.073 s; p99 3.210 s; max 3.632 s |
| InspectWorkspace S | n 100; median 0.612 s; p95 0.679 s; p99 0.715 s; max 0.737 s | n 100; median 0.645 s; p95 0.734 s; p99 0.766 s; max 0.776 s |
| StartAgentExecution S (whole activity, stand-in agent; re-measured, see Whole-activity re-measurement) | n 100; median 0.039 s; p95 0.053 s; p99 0.230 s; max 0.591 s | n 100; median 0.042 s; p95 0.046 s; p99 0.051 s; max 0.066 s |
| CollectResults S (whole activity; re-measured, see Whole-activity re-measurement) | n 100; median 4.966 s; p95 5.811 s; p99 14.642 s; max 20.863 s | n 100; median 5.210 s; p95 6.139 s; p99 7.580 s; max 8.150 s |
| StopExecution S | n 100; median 0.731 s; p95 0.800 s; p99 0.850 s; max 1.009 s | n 100; median 0.747 s; p95 0.830 s; p99 1.213 s; max 3.008 s |
| UploadResults S | n 100; median 0.213 s; p95 1.631 s; p99 1.763 s; max 1.767 s | n 100; median 0.056 s; p95 0.450 s; p99 0.641 s; max 1.037 s |
| PublishArtifacts S | n 50; median 1.994 s; p95 2.201 s; p99 17.507 s; max 17.507 s | n 50; median 2.214 s; p95 3.807 s; p99 52.221 s; max 52.221 s |
| CheckBaseMerge S | n 50; median 0.515 s; p95 0.635 s; p99 0.947 s; max 0.947 s | n 50; median 0.644 s; p95 0.756 s; p99 0.881 s; max 0.881 s |
| CleanupWorkspace S | n 100; median 2.299 s; p95 3.126 s; p99 3.262 s; max 3.369 s | n 100; median 2.919 s; p95 4.185 s; p99 8.708 s; max 16.606 s |
| SweepExecutionFolders S | n 15; median 0.678 s; p95 0.786 s; p99 0.786 s; max 0.786 s | n 15; median 0.769 s; p95 0.934 s; p99 0.934 s; max 0.934 s |
| ReconcileMachine S | n 25; median 0.010 s; p95 0.019 s; p99 0.036 s; max 0.036 s | n 25; median 0.010 s; p95 0.013 s; p99 0.016 s; max 0.016 s |
| MonitorExecution heartbeat gap | n 25; median 2.615 s; p95 2.652 s; p99 2.653 s; max 2.653 s | n 208; median 2.948 s; p95 3.174 s; p99 3.436 s; max 3.535 s |
| RunAutomatedChecks heartbeat gap | n 28; median 5.000 s; p95 5.015 s; p99 5.015 s; max 5.015 s | n 296; median 5.004 s; p95 5.014 s; p99 5.019 s; max 5.045 s |
| Worker heartbeat lateness at the API (arrival gap minus 1 s) | n 97; median 0.008 s; p95 0.122 s; p99 0.947 s; max 0.947 s | n 192; median 0.024 s; p95 2.224 s; p99 28.841 s; max 32.100 s |
| Stop order to confirmation, activity path | no samples | n 40; median 4.040 s; p95 4.086 s; p99 5.066 s; max 5.066 s |
| Stop order to confirmation, heartbeat path | no samples | n 40; median 11.118 s; p95 73.921 s; p99 88.858 s; max 88.858 s |
| Worker restart to first poll | n 10; median 37.738 s; p95 39.510 s; p99 39.510 s; max 39.510 s | no samples |

## Machine load during the run

The measurements ran under the machine's normal working load, by the owner's decision (2 Dec): the timeouts must hold in real conditions, so an Android emulator, game engines and other agents' programs were not stopped. The pre-flight refused only battery power and another test or measurement run; background load was recorded, never a reason to refuse. The values above include this load; the margins of the rules R-* are applied on top of it.

At start (2026-12-13T14:31:22.242Z): 24 logical CPUs; CPU load samples 3, 7, 11, 0, 3 percent (mean 4.8, peak 11). Programs open that load a machine: blender.exe (pid 16744), blender.exe (pid 15536). Busiest processes: python#32 (pid 24044) 200 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.12-windows-x86_64-none\python.exe"  -P -m cad._intern...; MsMpEng (pid 5176) 131 percent CPU; Telegram (pid 5328) 47 percent CPU: "C:\Users\Mikhail\AppData\Roaming\Telegram Desktop\Telegram.exe" ; claude#1 (pid 15076) 36 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --channels plugin:telegram-hub@telegram-hub --resume 148888c2-d5a1-4...; claude (pid 23192) 26 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --channels plugin:telegram-hub@telegram-hub --resume b1390387-80f1-4...; blender#1 (pid 15536) 21 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Train\Loco_4TE130.blend" --python-expr "import b...; WmiPrvSE#3 (pid 7928) 15 percent CPU; DCv2 (pid 24616) 10 percent CPU: "C:\Program Files\WindowsApps\9426MICRO-STARINTERNATION.MSICenter_2.0.77.0_x64__kzh8wxbdkxb8p\DCv2\DCv2.exe...; dwm (pid 2100) 10 percent CPU; services (pid 1680) 5 percent CPU; steamwebhelper (pid 17980) 5 percent CPU: "C:\Program Files (x86)\Steam\bin\cef\cef.win64\steamwebhelper.exe" -nocrashdialog "-lang=ru_RU" "-cachedir...; blender (pid 16744) 5 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Weapons\AKM.blend" --python-expr "import bpy; p=....

At start (2026-12-13T15:02:15.733Z): 24 logical CPUs; CPU load samples 2, 3, 13, 3, 0 percent (mean 4.2, peak 13). Programs open that load a machine: blender.exe (pid 16744), blender.exe (pid 15536). Busiest processes: python#32 (pid 29792) 100 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.14-windows-x86_64-none\python.exe"  check_mech.py --p...; WmiPrvSE#3 (pid 2436) 15 percent CPU; blender (pid 16744) 5 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Weapons\AKM.blend" --python-expr "import bpy; p=...; bun#2 (pid 25104) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; vmmemWSL (pid 20660) 5 percent CPU; System (pid 4) 5 percent CPU.

At start (2026-12-13T15:17:31.406Z): 24 logical CPUs; CPU load samples 7, 12, 13, 10, 1 percent (mean 8.6, peak 13). Programs open that load a machine: blender.exe (pid 16744), blender.exe (pid 15536). Busiest processes: blender#1 (pid 15536) 746 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Train\Loco_4TE130.blend" --python-expr "import b...; python#32 (pid 29792) 32 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.14-windows-x86_64-none\python.exe"  check_mech.py --p...; WmiPrvSE#3 (pid 10484) 16 percent CPU; blender (pid 16744) 5 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Weapons\AKM.blend" --python-expr "import bpy; p=...; claude#1 (pid 15076) 5 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --channels plugin:telegram-hub@telegram-hub --resume 148888c2-d5a1-4...; powershell#3 (pid 32808) 5 percent CPU: C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -NoLogo -EncodedComman...; bun#4 (pid 9084) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; System (pid 4) 5 percent CPU; claude#2 (pid 25692) 5 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --channels plugin:telegram-hub@telegram-hub --resume 7aba26cf-1aff-4....

At start (2026-12-13T15:40:27.137Z): 24 logical CPUs; CPU load samples 6, 6, 12, 4, 0 percent (mean 5.6, peak 12). Programs open that load a machine: blender.exe (pid 16744), blender.exe (pid 15536). Busiest processes: python#20 (pid 8064) 143 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.12-windows-x86_64-none\python.exe"  -P -m cad._intern...; blender#1 (pid 15536) 95 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Train\Loco_4TE130.blend" --python-expr "import b...; WmiPrvSE#3 (pid 34516) 10 percent CPU; bun#4 (pid 9084) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; bun#2 (pid 25104) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts.

At start (2026-12-13T18:08:26.257Z): 24 logical CPUs; CPU load samples 11, 9, 8, 4, 10 percent (mean 8.4, peak 11). Programs open that load a machine: blender.exe (pid 16744), blender.exe (pid 15536). Busiest processes: MsMpEng (pid 5176) 118 percent CPU; codex (pid 22568) 59 percent CPU: "C:\Program Files\WindowsApps\OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0\app\resources\codex.exe" -c fe...; git-lfs (pid 7180) 21 percent CPU: "C:\Program Files\Git\mingw64\bin\git-lfs.exe" filter-process; git#1 (pid 34752) 10 percent CPU: git.exe -c add.ignoreErrors=true -c safe.bareRepository=explicit -c core.hooksPath=NUL -c core.fsmonitor= a...; WmiPrvSE#4 (pid 18948) 10 percent CPU; System (pid 4) 10 percent CPU; bun#4 (pid 9084) 10 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; conhost#41 (pid 29312) 5 percent CPU: \??\C:\WINDOWS\system32\conhost.exe 0x4; svchost#47 (pid 5084) 5 percent CPU; claude#1 (pid 15076) 5 percent CPU: C:/Users/Mikhail/.local/bin/claude.exe --channels plugin:telegram-hub@telegram-hub --resume 148888c2-d5a1-4...; blender (pid 16744) 5 percent CPU: "E:\Blender\blender.exe" "E:\Github\horror-game\Art\Source\Weapons\AKM.blend" --python-expr "import bpy; p=...; bun#2 (pid 25104) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts.

Per case: the machine's CPU use over the case (mean and the highest 2-second reading; it includes this run's own processes and the busy-regime spinners), the mean use by processes outside this run, and the five busiest processes outside it (share of the whole machine; a process that started and ended inside the case is not seen). The Docker Desktop processes and `vmmemWSL` carry this run's own PostgreSQL and Temporal containers, so they are part of the measured stack and not background load.

| Case | Regime | CPU mean | CPU max | Outside the run, mean | Busiest outside the run |
|---|---|---|---|---|---|
| PrepareTask | idle | 17% | 18% | 12.8% | vmmemWSL 4.9%, python.exe 3.5%, MsMpEng.exe 1.7%, com.docker.backend.exe 0.6%, svchost.exe 0.4% |
| PrepareTask | busy | 31% | 37% | 19.6% | vmmemWSL 7.3%, blender.exe 4.2%, MsMpEng.exe 2.0%, python.exe 1.8%, com.docker.backend.exe 1.3% |
| ResolveDependencies | idle | 36% | 40% | 34.4% | blender.exe 29.8%, python.exe 1.5%, vmmemWSL 1.4%, com.docker.backend.exe 0.3%, MsMpEng.exe 0.2% |
| ResolveDependencies | busy | 38% | 43% | 33.9% | blender.exe 25.9%, vmmemWSL 3.8%, python.exe 1.2%, com.docker.backend.exe 1.1%, MsMpEng.exe 0.3% |
| SelectAgent | idle | 18% | 20% | 14.0% | vmmemWSL 4.9%, python3.13.exe 3.7%, python.exe 1.3%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.7% |
| SelectAgent | busy | 36% | 42% | 23.6% | vmmemWSL 6.4%, MsMpEng.exe 4.5%, python3.13.exe 3.3%, com.docker.backend.exe 1.7%, python.exe 1.4% |
| ReadDecision | idle | 33% | 41% | 31.8% | blender.exe 22.7%, vmmemWSL 2.2%, python.exe 1.9%, Memory Compression 1.4%, MsMpEng.exe 0.9% |
| ReadDecision | busy | 36% | 40% | 22.3% | vmmemWSL 7.5%, Memory Compression 4.9%, python.exe 4.3%, MsMpEng.exe 1.5%, com.docker.backend.exe 1.4% |
| RecordDecisionOutcome | idle | 35% | 39% | 33.5% | blender.exe 28.2%, python.exe 1.6%, vmmemWSL 1.3%, MsMpEng.exe 0.4%, com.docker.backend.exe 0.4% |
| RecordDecisionOutcome | busy | 39% | 42% | 34.9% | blender.exe 27.1%, vmmemWSL 4.4%, python.exe 1.1%, com.docker.backend.exe 0.6%, MsMpEng.exe 0.3% |
| PersistTaskEvent | idle | 35% | 38% | 33.9% | blender.exe 30.0%, python.exe 1.3%, vmmemWSL 0.9%, com.docker.backend.exe 0.3%, MsMpEng.exe 0.2% |
| PersistTaskEvent | busy | 38% | 44% | 32.6% | blender.exe 26.4%, vmmemWSL 3.3%, com.docker.backend.exe 1.1%, MsMpEng.exe 0.3%, System 0.2% |
| NotifyUser | idle | 35% | 40% | 34.1% | blender.exe 28.2%, python.exe 1.9%, vmmemWSL 1.3%, System 0.4%, com.docker.backend.exe 0.4% |
| NotifyUser | busy | 39% | 43% | 35.0% | blender.exe 27.1%, vmmemWSL 4.5%, python.exe 1.2%, com.docker.backend.exe 0.7%, MsMpEng.exe 0.2% |
| CreateChildTasks | idle | 35% | 38% | 34.0% | blender.exe 29.5%, python.exe 1.3%, vmmemWSL 1.3%, com.docker.backend.exe 0.6%, svchost.exe 0.2% |
| CreateChildTasks | busy | 38% | 43% | 33.7% | blender.exe 26.2%, vmmemWSL 3.5%, python.exe 1.2%, com.docker.backend.exe 1.0%, MsMpEng.exe 0.4% |
| RequestReview | idle | 17% | 19% | 12.7% | python3.13.exe 3.7%, vmmemWSL 3.6%, MsMpEng.exe 1.6%, com.docker.backend.exe 1.0%, codex.exe 0.6% |
| RequestReview | busy | 29% | 30% | 16.7% | vmmemWSL 8.2%, python3.13.exe 4.0%, com.docker.backend.exe 1.2%, MsMpEng.exe 1.2%, svchost.exe 0.5% |
| RecordRun | idle | 35% | 38% | 33.6% | blender.exe 28.6%, python.exe 1.2%, vmmemWSL 1.1%, MsMpEng.exe 0.6%, python.exe 0.3% |
| RecordRun | busy | 39% | 51% | 35.4% | blender.exe 26.9%, vmmemWSL 4.6%, python.exe 1.8%, com.docker.backend.exe 0.7%, MsMpEng.exe 0.2% |
| RecordReview | idle | 35% | 39% | 34.2% | blender.exe 29.5%, python.exe 2.0%, vmmemWSL 1.0%, com.docker.backend.exe 0.3%, svchost.exe 0.2% |
| RecordReview | busy | 39% | 44% | 32.7% | blender.exe 24.8%, vmmemWSL 4.1%, python.exe 1.6%, com.docker.backend.exe 0.6%, MsMpEng.exe 0.3% |
| LoadSettings | idle | 35% | 40% | 34.3% | blender.exe 28.6%, python.exe 2.1%, vmmemWSL 1.2%, com.docker.backend.exe 0.4%, System 0.2% |
| LoadSettings | busy | 38% | 43% | 31.8% | blender.exe 25.7%, vmmemWSL 3.3%, com.docker.backend.exe 0.9%, System 0.3%, MsMpEng.exe 0.2% |
| RecordPrecedent | idle | 35% | 38% | 33.7% | blender.exe 29.4%, vmmemWSL 1.1%, python.exe 0.8%, com.docker.backend.exe 0.5%, MsMpEng.exe 0.4% |
| RecordPrecedent | busy | 38% | 41% | 33.9% | blender.exe 26.6%, vmmemWSL 3.7%, com.docker.backend.exe 1.0%, python.exe 1.0%, MsMpEng.exe 0.2% |
| AskQuestionGate | idle | 35% | 38% | 34.2% | blender.exe 30.3%, python.exe 1.3%, vmmemWSL 1.1%, com.docker.backend.exe 0.3%, svchost.exe 0.2% |
| AskQuestionGate | busy | 38% | 42% | 33.9% | blender.exe 25.9%, vmmemWSL 3.7%, com.docker.backend.exe 1.3%, python.exe 1.1%, MsMpEng.exe 0.4% |
| ReadBlockFacts | idle | 15% | 21% | 11.3% | python.exe 3.9%, vmmemWSL 2.9%, Memory Compression 1.1%, MsMpEng.exe 0.7%, System 0.7% |
| ReadBlockFacts | busy | 28% | 29% | 16.0% | vmmemWSL 8.3%, python.exe 4.0%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.8%, svchost.exe 0.2% |
| ChooseBlockHandler | idle | 13% | 24% | 10.7% | python.exe 3.9%, vmmemWSL 3.9%, MsMpEng.exe 0.7%, claude.exe 0.3%, com.docker.backend.exe 0.3% |
| ChooseBlockHandler | busy | 30% | 31% | 16.7% | vmmemWSL 7.9%, python.exe 4.0%, com.docker.backend.exe 1.2%, MsMpEng.exe 1.1%, svchost.exe 0.4% |
| CaptureRegulationVersion | idle | 15% | 16% | 12.2% | vmmemWSL 5.0%, python.exe 3.9%, MsMpEng.exe 1.0%, com.docker.backend.exe 0.6%, browser.exe 0.3% |
| CaptureRegulationVersion | busy | 30% | 39% | 16.9% | vmmemWSL 7.0%, python.exe 4.1%, com.docker.backend.exe 1.6%, Memory Compression 1.5%, MsMpEng.exe 1.1% |
| MachineLiveness | idle | 18% | 18% | 13.1% | vmmemWSL 4.8%, python.exe 3.9%, MsMpEng.exe 1.1%, Memory Compression 0.8%, com.docker.backend.exe 0.7% |
| MachineLiveness | busy | 28% | 33% | 15.3% | vmmemWSL 6.1%, python.exe 4.0%, com.docker.backend.exe 3.0%, MsMpEng.exe 0.8%, System 0.3% |
| PrepareWorkspace | idle | 23% | 40% | 18.2% | blender.exe 6.8%, MsMpEng.exe 4.2%, python.exe 3.1%, vmmemWSL 0.7%, claude.exe 0.4% |
| PrepareWorkspace | busy | 33% | 39% | 18.0% | MsMpEng.exe 5.1%, vmmemWSL 4.1%, blender.exe 3.9%, python.exe 1.9%, com.docker.backend.exe 0.7% |
| InspectWorkspace | idle | 21% | 29% | 16.5% | MsMpEng.exe 5.1%, python.exe 4.1%, blender.exe 3.9%, vmmemWSL 0.9%, System 0.4% |
| InspectWorkspace | busy | 33% | 38% | 16.9% | MsMpEng.exe 4.9%, blender.exe 3.9%, vmmemWSL 3.9%, python.exe 1.3%, com.docker.backend.exe 0.8% |
| StartAgentExecution (re-measured) | idle | 16% | 27% | 10.5% | MsMpEng.exe 7.4%, vmmemWSL 0.7%, System 0.4%, com.docker.backend.exe 0.2%, Docker Desktop.exe 0.2% |
| StartAgentExecution (re-measured) | busy | 28% | 42% | 12.5% | MsMpEng.exe 5.1%, vmmemWSL 4.3%, com.docker.backend.exe 0.7%, System 0.5%, Docker Desktop.exe 0.2% |
| CollectResults (re-measured) | idle | 16% | 35% | 7.7% | MsMpEng.exe 4.3%, vmmemWSL 0.8%, System 0.5%, com.docker.backend.exe 0.3%, Docker Desktop.exe 0.2% |
| CollectResults (re-measured) | busy | 28% | 48% | 12.0% | vmmemWSL 4.6%, MsMpEng.exe 4.0%, com.docker.backend.exe 0.8%, System 0.6%, Docker Desktop.exe 0.4% |
| StopExecution | idle | 20% | 31% | 11.6% | MsMpEng.exe 3.9%, blender.exe 3.8%, vmmemWSL 0.7%, System 0.6%, Telegram.exe 0.3% |
| StopExecution | busy | 30% | 48% | 16.5% | blender.exe 5.1%, vmmemWSL 4.1%, MsMpEng.exe 3.4%, System 0.8%, com.docker.backend.exe 0.7% |
| UploadResults | idle | 26% | 42% | 21.8% | blender.exe 16.9%, vmmemWSL 1.1%, MsMpEng.exe 0.7%, explorer.exe 0.4%, System 0.4% |
| UploadResults | busy | 31% | 50% | 14.9% | vmmemWSL 4.0%, blender.exe 1.6%, com.docker.backend.exe 1.5%, System 1.4%, MsMpEng.exe 1.4% |
| PublishArtifacts | idle | 16% | 42% | 10.8% | MsMpEng.exe 3.5%, blender.exe 2.9%, vmmemWSL 0.7%, System 0.6%, ChatGPT.exe 0.3% |
| PublishArtifacts | busy | 31% | 45% | 18.8% | blender.exe 8.5%, vmmemWSL 4.1%, MsMpEng.exe 2.9%, com.docker.backend.exe 0.7%, System 0.5% |
| CheckBaseMerge | idle | 16% | 34% | 9.0% | MsMpEng.exe 4.9%, blender.exe 0.8%, vmmemWSL 0.7%, System 0.4%, com.docker.backend.exe 0.3% |
| CheckBaseMerge | busy | 28% | 41% | 14.1% | MsMpEng.exe 5.4%, vmmemWSL 4.4%, python3.13.exe 1.0%, com.docker.backend.exe 0.6%, System 0.6% |
| CleanupWorkspace | idle | 19% | 34% | 10.7% | blender.exe 3.8%, MsMpEng.exe 3.7%, vmmemWSL 0.6%, System 0.5%, com.docker.backend.exe 0.3% |
| CleanupWorkspace | busy | 33% | 53% | 14.1% | vmmemWSL 3.8%, blender.exe 3.5%, MsMpEng.exe 3.3%, com.docker.backend.exe 0.8%, System 0.7% |
| SweepExecutionFolders | idle | 25% | 30% | 19.6% | MsMpEng.exe 7.3%, python.exe 4.0%, blender.exe 4.0%, System 1.9%, vmmemWSL 0.7% |
| SweepExecutionFolders | busy | 38% | 40% | 24.0% | MsMpEng.exe 8.1%, vmmemWSL 4.2%, blender.exe 4.0%, python.exe 4.0%, System 1.3% |
| ReconcileMachine | idle | 23% | 23% | 18.2% | com.docker.backend.exe 4.2%, python.exe 3.9%, blender.exe 3.9%, vmmemWSL 2.9%, MsMpEng.exe 1.0% |
| ReconcileMachine | busy | 37% | 37% | 21.2% | vmmemWSL 6.0%, python.exe 4.1%, blender.exe 3.9%, com.docker.backend.exe 3.5%, MsMpEng.exe 1.3% |
| MonitorExecution | idle | 18% | 26% | 12.5% | blender.exe 4.0%, python.exe 4.0%, MsMpEng.exe 1.4%, System 0.9%, vmmemWSL 0.7% |
| RunAutomatedChecks | idle | 18% | 26% | 12.5% | blender.exe 4.0%, python.exe 4.0%, MsMpEng.exe 1.4%, System 0.9%, vmmemWSL 0.7% |
| MonitorExecution | busy | 33% | 47% | 18.5% | blender.exe 9.8%, vmmemWSL 3.9%, MsMpEng.exe 1.4%, com.docker.backend.exe 0.9%, python.exe 0.4% |
| RunAutomatedChecks | busy | 33% | 47% | 18.5% | blender.exe 9.8%, vmmemWSL 3.9%, MsMpEng.exe 1.4%, com.docker.backend.exe 0.9%, python.exe 0.4% |
| restart | idle | 35% | 42% | 32.4% | blender.exe 28.6%, python.exe 1.0%, vmmemWSL 0.8%, com.docker.backend.exe 0.3%, System 0.3% |
| restart | idle | 14% | 14% | 11.4% | MsMpEng.exe 3.0%, python.exe 2.7%, chrome.exe 2.0%, claude.exe 0.8%, System 0.7% |
| stop orders | busy | 22% | 37% | 9.5% | vmmemWSL 4.3%, MsMpEng.exe 2.0%, com.docker.backend.exe 0.6%, System 0.4%, claude.exe 0.3% |

Cases with a large spread (slowest sample more than 3 times the median):

- PrepareTask S, idle: max 0.029 s against median 0.004 s (7.8 times). Load of the case: CPU mean 17%, max 18%; busiest outside the run: vmmemWSL 4.9%, python.exe 3.5%, MsMpEng.exe 1.7%, com.docker.backend.exe 0.6%, svchost.exe 0.4%.
- ResolveDependencies S, idle: max 0.051 s against median 0.010 s (5.4 times). Load of the case: CPU mean 36%, max 40%; busiest outside the run: blender.exe 29.8%, python.exe 1.5%, vmmemWSL 1.4%, com.docker.backend.exe 0.3%, MsMpEng.exe 0.2%.
- ResolveDependencies S, busy: max 0.068 s against median 0.009 s (7.6 times). Load of the case: CPU mean 38%, max 43%; busiest outside the run: blender.exe 25.9%, vmmemWSL 3.8%, python.exe 1.2%, com.docker.backend.exe 1.1%, MsMpEng.exe 0.3%.
- SelectAgent S, idle: max 0.149 s against median 0.020 s (7.4 times). Load of the case: CPU mean 18%, max 20%; busiest outside the run: vmmemWSL 4.9%, python3.13.exe 3.7%, python.exe 1.3%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.7%.
- ReadDecision S, busy: max 0.016 s against median 0.004 s (3.6 times). Load of the case: CPU mean 36%, max 40%; busiest outside the run: vmmemWSL 7.5%, Memory Compression 4.9%, python.exe 4.3%, MsMpEng.exe 1.5%, com.docker.backend.exe 1.4%.
- RecordDecisionOutcome S, idle: max 2.855 s against median 0.002 s (1358.8 times). Load of the case: CPU mean 35%, max 39%; busiest outside the run: blender.exe 28.2%, python.exe 1.6%, vmmemWSL 1.3%, MsMpEng.exe 0.4%, com.docker.backend.exe 0.4%.
- RecordDecisionOutcome S, busy: max 1.856 s against median 0.002 s (949.5 times). Load of the case: CPU mean 39%, max 42%; busiest outside the run: blender.exe 27.1%, vmmemWSL 4.4%, python.exe 1.1%, com.docker.backend.exe 0.6%, MsMpEng.exe 0.3%.
- PersistTaskEvent S, idle: max 0.280 s against median 0.006 s (49.2 times). Load of the case: CPU mean 35%, max 38%; busiest outside the run: blender.exe 30.0%, python.exe 1.3%, vmmemWSL 0.9%, com.docker.backend.exe 0.3%, MsMpEng.exe 0.2%.
- PersistTaskEvent S, busy: max 3.014 s against median 0.005 s (600.9 times). Load of the case: CPU mean 38%, max 44%; busiest outside the run: blender.exe 26.4%, vmmemWSL 3.3%, com.docker.backend.exe 1.1%, MsMpEng.exe 0.3%, System 0.2%.
- NotifyUser S, idle: max 1.068 s against median 0.003 s (323.8 times). Load of the case: CPU mean 35%, max 40%; busiest outside the run: blender.exe 28.2%, python.exe 1.9%, vmmemWSL 1.3%, System 0.4%, com.docker.backend.exe 0.4%.
- NotifyUser S, busy: max 0.058 s against median 0.003 s (19.3 times). Load of the case: CPU mean 39%, max 43%; busiest outside the run: blender.exe 27.1%, vmmemWSL 4.5%, python.exe 1.2%, com.docker.backend.exe 0.7%, MsMpEng.exe 0.2%.
- CreateChildTasks S, idle: max 0.528 s against median 0.051 s (10.3 times). Load of the case: CPU mean 35%, max 38%; busiest outside the run: blender.exe 29.5%, python.exe 1.3%, vmmemWSL 1.3%, com.docker.backend.exe 0.6%, svchost.exe 0.2%.
- CreateChildTasks S, busy: max 4.103 s against median 0.052 s (78.5 times). Load of the case: CPU mean 38%, max 43%; busiest outside the run: blender.exe 26.2%, vmmemWSL 3.5%, python.exe 1.2%, com.docker.backend.exe 1.0%, MsMpEng.exe 0.4%.
- RequestReview S, idle: max 0.064 s against median 0.017 s (3.8 times). Load of the case: CPU mean 17%, max 19%; busiest outside the run: python3.13.exe 3.7%, vmmemWSL 3.6%, MsMpEng.exe 1.6%, com.docker.backend.exe 1.0%, codex.exe 0.6%.
- RecordRun S, idle: max 0.069 s against median 0.018 s (3.9 times). Load of the case: CPU mean 35%, max 38%; busiest outside the run: blender.exe 28.6%, python.exe 1.2%, vmmemWSL 1.1%, MsMpEng.exe 0.6%, python.exe 0.3%.
- RecordRun S, busy: max 0.980 s against median 0.018 s (55.5 times). Load of the case: CPU mean 39%, max 51%; busiest outside the run: blender.exe 26.9%, vmmemWSL 4.6%, python.exe 1.8%, com.docker.backend.exe 0.7%, MsMpEng.exe 0.2%.
- RecordReview S, idle: max 0.025 s against median 0.005 s (4.9 times). Load of the case: CPU mean 35%, max 39%; busiest outside the run: blender.exe 29.5%, python.exe 2.0%, vmmemWSL 1.0%, com.docker.backend.exe 0.3%, svchost.exe 0.2%.
- RecordReview S, busy: max 1.730 s against median 0.005 s (373.3 times). Load of the case: CPU mean 39%, max 44%; busiest outside the run: blender.exe 24.8%, vmmemWSL 4.1%, python.exe 1.6%, com.docker.backend.exe 0.6%, MsMpEng.exe 0.3%.
- LoadSettings S, idle: max 0.050 s against median 0.002 s (20.4 times). Load of the case: CPU mean 35%, max 40%; busiest outside the run: blender.exe 28.6%, python.exe 2.1%, vmmemWSL 1.2%, com.docker.backend.exe 0.4%, System 0.2%.
- LoadSettings S, busy: max 0.014 s against median 0.002 s (7.0 times). Load of the case: CPU mean 38%, max 43%; busiest outside the run: blender.exe 25.7%, vmmemWSL 3.3%, com.docker.backend.exe 0.9%, System 0.3%, MsMpEng.exe 0.2%.
- RecordPrecedent S, idle: max 4.234 s against median 0.004 s (988.3 times). Load of the case: CPU mean 35%, max 38%; busiest outside the run: blender.exe 29.4%, vmmemWSL 1.1%, python.exe 0.8%, com.docker.backend.exe 0.5%, MsMpEng.exe 0.4%.
- RecordPrecedent S, busy: max 0.482 s against median 0.004 s (134.5 times). Load of the case: CPU mean 38%, max 41%; busiest outside the run: blender.exe 26.6%, vmmemWSL 3.7%, com.docker.backend.exe 1.0%, python.exe 1.0%, MsMpEng.exe 0.2%.
- AskQuestionGate S, idle: max 0.097 s against median 0.012 s (8.2 times). Load of the case: CPU mean 35%, max 38%; busiest outside the run: blender.exe 30.3%, python.exe 1.3%, vmmemWSL 1.1%, com.docker.backend.exe 0.3%, svchost.exe 0.2%.
- AskQuestionGate S, busy: max 0.503 s against median 0.011 s (45.9 times). Load of the case: CPU mean 38%, max 42%; busiest outside the run: blender.exe 25.9%, vmmemWSL 3.7%, com.docker.backend.exe 1.3%, python.exe 1.1%, MsMpEng.exe 0.4%.
- ReadBlockFacts S, idle: max 0.016 s against median 0.005 s (3.3 times). Load of the case: CPU mean 15%, max 21%; busiest outside the run: python.exe 3.9%, vmmemWSL 2.9%, Memory Compression 1.1%, MsMpEng.exe 0.7%, System 0.7%.
- ReadBlockFacts S, busy: max 0.014 s against median 0.005 s (3.1 times). Load of the case: CPU mean 28%, max 29%; busiest outside the run: vmmemWSL 8.3%, python.exe 4.0%, MsMpEng.exe 1.1%, com.docker.backend.exe 0.8%, svchost.exe 0.2%.
- ChooseBlockHandler S, idle: max 0.000 s against median 0.000 s (8.9 times). Load of the case: CPU mean 13%, max 24%; busiest outside the run: python.exe 3.9%, vmmemWSL 3.9%, MsMpEng.exe 0.7%, claude.exe 0.3%, com.docker.backend.exe 0.3%.
- MachineLiveness S, busy: max 1.707 s against median 0.008 s (201.9 times). Load of the case: CPU mean 28%, max 33%; busiest outside the run: vmmemWSL 6.1%, python.exe 4.0%, com.docker.backend.exe 3.0%, MsMpEng.exe 0.8%, System 0.3%.
- PrepareWorkspace S, idle: max 9.272 s against median 2.944 s (3.1 times). Load of the case: CPU mean 23%, max 40%; busiest outside the run: blender.exe 6.8%, MsMpEng.exe 4.2%, python.exe 3.1%, vmmemWSL 0.7%, claude.exe 0.4%.
- StopExecution S, busy: max 3.008 s against median 0.747 s (4.0 times). Load of the case: CPU mean 30%, max 48%; busiest outside the run: blender.exe 5.1%, vmmemWSL 4.1%, MsMpEng.exe 3.4%, System 0.8%, com.docker.backend.exe 0.7%.
- UploadResults S, idle: max 1.767 s against median 0.213 s (8.3 times). Load of the case: CPU mean 26%, max 42%; busiest outside the run: blender.exe 16.9%, vmmemWSL 1.1%, MsMpEng.exe 0.7%, explorer.exe 0.4%, System 0.4%.
- UploadResults S, busy: max 1.037 s against median 0.056 s (18.6 times). Load of the case: CPU mean 31%, max 50%; busiest outside the run: vmmemWSL 4.0%, blender.exe 1.6%, com.docker.backend.exe 1.5%, System 1.4%, MsMpEng.exe 1.4%.
- PublishArtifacts S, idle: max 17.507 s against median 1.994 s (8.8 times). Load of the case: CPU mean 16%, max 42%; busiest outside the run: MsMpEng.exe 3.5%, blender.exe 2.9%, vmmemWSL 0.7%, System 0.6%, ChatGPT.exe 0.3%.
- PublishArtifacts S, busy: max 52.221 s against median 2.214 s (23.6 times). Load of the case: CPU mean 31%, max 45%; busiest outside the run: blender.exe 8.5%, vmmemWSL 4.1%, MsMpEng.exe 2.9%, com.docker.backend.exe 0.7%, System 0.5%.
- CleanupWorkspace S, busy: max 16.606 s against median 2.919 s (5.7 times). Load of the case: CPU mean 33%, max 53%; busiest outside the run: vmmemWSL 3.8%, blender.exe 3.5%, MsMpEng.exe 3.3%, com.docker.backend.exe 0.8%, System 0.7%.
- StartAgentExecution S (re-measured), idle: max 0.591 s against median 0.039 s (15.0 times). Load of the case: CPU mean 16%, max 27%; busiest outside the run: MsMpEng.exe 7.4%, vmmemWSL 0.7%, System 0.4%, com.docker.backend.exe 0.2%, Docker Desktop.exe 0.2%.
- CollectResults S (re-measured), idle: max 20.863 s against median 4.966 s (4.2 times). Load of the case: CPU mean 16%, max 35%; busiest outside the run: MsMpEng.exe 4.3%, vmmemWSL 0.8%, System 0.5%, com.docker.backend.exe 0.3%, Docker Desktop.exe 0.2%. The slowest idle sample is above the busy p99 (7.580 s); the rule takes the busy regime and its 5 x margin (38 s) stays above that sample.
- ReconcileMachine S, idle: max 0.036 s against median 0.010 s (3.6 times). Load of the case: CPU mean 23%, max 23%; busiest outside the run: com.docker.backend.exe 4.2%, python.exe 3.9%, blender.exe 3.9%, vmmemWSL 2.9%, MsMpEng.exe 1.0%.

## Live runs

Real Claude runs through the real adapter, the real `raf exec` runner and the real `claude` program, on an invented tiny repository; the chief engineer runs go through the real Control Worker steps over a disposable database. A step is a sample of its activity only when it succeeded and its run finished. Tokens are what the adapter reports; a figure it did not report is not counted as zero.

| Run | Role | Model | Status | Wall s | Tokens in | Tokens out | Outcome |
|---|---|---|---|---|---|---|---|
| I1 | implement | haiku | finished | 50.880 | 504675 | 2932 | collected |
| I2 | implement | haiku | finished | 48.572 | 507437 | 3494 | collected |
| I3 | implement | haiku | finished | 39.222 | 456008 | 3037 | collected |
| I4 | implement | haiku | finished | 26.346 | 247678 | 44 | died |
| R1 | review | haiku | finished | 30.039 | 294739 | 1592 | review |
| R2 | review | haiku | finished | 35.703 | 295158 | 1751 | review |
| S1 | settle | haiku | finished | 36.749 | 294183 | 1605 | schemaFinding |
| P1 | plan | haiku | finished | 26.844 | 97051 | 1497 | collected |
| C1 | chief_engineer | claude-opus-5-5 | finished | 18.796 | 97950 | 385 | answered |
| C2 | chief_engineer | claude-opus-5-5 | finished | 18.914 | 97929 | 291 | answered |
| C3 | chief_engineer | claude-opus-5-5 | finished | 29.469 | 98491 | 599 | answered |
| C4 | chief_engineer | claude-opus-5-5 | finished | 24.308 | 98491 | 526 | answered |

Tokens per role (sum of the figures the adapter gave; the count says how many runs gave one):

- implement: 4 runs, input 1715798, output 9507 tokens (given by 4 and 4 of the runs).
- review: 2 runs, input 589897, output 3343 tokens (given by 2 and 2 of the runs).
- settle: 1 runs, input 294183, output 1605 tokens (given by 1 and 1 of the runs).
- plan: 1 runs, input 97051, output 1497 tokens (given by 1 and 1 of the runs).
- chief_engineer: 4 runs, input 392861, output 1801 tokens (given by 4 and 4 of the runs).

Samples of the live activities, seconds:

| Sample | n | Median | p95 | Max |
|---|---|---|---|---|
| AdapterStart (the real adapter's own start call, one part of StartAgentExecution; no sample of it) | 8 | 3.507 | 5.972 | 5.972 |
| AskChiefEngineer | 14 | 0.575 | 3.712 | 3.712 |
| AnswerBlock | 16 | 0.616 | 6.508 | 6.508 |
| chiefEngineerRunS | 4 | 18.914 | 29.469 | 29.469 |

Live samples with a large spread (slowest more than 3 times the median):

- AskChiefEngineer: max 3.712 s against median 0.575 s (6.5 times); the slowest sample is from run C1.
- AnswerBlock: max 6.508 s against median 0.616 s (10.6 times); the slowest sample is from run C4.

Background load at the start of the live runs (2026-12-17T11:10:48.938Z): 24 logical CPUs, CPU mean 14.6%, peak 29%. Programs open that load a machine: blender.exe (pid 40808). Busiest processes: python#25 (pid 29500) 271 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.12-windows-x86_64-none\python.exe"  -P -m cad._intern...; MsMpEng (pid 5460) 199 percent CPU; claude#4 (pid 19800) 56 percent CPU: C:\Users\Mikhail\.local\bin\claude.exe -p "Read the file E:/Github/reginleif-agent-factory/.tmp/act-live/fa...; vmmemWSL (pid 29620) 35 percent CPU; uv (pid 36272) 25 percent CPU: "C:\Users\Mikhail\.local\bin\uv.exe" tool run --from git+https://projects.blender.org/lab/blender_mcp.git@2...; codex#2 (pid 23620) 15 percent CPU: C:\Users\Mikhail\AppData\Local\nvm\v24.16.0\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64...; WmiPrvSE#4 (pid 42664) 10 percent CPU; conhost#50 (pid 36100) 10 percent CPU; raf (pid 42044) 5 percent CPU: E:\Github\reginleif-agent-factory\.tmp\act-live\raf.exe exec-runner 648746d7-70d8-471a-9a09-c8aecc6351b6; conhost#48 (pid 21684) 5 percent CPU: \??\C:\WINDOWS\system32\conhost.exe 0x4; lsass (pid 1756) 5 percent CPU; explorer (pid 16000) 5 percent CPU: C:\WINDOWS\Explorer.EXE.

Background load at the start of the live runs (2026-12-17T11:15:05.392Z): 24 logical CPUs, CPU mean 9.2%, peak 17%. Programs open that load a machine: blender.exe (pid 40808). Busiest processes: python#9 (pid 39368) 92 percent CPU: "C:\Users\Mikhail\AppData\Roaming\uv\python\cpython-3.12-windows-x86_64-none\python.exe"  -X faulthandler -...; WmiPrvSE#3 (pid 15712) 10 percent CPU; bun#5 (pid 12384) 5 percent CPU: "C:\nvm4w\nodejs\\node_modules\bun\bin\bun.exe"    src/plugin/main.ts; blender (pid 40808) 5 percent CPU: "E:\Blender\blender.exe" --python-expr "import bpy; p=bpy.context.preferences; p.use_preferences_save=False....

Machine CPU use over the live runs (the runs' own processes included): 32 readings, mean 20.0%, highest 40%; most console windows seen at once: 1.

## Whole-activity re-measurement of StartAgentExecution and CollectResults

The first live pass timed `adapter.start` and `adapter.collectResult` and wrote them as the S of the two activities (CollectResults max 0.102 s, so S fell to the 10 s floor). The worker's CollectResults does more: it verifies the run's unit through the Git gate (three checks, each spawns PowerShell), commits what the implementer left and reads the changes from Git. On a loaded machine that took 9.5 s to 13.8 s, so the 10 s S ended attempts, retried, and ended a task as BLOCKED. A measured act value times the whole activity as the worker runs it, never a sub-call; the live driver now labels no adapter call with an activity name (its steps are `AdapterStart` and unlabeled), and both activities are timed in the machine world: `node measure/main.ts --phases machine --cases StartAgentExecution,CollectResults` (100 samples per regime, the real executor, real Git on a 2,000-file repository, the stand-in agent leaving 20 edited and 5 new files, a collected result). Only these two cases were run again; every other row above is unchanged.

Load: the run started 2026-12-18T03:49:09Z with the machine under its normal working load: 24 logical CPUs; CPU load samples 9, 6, 2, 8, 4 percent (mean 5.8, peak 9); blender.exe (pid 12716), blender.exe (pid 16240) open; busiest processes MsMpEng 77 percent CPU, claude 16, WmiPrvSE 11, claude 11, bun 5. Per-case load is in the table of machine load above (CPU mean 16 percent idle, 28 percent busy; the busy regime adds the two spinners and the database writer, as for every other row). It ran for 50 minutes, other sessions' programs were not stopped.

What each key was timed over, and what the worker's activity does:

| Key | Timed before | The activity does | Timed now |
|---|---|---|---|
| `act.CollectResults.S` | `adapter.collectResult` only (live driver) | lookup in the ledger, recovery decision, Git gate (unit dead and verified), adapter result, brief rights, commit of the leftovers, changes and commits from Git | the whole activity, 100 busy samples |
| `act.StartAgentExecution.S` | `adapter.start` only (live driver) | ledger lookup, brief and run token from the API, recovery decision, worktree lock, adapter start | the whole activity with the stand-in agent (p99 0.051 s) plus the live real-adapter start (max 5.972 s, 8 runs): 19 s; a single sample of the real Claude start through the activity needs paid runs and was not made |

The other keys of the live driver (AskChiefEngineer, AnswerBlock, chiefEngineer.maxSeconds) call the real activity functions, and every machine key of the test program calls the activity through Temporal in the real executor, so none of them timed a sub-call.

## Re-measurement after phase 5a (report id `act-measurement-p5a`)

Phase 5a added the machine activity `CheckBaseMerge` (fetch of the target and an in-memory merge of the task branch, real Git in the sealed shell repository) and changed two local activities: `RequestReview` (the reviewer's place is an atomic capacity claim under the routing lock) and `SelectAgent` (the same claim, plus the read of the task's budget). Only these three cases were measured, with the same sample counts and both regimes as the rest of the report: `node measure/main.ts --phases local,machine --cases SelectAgent,RequestReview,CheckBaseMerge` (SelectAgent and RequestReview 200 samples per regime, CheckBaseMerge 50 per regime; the whole activity through the real executor for CheckBaseMerge, the activity function against PostgreSQL for the other two), the real Temporal server, the real executor, real Git on the 2,000-file repository with a local bare remote. The values of every other key above are unchanged; no model was called.

| Key | Before | Now | Rule |
|---|---|---|---|
| `act.CheckBaseMerge.S` | none | `10` (busy max of 50 = 0.880761 s; idle max 0.947 s) | R-S-machine (floor 10 s) |
| `act.CheckBaseMerge.Q` | none | `320` | R-Q, liveness.silenceSeconds 160 and restart-to-first-poll max of the first run, both unchanged |
| `act.CheckBaseMerge.C` | none | `350` | R-C, Q 320 + 3 x S 10 |
| `act.SelectAgent.S` | `2` (busy p99 0.034445 s, median 0.010 s) | `2` (busy p99 0.031624 s, median 0.020 s) | R-S-local, clamp floor 2 s |
| `act.RequestReview.S` | `2` (busy p99 0.00608 s, median 0.004 s) | `2` (busy p99 0.022604 s, median 0.017 s) | R-S-local, clamp floor 2 s |

Why the two local figures moved. The medians of both activities are 2 to 4 times the first run's, and RequestReview's busy p99 is 3.7 times. This is the cost of what the activities now do, not noise: each call takes the routing lock, reads the claims every other task holds (project, agent, machine, machine-exclusive key), decides, stores the decision and writes the claim in one transaction (SelectAgent also reads the task's budget); the first run had none of the lock, the claim read and the claim write. The spread inside a run is small (busy max 0.035 s and 0.026 s). The 5 x p99 of either activity stays far under the 2 s floor, so S does not change. The fixture of the case also holds more rows than before (each routed task keeps its claim for the whole run, up to about 480 per case), which is a little more than a production table holds, so the figures lean to the safe side.

Fixture defect found and fixed by this run: the limits of the local cases (50 concurrent tasks per project, 10 per agent and 100 per machine) were fine while routing wrote no claim; with the atomic claim SelectAgent was refused from its 51st call ("no agent allowed by profile"). The limits now derive from the number of calls the two claiming cases make (`CLAIM_ROOM` in measure/local-cases.ts), with a test that routes every call of both regimes (tests/measure-local-cases.test.ts). `--cases` also filters the local cases now (it filtered machine cases only), and a name no phase knows stops the run.

Load: the pre-flight at start (2026-12-18T11:54Z) saw 24 logical CPUs, CPU mean 25.2 percent, peak 63; blender.exe (pid 16240, pid 31748) open; busiest: a python script (`fit2.py`, one core fully), MsMpEng 22 percent, WmiPrvSE, OpenConsole, bun and claude 5 percent each. The run itself started at 11:57Z with samples 2, 4, 0, 1, 2 percent (mean 1.8, peak 4) and took about 10 minutes. The machine was not idle and nothing was stopped or waited for. Per-case load (CPU mean of the whole machine, the run's own processes included): SelectAgent idle 18 percent, busy 36; RequestReview idle 17, busy 29; CheckBaseMerge idle 16, busy 28 (rows in the tables of this report). The load at start was the Blender windows and the python fit; the pre-flight lists no other generation job.

Where the values live: this report is the repository's record (the sample files of the run were under `.tmp/act-measure-p5` and are not kept). The settings table of a database gets them by the settings writer (`measure/settings-writer.ts`, source `measure:act-measurement-p5a` for the three new keys); nothing in the repository writes the production database, so the three `act.CheckBaseMerge.*` values reach production only when the owner's deploy step writes them (until then the Control Worker refuses to start and names the missing keys).

## Stand-ins and limits of this run

- Artifact upload: the API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content` (api.md lists them; `api/handlers` has none). UploadResults was timed against a stand-in that checksums the bytes and writes them to one file, so its S is without the server's own database work. Measure it again when the handlers exist.
- StartAgentExecution and CollectResults are timed as whole activities through the real executor (the brief and run token from the API, the recovery lookup, the Git gate, the commit of the leftovers, the read of changes from real Git), with the stand-in agent behind the real runner and a model-free result. The one part of StartAgentExecution that world cannot time is the real Claude adapter's own start; S adds the live measurement of that call (rule R-S-machine+adapter), which double counts the stand-in's small start. A single whole-activity sample of the real Claude adapter needs paid runs (the live driver times adapter calls only, never an activity).
- The pull request step of PublishArtifacts is not timed (it needs a real private GitHub repository); only the push to a local bare remote is.
- RecordPrecedent writes through RegistryService and does not embed (the embedding is the API's background pass), so its S is a database write, not the embedder's 110 ms.
- The stop-order phase calls the real stop effect (`createStopRunEffect`, `temporalStop`) in the driver's process against the real Control Worker process (which serves the workflow that carries the order to the machine) and the real executor; the relay's own outbox loop is not in the timing.
- Heartbeat gaps are taken at the activity's own heartbeat call (the SDK offers no interceptor for it in this version); the SDK's throttle only spaces what it forwards, so the accepted gaps are at least these.
- The Temporal server runs in a container: Q (queue wait) was recorded as observed only, from the server's scheduled time, and is not an input of any rule. R-Q uses the restart-to-first-poll time.

## Findings of the run

None recorded.


Sample file: `E:\Github\reginleif-agent-factory\.tmp\act-measure-out\samples.jsonl`. The sample and window files of one run hold everything above.
