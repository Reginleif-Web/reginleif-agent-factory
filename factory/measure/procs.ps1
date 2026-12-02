# One snapshot of every process with its accumulated CPU seconds, for the load a case ran under (measure/case-load.ts). Read only; prints a JSON array.
$ErrorActionPreference = "Stop"
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  $command = [string]$_.CommandLine
  if ($command.Length -gt 160) { $command = $command.Substring(0, 160) }
  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; cpuSeconds = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000000.0; command = $command }
})
ConvertTo-Json -InputObject $rows -Depth 3 -Compress
