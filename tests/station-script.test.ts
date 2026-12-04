import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { spawnSyncHidden } from "../src/hidden-process.js";

// The elevated script cannot run in a test (it changes the registry and needs administrator rights), so its rules are checked on its text
// and, on Windows, by PowerShell's own parser.
const SCRIPT = join(import.meta.dir, "..", "scripts", "station", "setup-elevated.ps1");
const text = readFileSync(SCRIPT, "utf8").replaceAll("\r\n", "\n");
const code = text.split("\n").filter((line) => !line.trim().startsWith("#"));

describe("scripts/station/setup-elevated.ps1", () => {
	test("it never reads, prints or passes a password: DefaultPassword appears only in a removal", () => {
		const lines = code.filter((line) => /password/i.test(line.replace(/Passwordless/gi, "")));
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expect(line).toMatch(/Remove-ItemProperty .*-Name 'DefaultPassword'/);
		expect(code.join("\n")).not.toMatch(/ConvertFrom-SecureString|Read-Host|Get-Credential|LsaRetrievePrivateData/i);
	});

	test("Autologon is started with no arguments at all, so there is no command line to hold a password", () => {
		const starts = code.filter((line) => line.includes("Start-Process"));
		expect(starts).toEqual(["        Start-Process -FilePath $program -Wait", "    Start-Process -FilePath $program -Wait"]);
		for (const line of starts) expect(line).not.toMatch(/-ArgumentList|-Args|accepteula/i);
	});

	test("Autologon comes only from Microsoft's address, and is checked against Microsoft's signature in a folder only administrators can write", () => {
		expect(text).toContain("'https://download.sysinternals.com/files/AutoLogon.zip'");
		expect(code.filter((line) => /https?:\/\//.test(line))).toHaveLength(1);
		expect(text).toContain("Get-AuthenticodeSignature");
		expect(text).toContain("$signature.Status -ne 'Valid'");
		expect(text).toContain("^CN=Microsoft Corporation,");
		expect(text).toContain("$env:ProgramFiles 'raf-station\\autologon'");
		// The check comes before the start.
		expect(text.indexOf("Get-AuthenticodeSignature")).toBeLessThan(text.indexOf("Start-Process -FilePath $program"));
	});

	test("the registry writes are the ones the spec names, and Fast Startup is not among them", () => {
		const writes = code.filter((line) => /Set-RegistryDword \$|Set-ItemProperty|Remove-ItemProperty/.test(line) && !line.includes("function"));
		expect(writes.map((line) => line.trim().replace(/\s+/g, " "))).toEqual([
			"if ($DisablePasswordless) { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' 0 }",
			"Set-ItemProperty -Path $Winlogon -Name 'AutoAdminLogon' -Value '0'",
			"Remove-ItemProperty -Path $Winlogon -Name 'DefaultPassword' -ErrorAction SilentlyContinue",
			"if ($RestorePasswordless -ne '') { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' ([int]$RestorePasswordless) }",
		]);
		expect(code.join("\n")).not.toMatch(/Hiberboot|FastStartup|PowerKey/i);
	});

	test.skipIf(process.platform !== "win32")("PowerShell's parser accepts it", () => {
		expect(parserErrors(SCRIPT)).toEqual({ status: 0, output: "" });
	});
});

const parserErrors = (path: string): { status: number | null; output: string } => {
	const command = `$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }`;
	const run = spawnSyncHidden("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
	return { status: run.status, output: run.stdout };
};

// The channel script (`raf station allow-channel`) writes one fixed file under Program Files and nothing else.
const CHANNEL_SCRIPT = join(import.meta.dir, "..", "scripts", "station", "channel-elevated.ps1");
const channelText = readFileSync(CHANNEL_SCRIPT, "utf8").replaceAll("\r\n", "\n");
const channelCode = channelText.split("\n").filter((line) => !line.trim().startsWith("#"));

describe("scripts/station/channel-elevated.ps1", () => {
	test("the target is fixed in the script and is no parameter, so the step can write nowhere else", () => {
		expect(channelText).toContain("$Folder = Join-Path $env:ProgramFiles 'ClaudeCode'");
		expect(channelText).toContain("$Target = Join-Path $Folder 'managed-settings.json'");
		expect(channelText.match(/param\(([\s\S]*?)\n\)/)?.[1]).not.toMatch(/Path|Target|Folder|File\b/);
	});

	test("it reaches no network, registry or other program, and the only writes and removals are the target and its staging copy", () => {
		const body = channelCode.join("\n");
		expect(body).not.toMatch(/https?:|Invoke-WebRequest|Invoke-RestMethod|Start-Process|Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|Invoke-Expression|HKLM/i);
		const writes = channelCode.filter((line) => /WriteAllBytes|Move-Item|Remove-Item|New-Item/.test(line)).map((line) => line.trim().replace(/\s+/g, " "));
		expect(writes).toEqual([
			"if (Test-Path -LiteralPath $Target -PathType Leaf) { Remove-Item -LiteralPath $Target -Force }",
			"if (-not (Test-Path -LiteralPath $Folder)) { New-Item -ItemType Directory -Path $Folder -Force | Out-Null }",
			"[IO.File]::WriteAllBytes($staging, $bytes)",
			"Move-Item -LiteralPath $staging -Destination $Target -Force",
		]);
	});

	test("it refuses a file that is not what raf read before it writes or deletes anything", () => {
		expect(channelText).toContain("if ((Get-TargetSha256) -ne $ExpectedSha256.ToLowerInvariant())");
		expect(channelText.indexOf("exit 5")).toBeLessThan(channelText.indexOf("WriteAllBytes"));
		expect(channelText.indexOf("exit 5")).toBeLessThan(channelText.indexOf("Remove-Item"));
	});

	test.skipIf(process.platform !== "win32")("PowerShell's parser accepts it", () => {
		expect(parserErrors(CHANNEL_SCRIPT)).toEqual({ status: 0, output: "" });
	});
});
