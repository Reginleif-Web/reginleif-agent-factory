// Network of a Claude run (security.md T6, T13; agent-adapters.md "Open, decided in its phase", row "Network access of a
// profile"). The owner's decision: package registries (npm, PyPI, GitHub) are open by default, everything else is closed.
// What this module can and cannot do: it fixes the list, renders it as text for the agent and the owner, and gives the
// permission hook the host test. It is not a firewall: a program the profile allows can still open a socket (security.md,
// "Permission profiles and what they do not stop"). Widening the list in a profile is a dangerous operation (security.md).

export interface NetworkGroup {
	readonly name: string;
	readonly hosts: readonly string[];
}

/** The default allowlist: exact host names, no wildcards (a subdomain is another host). */
export const DEFAULT_NETWORK_GROUPS: readonly NetworkGroup[] = [
	{ name: "npm", hosts: ["registry.npmjs.org"] },
	{ name: "PyPI", hosts: ["pypi.org", "files.pythonhosted.org"] },
	{ name: "GitHub", hosts: ["github.com", "api.github.com", "codeload.github.com", "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] },
];

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

export const isValidHost = (host: string): boolean => host.length <= 253 && HOST.test(host);

/** The full allowlist: the defaults plus hosts an owner-approved record added. Invalid names are dropped, never guessed at. */
export function networkHosts(extra: readonly string[] = []): string[] {
	const hosts = new Set(DEFAULT_NETWORK_GROUPS.flatMap((group) => group.hosts));
	for (const raw of extra) {
		const host = raw.trim().toLowerCase();
		if (isValidHost(host)) hosts.add(host);
	}
	return [...hosts];
}

export const hostAllowed = (host: string, hosts: readonly string[]): boolean => hosts.includes(host.trim().toLowerCase().replace(/\.$/u, ""));

/** The text the agent gets in its system prompt and the owner sees in the profile. */
export function networkAllowlistText(extra: readonly string[] = []): string {
	const lines = DEFAULT_NETWORK_GROUPS.map((group) => `- ${group.name}: ${group.hosts.join(", ")}`);
	const added = networkHosts(extra).filter((host) => !DEFAULT_NETWORK_GROUPS.some((group) => group.hosts.includes(host)));
	if (added.length > 0) lines.push(`- added by the owner: ${added.join(", ")}`);
	return ["Network: only these hosts may be reached. Everything else is closed (no other site, API, package index or git remote).", ...lines, "A command that names any other host is refused."].join("\n");
}

const strip = (raw: string): string => raw.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");

/** Host of `https://user@host:port/path`, `ssh://git@host/x` or `git@host:org/repo`; null when the text names none. */
export function hostOfReference(value: string): string | null {
	const trimmed = value.trim().replace(/^["']|["']$/gu, "");
	const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/iu.exec(trimmed);
	if (scheme !== null) {
		const authority = (scheme[2] ?? "").split(/[/?#\\]/u)[0] ?? "";
		const afterUser = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
		const bracket = /^\[([^\]]+)\]/u.exec(afterUser);
		const host = bracket !== null ? (bracket[1] ?? "") : afterUser.replace(/:\d*$/u, "");
		return host === "" ? null : host.toLowerCase();
	}
	const scp = /^[\w.-]+@([\w.-]+):[^\s]*$/u.exec(trimmed);
	if (scp !== null) return (scp[1] ?? "").toLowerCase();
	const bare = /^([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?(?:[/?#].*)?$/iu.exec(strip(trimmed));
	return bare !== null ? (bare[1] ?? "").toLowerCase() : null;
}

/** Every host a command line names by URL or scp-style git address, in order of appearance. */
export function hostsInText(commandText: string): string[] {
	const found: string[] = [];
	for (const match of commandText.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>|;&)`]+/giu)) {
		const host = hostOfReference(match[0]);
		if (host !== null) found.push(host);
	}
	for (const match of commandText.matchAll(/(?:^|[\s'"=])([\w.-]+@[\w.-]+:[^\s'"<>|;&)`]+)/gu)) {
		const host = hostOfReference(match[1] ?? "");
		if (host !== null) found.push(host);
	}
	return found;
}
