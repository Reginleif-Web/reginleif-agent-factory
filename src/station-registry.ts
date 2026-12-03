import type { RuntimePorts } from "./ports.js";

// Reads of the three registry places the unattended station depends on. Reads only: the writes need administrator rights and live in
// scripts/station/setup-elevated.ps1, the one elevated step. Every read names one value with `/v`, so a query never prints a neighbour
// such as `DefaultPassword` (the Winlogon key can hold one), and no code here reads or asks for a password.

export const WINLOGON_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon";
export const PASSWORDLESS_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device";
export const POWER_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power";
const REG_TIMEOUT_MS = 10_000;
const VALUE_LINE = /^\s+\S+\s+(REG_[A-Z_]+)(?:\s+(.*))?$/;

// `value` null: the value does not exist. `error` set: the query itself could not be run, so nothing is known.
export type RegistryRead = { value: string | null; error: string | null };

export const readRegistryValue = async (runtime: RuntimePorts, key: string, name: string): Promise<RegistryRead> => {
	const run = await runtime.process.run("reg", ["query", key, "/v", name], { timeoutMs: REG_TIMEOUT_MS });
	if (!run.ok) return { value: null, error: run.error };
	// `reg query` exits 1 for a value or key that is not there; that is an answer, not a failure.
	if (run.value.exitCode !== 0) return { value: null, error: null };
	for (const line of run.value.stdout.split(/\r?\n/)) {
		const match = VALUE_LINE.exec(line);
		if (match !== null) return { value: (match[2] ?? "").trim(), error: null };
	}
	return { value: null, error: null };
};

// A DWORD reads as `0x0`; a number or a decimal string reads as itself. Anything else is null.
export const dwordOf = (value: string | null): number | null => {
	if (value === null) return null;
	const parsed = /^0x[0-9a-f]+$/i.test(value) ? Number.parseInt(value, 16) : /^\d+$/.test(value) ? Number(value) : Number.NaN;
	return Number.isSafeInteger(parsed) ? parsed : null;
};

export type AutologonState = { enabled: boolean | "unknown"; user: string | null };

export const readAutologon = async (runtime: RuntimePorts): Promise<AutologonState> => {
	const [flag, user] = await Promise.all([readRegistryValue(runtime, WINLOGON_KEY, "AutoAdminLogon"), readRegistryValue(runtime, WINLOGON_KEY, "DefaultUserName")]);
	return { enabled: flag.error === null ? flag.value === "1" : "unknown", user: user.error === null ? user.value : null };
};

export type SignInSettings = { passwordless: number | null; fastStartup: number | null; autologon: AutologonState };

export const readSignInSettings = async (runtime: RuntimePorts): Promise<SignInSettings> => {
	const [passwordless, fastStartup, autologon] = await Promise.all([
		readRegistryValue(runtime, PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion"),
		readRegistryValue(runtime, POWER_KEY, "HiberbootEnabled"),
		readAutologon(runtime),
	]);
	return { passwordless: dwordOf(passwordless.value), fastStartup: dwordOf(fastStartup.value), autologon };
};
