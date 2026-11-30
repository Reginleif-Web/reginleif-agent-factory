param([string]$ErrorFile)
# Gate protocol: wait for one JSON line on stdin. End of input before it means the runner died: start nothing.
try {
    Add-Type -Path (Join-Path $PSScriptRoot 'unit-launcher.cs')
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { exit 0 }
    $request = $line | ConvertFrom-Json
    $env = @($request.env.PSObject.Properties | ForEach-Object { $_.Name + '=' + $_.Value })
    $code = [UnitLauncher]::Run([string]$request.commandLine, [string]$request.cwd, [string[]]$env)
} catch {
    [System.IO.File]::WriteAllText($ErrorFile, $_.Exception.Message)
    exit 70001
}
exit $code
