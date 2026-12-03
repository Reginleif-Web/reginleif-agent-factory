# The one elevated step of `raf station setup-autologon` (docs/superpowers/specs/station-autostart-design.md, "The one-time setup").
# `raf` starts it through a single UAC prompt; nothing else of the setup needs administrator rights.
#
# Setup: turns off "only allow Windows Hello sign-in" (DevicePasswordLessBuildVersion = 0), turns off Fast Startup (HiberbootEnabled = 0,
#        so that a power-on after a shutdown is a real boot), then opens Microsoft's Sysinternals Autologon for the owner to type the password.
# Undo:  sets AutoAdminLogon to 0, removes a plain DefaultPassword value if some tool left one, puts the two values above back as they were,
#        then opens Autologon so the owner can press Disable, which also removes the password Windows stored as an LSA secret.
#
# The password is typed into Autologon's own window and only there: this script never receives, reads, prints or passes it. Autologon is
# started with no arguments at all (not even /accepteula, the owner accepts the license), and Autologon's password is stored by Windows
# as an LSA secret, so nothing here touches `DefaultPassword`.
#
# Exit codes: 0 done; 2 the Autologon window was closed without Enable (Setup); 3 Autologon could not be fetched or its signature is not
# Microsoft's; 4 a registry write failed.
param(
    [Parameter(Mandatory = $true)][ValidateSet('Setup', 'Undo')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$UserName,
    [switch]$DisablePasswordless,
    [switch]$DisableFastStartup,
    [switch]$RunAutologon,
    # Undo only: the value to put back ('' leaves the registry as it is).
    [string]$RestorePasswordless = '',
    [string]$RestoreFastStartup = ''
)

$ErrorActionPreference = 'Stop'
$Winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$PasswordlessKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
$PowerKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power'
$AutologonUrl = 'https://download.sysinternals.com/files/AutoLogon.zip'
$ToolFolder = Join-Path $env:ProgramFiles 'raf-station\autologon'

function Set-RegistryDword([string]$Path, [string]$Name, [int]$Value) {
    try {
        if (-not (Test-Path $Path)) { New-Item -Path $Path -Force | Out-Null }
        New-ItemProperty -Path $Path -Name $Name -PropertyType DWord -Value $Value -Force | Out-Null
    } catch {
        [Console]::Error.WriteLine("registry write failed: $Path $Name")
        exit 4
    }
}

# Fetches Autologon into a folder only administrators can write, so that nothing a normal process does can swap the program between the
# signature check and the start: a fresh folder under Program Files, the download, the check, then the start from the same folder.
function Get-AutologonProgram {
    try {
        if (Test-Path $ToolFolder) { Remove-Item -Path $ToolFolder -Recurse -Force }
        New-Item -ItemType Directory -Path $ToolFolder -Force | Out-Null
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $zip = Join-Path $ToolFolder 'AutoLogon.zip'
        Invoke-WebRequest -Uri $AutologonUrl -OutFile $zip -UseBasicParsing
        Expand-Archive -Path $zip -DestinationPath $ToolFolder -Force
        $name = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'Autologon64.exe' } 'ARM64' { 'Autologon64a.exe' } default { 'Autologon.exe' } }
        $program = Join-Path $ToolFolder $name
        $signature = Get-AuthenticodeSignature -FilePath $program
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
            [Console]::Error.WriteLine("Autologon is not signed by Microsoft Corporation: $($signature.Status)")
            exit 3
        }
        return $program
    } catch {
        [Console]::Error.WriteLine("could not fetch Autologon: $($_.Exception.Message)")
        exit 3
    }
}

function Test-AutologonOn {
    $flag = (Get-ItemProperty -Path $Winlogon -Name 'AutoAdminLogon' -ErrorAction SilentlyContinue).AutoAdminLogon
    $user = (Get-ItemProperty -Path $Winlogon -Name 'DefaultUserName' -ErrorAction SilentlyContinue).DefaultUserName
    $plain = ($UserName -split '\\')[-1]
    return ($flag -eq '1') -and ($user -ieq $plain)
}

if ($Mode -eq 'Setup') {
    if ($DisablePasswordless) { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' 0 }
    if ($DisableFastStartup) { Set-RegistryDword $PowerKey 'HiberbootEnabled' 0 }
    if ($RunAutologon) {
        $program = Get-AutologonProgram
        Start-Process -FilePath $program -Wait
        if (-not (Test-AutologonOn)) { exit 2 }
    }
    exit 0
}

# Undo
try {
    Set-ItemProperty -Path $Winlogon -Name 'AutoAdminLogon' -Value '0'
    Remove-ItemProperty -Path $Winlogon -Name 'DefaultPassword' -ErrorAction SilentlyContinue
} catch {
    [Console]::Error.WriteLine('registry write failed: Winlogon AutoAdminLogon')
    exit 4
}
if ($RestorePasswordless -ne '') { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' ([int]$RestorePasswordless) }
if ($RestoreFastStartup -ne '') { Set-RegistryDword $PowerKey 'HiberbootEnabled' ([int]$RestoreFastStartup) }
if ($RunAutologon) {
    $program = Get-AutologonProgram
    Start-Process -FilePath $program -Wait
}
exit 0
