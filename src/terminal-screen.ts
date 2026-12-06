// What a terminal screen of Claude Code shows: whether the session is idle at its prompt. A port of `promptState` in raf-hub's
// terminal/state.mjs, which the relay itself uses to decide when a queued `/compact` may be typed; the two must agree, so a change
// there is a change here.
//
// Claude Code's input box, as observed on live screens: a rule (a right-aligned title may sit in it), the input line(s) starting with
// the pointer, a plain rule, then the footer. The footer of a running turn carries "esc to interrupt" in every frame; an idle session's
// footer does not. A dialog or menu replaces the box, or lists "Enter to select/confirm" / "Esc to cancel" or numbered options under its
// rule, so it never reads as idle.

export type PromptKind = "none" | "dialog" | "busy" | "idle";

const RULE = /^─{8,}(?:.*─)?$/u;
const PLAIN_RULE = /^─{20,}$/u;
const DIALOG = /Enter to (?:select|confirm)|Esc to cancel|Press Enter/u;
const POINTER = /^[❯>]/u;
const NUMBERED_OPTION = /^[❯>]\s*\d+\.\s/u;
const BUSY_FOOTER = /esc to interrupt/iu;

export const promptKind = (screen: string): PromptKind => {
	const lines = screen.split("\n").map((line) => line.trimEnd());
	const bottom = lines.findLastIndex((line) => PLAIN_RULE.test(line));
	let top = -1;
	for (let index = bottom - 1; bottom > 0 && index >= 0; index -= 1) {
		if (RULE.test(lines[index] ?? "")) { top = index; break; }
	}
	if (top < 0 || bottom - top < 2 || !POINTER.test(lines[top + 1] ?? "")) return "none";
	if (DIALOG.test(lines.slice(top).join("\n")) || NUMBERED_OPTION.test(lines[top + 1] ?? "")) return "dialog";
	if (BUSY_FOOTER.test(lines.slice(bottom + 1).join("\n"))) return "busy";
	return "idle";
};
