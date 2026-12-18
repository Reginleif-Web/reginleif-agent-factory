// What a failed subprocess's output becomes in an error message. A tool prints what it is doing first and what went wrong last
// (Git: "Updating files: 43% (3/7)" rewritten in place with carriage returns, then "error: unable to create file ..."), so a
// message cut to the first characters shows the progress and loses the error. This is the one place that shortens such text:
// progress lines go, the end stays.

/** Longest text of one subprocess's output in an error message. The length the Git layer's messages always had (worker/git/hardening.ts). */
export const ERROR_TAIL_CHARS = 500;

// One progress report of a tool: "<Phase words>: <n>%", optionally "(<done>/<total>)" and ", <detail>" (Git's progress meter;
// `remote: ` prefixes the ones the other side sends). Matched on a whole segment, so an error that merely mentions a percentage stays.
const PROGRESS_SEGMENT = /^(?:remote:\s*)?[A-Za-z][A-Za-z ]*:\s+\d{1,3}%(?:\s*\(\d+\/\d+\))?(?:,.*)?$/u;

/**
 * The end of `text`, at most `max` characters: carriage returns count as line ends (a progress meter rewrites its line with them),
 * progress segments and empty lines are dropped, and when what is left is longer than `max` the front is cut and marked with "…".
 */
export function errorTail(text: string, max: number = ERROR_TAIL_CHARS): string {
	const kept = text.split(/\r\n|\r|\n/u).map((segment) => segment.trimEnd()).filter((segment) => segment.trim().length > 0 && !PROGRESS_SEGMENT.test(segment.trim()));
	const joined = kept.join("\n").trim();
	return joined.length <= max ? joined : `…${joined.slice(-(max - 1))}`;
}
