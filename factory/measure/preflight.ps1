# Facts for the pre-flight of the measuring phase (measure/preflight.ts): total CPU load over a few samples, the busiest processes with
# their command lines, and the power state. Read only; prints one JSON object.
param([int]$Samples = 5)
$ErrorActionPreference = "Stop"
$loads = @()
for ($i = 0; $i -lt $Samples; $i++) {
  $loads += [double](Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  Start-Sleep -Milliseconds 1000
}
$perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
  Where-Object { $_.Name -ne "_Total" -and $_.Name -ne "Idle" } |
  Sort-Object PercentProcessorTime -Descending | Select-Object -First 12
$commands = @{}
Get-CimInstance Win32_Process | ForEach-Object { $commands[[int]$_.ProcessId] = $_.CommandLine }
$busy = @($perf | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; pid = [int]$_.IDProcess; cpuPercent = [double]$_.PercentProcessorTime; command = [string]$commands[[int]$_.IDProcess] }
})
$all = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; command = [string]$_.CommandLine } })
$battery = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue
$onBattery = $null
if ($battery) { $onBattery = -not (@($battery | Where-Object { $_.BatteryStatus -eq 2 -or $_.BatteryStatus -eq 6 -or $_.BatteryStatus -eq 7 -or $_.BatteryStatus -eq 8 -or $_.BatteryStatus -eq 9 }).Count -gt 0) }
[pscustomobject]@{ cpuLoads = $loads; busiest = $busy; processes = $all; onBattery = $onBattery; cores = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors } | ConvertTo-Json -Depth 4 -Compress
