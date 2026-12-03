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

	test("the registry writes are the three the spec names", () => {
		const writes = code.filter((line) => /Set-RegistryDword \$|Set-ItemProperty|Remove-ItemProperty/.test(line) && !line.includes("function"));
		expect(writes.map((line) => line.trim().replace(/\s+/g, " "))).toEqual([
			"if ($DisablePasswordless) { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' 0 }",
			"if ($DisableFastStartup) { Set-RegistryDword $PowerKey 'HiberbootEnabled' 0 }",
			"Set-ItemProperty -Path $Winlogon -Name 'AutoAdminLogon' -Value '0'",
			"Remove-ItemProperty -Path $Winlogon -Name 'DefaultPassword' -ErrorAction SilentlyContinue",
			"if ($RestorePasswordless -ne '') { Set-RegistryDword $PasswordlessKey 'DevicePasswordLessBuildVersion' ([int]$RestorePasswordless) }",
			"if ($RestoreFastStartup -ne '') { Set-RegistryDword $PowerKey 'HiberbootEnabled' ([int]$RestoreFastStartup) }",
		]);
	});

	test.skipIf(process.platform !== "win32")("PowerShell's parser accepts it", () => {
		const command = `$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }`;
		const run = spawnSyncHidden("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
		expect({ status: run.status, output: run.stdout }).toEqual({ status: 0, output: "" });
	});
});
