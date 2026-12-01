# The worker's window onto the Windows credential store (Credential Manager). Called by worker/credentials.ts, one action per run:
#   credential-store.ps1 read  <target>   writes the secret as base64 to stdout; exit 3 when there is none
#   credential-store.ps1 write <target>   takes the secret as base64 on stdin
#   credential-store.ps1 discard <target>   drops the credential; exit 3 when there is none (a secret handed over once: the owner token)
# The secret never travels on a command line or in the environment. A generic credential of the current user, local machine only.
param(
	[Parameter(Mandatory = $true)][ValidateSet('read', 'write', 'discard')][string]$Action,
	[Parameter(Mandatory = $true)][string]$Target
)
$ErrorActionPreference = 'Stop'

$source = @(
	'using System;',
	'using System.Runtime.InteropServices;',
	'public static class AfCred {',
	'  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
	'  struct CREDENTIAL {',
	'    public uint Flags; public uint Type; public string TargetName; public string Comment;',
	'    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
	'    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;',
	'    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;',
	'  }',
	'  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredReadW(string target, uint type, uint flags, out IntPtr cred);',
	'  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredWriteW(ref CREDENTIAL cred, uint flags);',
	'  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredDeleteW(string target, uint type, uint flags);',
	'  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);',
	'  public static bool Discard(string target) {',
	'    if (CredDeleteW(target, 1, 0)) return true;',
	'    if (Marshal.GetLastWin32Error() == 1168) return false;',
	'    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
	'  }',
	'  public static byte[] Read(string target) {',
	'    IntPtr ptr;',
	'    if (!CredReadW(target, 1, 0, out ptr)) { if (Marshal.GetLastWin32Error() == 1168) return null; throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }',
	'    try { CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL)); byte[] blob = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, blob, 0, blob.Length); return blob; }',
	'    finally { CredFree(ptr); }',
	'  }',
	'  public static void Write(string target, byte[] blob) {',
	'    if (blob.Length > 2560) throw new ArgumentException("a credential holds at most 2560 bytes");',
	'    IntPtr mem = Marshal.AllocHGlobal(blob.Length == 0 ? 1 : blob.Length);',
	'    try {',
	'      Marshal.Copy(blob, 0, mem, blob.Length);',
	'      CREDENTIAL c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.CredentialBlobSize = (uint)blob.Length; c.CredentialBlob = mem; c.Persist = 2; c.UserName = "agent-factory";',
	'      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
	'    } finally { Marshal.FreeHGlobal(mem); }',
	'  }',
	'}'
) -join "`n"
Add-Type -TypeDefinition $source

if ($Action -eq 'read') {
	$blob = [AfCred]::Read($Target)
	if ($null -eq $blob) { exit 3 }
	[Console]::Out.Write([Convert]::ToBase64String($blob))
	exit 0
}
if ($Action -eq 'discard') {
	if ([AfCred]::Discard($Target)) { exit 0 }
	exit 3
}
$text = [Console]::In.ReadToEnd().Trim()
[AfCred]::Write($Target, [Convert]::FromBase64String($text))
exit 0
