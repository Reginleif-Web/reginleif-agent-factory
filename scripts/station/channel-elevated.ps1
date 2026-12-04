# The one elevated step of `raf station allow-channel` (docs/superpowers/specs/station-autostart-design.md, "The channel approval").
# `raf` starts it through a single UAC prompt; it writes exactly one file, Claude Code's managed settings:
#   %ProgramFiles%\ClaudeCode\managed-settings.json
#
# raf has already merged the owner's file with its own keys (and the undo removes only them), so this script does no merging: it takes the whole
# new content as base64 (-ContentBase64), writes it, and creates the folder or the file when they are missing. It refuses when the file is not
# what raf read (-ExpectedSha256 is the SHA-256 of the bytes raf read, or 'absent'): the owner's other keys are never overwritten by a stale merge.
# -Action Delete removes the file under the same check (the undo of a file raf created).
#
# The target is fixed here and is no parameter, so the step can write nowhere else. No network, no registry.
#
# Exit codes: 0 done; 4 the write failed; 5 the file is not what raf read; 6 the content is not one JSON object.
param(
    [Parameter(Mandatory = $true)][ValidateSet('Write', 'Delete')][string]$Action,
    [Parameter(Mandatory = $true)][string]$ExpectedSha256,
    [string]$ContentBase64 = ''
)

$ErrorActionPreference = 'Stop'
$Folder = Join-Path $env:ProgramFiles 'ClaudeCode'
$Target = Join-Path $Folder 'managed-settings.json'

function Get-TargetSha256 {
    if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) { return 'absent' }
    return (Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant()
}

if ((Get-TargetSha256) -ne $ExpectedSha256.ToLowerInvariant()) {
    [Console]::Error.WriteLine("managed settings changed since raf read them: $Target")
    exit 5
}

try {
    if ($Action -eq 'Delete') {
        if (Test-Path -LiteralPath $Target -PathType Leaf) { Remove-Item -LiteralPath $Target -Force }
        exit 0
    }
    $bytes = [Convert]::FromBase64String($ContentBase64)
    $parsed = $null
    try { $parsed = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json } catch { $parsed = $null }
    # [pscustomobject] is PowerShell's alias of PSObject, which every value is, so the check names the real type.
    if ($null -eq $parsed -or $parsed.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') {
        [Console]::Error.WriteLine('the new content is not one JSON object')
        exit 6
    }
    if (-not (Test-Path -LiteralPath $Folder)) { New-Item -ItemType Directory -Path $Folder -Force | Out-Null }
    # The new file is written beside the target and moved over it, so a reader never sees a half-written file.
    $staging = "$Target.new"
    [IO.File]::WriteAllBytes($staging, $bytes)
    Move-Item -LiteralPath $staging -Destination $Target -Force
} catch {
    [Console]::Error.WriteLine("managed settings write failed: $($_.Exception.Message)")
    exit 4
}
exit 0
