import type { Messages } from "../messages.js";
import type {
	CallersAnswer,
	CommitRef,
	FileAnswer,
	FindAnswer,
	HistoryAnswer,
	Page,
	RelatedAnswer,
	StatusAnswer,
	SymbolAnswer,
	SymbolRef,
} from "./answers.js";

// The compact text of every answer: one line per hit, `path:line` first, a short tag after it. Every sentence and label is the
// message catalog's; the facts are the answer's. Written for an agent, so no decoration.

type MapMessages = Messages["map"];

const SHORT_HASH = 7;
const INDENT = "  ";

const locator = (symbol: Pick<SymbolRef, "path" | "line" | "endLine">): string => `${symbol.path}:${symbol.line}${symbol.endLine > symbol.line ? `-${symbol.endLine}` : ""}`;
const qualified = (symbol: Pick<SymbolRef, "name" | "parent">): string => (symbol.parent === null ? symbol.name : `${symbol.parent}.${symbol.name}`);
const moreLine = (m: MapMessages, page: Pick<Page<unknown>, "more">): string[] => (page.more > 0 ? [m.more(page.more)] : []);

const commitLine = (commit: CommitRef): string => {
	const lines = commit.added === null && commit.removed === null ? "" : `  +${commit.added ?? 0}/-${commit.removed ?? 0}`;
	const renamed = commit.renamedFrom === null ? "" : `  <- ${commit.renamedFrom}`;
	return `${commit.hash.slice(0, SHORT_HASH)}  ${commit.date}  ${commit.author}${lines}  ${commit.subject}${renamed}`;
};

const precisionLabel = (m: MapMessages, precision: "precise" | "by-name"): string => (precision === "precise" ? m.label.precise : m.label.byName);

export const renderFind = (m: MapMessages, answer: FindAnswer): string => {
	if (answer.hits.length === 0) return m.noHits(answer.query);
	const lines = answer.hits.map((hit) => {
		if (hit.kind === "symbol") return `${locator({ path: hit.path, line: hit.line, endLine: hit.endLine })}  ${hit.symbolKind} ${hit.name}`;
		if (hit.kind === "file") return `${hit.path}  ${m.label.file}`;
		return `${hit.hash.slice(0, SHORT_HASH)}  ${hit.date}  ${m.label.commit}  ${hit.subject}  (${hit.author})`;
	});
	return [...lines, ...moreLine(m, answer)].join("\n");
};

export const renderFile = (m: MapMessages, answer: FileAnswer): string => {
	const lines: string[] = [answer.language === null ? answer.path : `${answer.path}  ${answer.language}`];
	if (answer.parseError !== null) lines.push(m.parseError(answer.parseError));
	else if (answer.kind !== "text") lines.push(m.notParsed(answer.kind));
	else if (answer.language === null) lines.push(m.unknownLanguage());
	else if (answer.noGrammar) lines.push(m.noGrammar(answer.language));
	const section = <T>(title: string, page: Page<T>, line: (item: T) => string): void => {
		if (page.total === 0) return;
		lines.push(`${title}:`);
		for (const item of page.items) lines.push(`${INDENT}${line(item)}`);
		for (const more of moreLine(m, page)) lines.push(`${INDENT}${more}`);
	};
	section(m.label.symbols, answer.symbols, (symbol) => `${INDENT.repeat(symbol.depth)}${symbol.endLine > symbol.line ? `${symbol.line}-${symbol.endLine}` : symbol.line} ${symbol.kind} ${symbol.name}`);
	section(m.label.imports, answer.imports, (item) => (item.path === null ? `${item.target}  :${item.line}  ${m.label.byName}` : `${item.path}  :${item.line}`));
	section(m.label.importedBy, answer.importers, (item) => `${item.path}:${item.line}`);
	section(m.label.recentCommits, answer.commits, commitLine);
	section(m.label.changedWith, answer.related, (item) => `${item.path}  ${m.relatedLine(item.commits, item.fileCommits, item.lastDate)}`);
	return lines.join("\n");
};

export const renderSymbol = (m: MapMessages, answer: SymbolAnswer): string => {
	const lines: string[] = [m.definitions(answer.name, answer.definitions.total)];
	for (const symbol of answer.definitions.items) lines.push(`${INDENT}${locator(symbol)}  ${symbol.kind} ${qualified(symbol)}`);
	for (const more of moreLine(m, answer.definitions)) lines.push(`${INDENT}${more}`);
	if (answer.definitions.total > answer.details.length) lines.push(m.detailHint(answer.details.length));
	for (const detail of answer.details) {
		lines.push("", `${locator(detail.symbol)}  ${detail.symbol.kind} ${qualified(detail.symbol)}`);
		lines.push(`${m.label.callers} (${precisionLabel(m, detail.precision)}, ${detail.callers.total}):`);
		if (detail.precision === "by-name" && detail.reason !== null) lines.push(m.byNameNote(m.reason[detail.reason]));
		if (detail.callers.total === 0) lines.push(`${INDENT}${m.label.none}`);
		for (const use of detail.callers.items) lines.push(`${INDENT}${use.path}:${use.line}  ${use.kind}${use.in === null ? "" : `  ${m.label.enclosing} ${use.in.name}`}`);
		for (const more of moreLine(m, detail.callers)) lines.push(`${INDENT}${more}`);
		lines.push(`${m.label.calls} (${detail.callees.total}):`);
		if (detail.callees.total === 0) lines.push(`${INDENT}${m.label.none}`);
		for (const callee of detail.callees.items) {
			if (callee.precision === "precise") {
				const [definition] = callee.definitions;
				lines.push(`${INDENT}${definition === undefined ? callee.name : locator(definition)}  ${callee.name}  (${m.label.precise})`);
			} else if (callee.definitionsTotal === 0) lines.push(`${INDENT}${callee.name}  (${m.label.byName}, ${m.label.outsideRepository})`);
			else {
				const places = callee.definitions.map((definition) => locator(definition)).join(" ");
				const rest = callee.definitionsTotal > callee.definitions.length ? ` +${callee.definitionsTotal - callee.definitions.length}` : "";
				lines.push(`${INDENT}${callee.name}  ${places}${rest}  (${m.label.byName})`);
			}
		}
		for (const more of moreLine(m, detail.callees)) lines.push(`${INDENT}${more}`);
	}
	return lines.join("\n");
};

export const renderCallers = (m: MapMessages, answer: CallersAnswer): string => {
	const lines: string[] = [];
	for (const group of answer.groups) {
		const [first] = group.targets;
		const places = group.targets.map((target) => locator(target)).join(", ");
		lines.push(`${places}  ${first?.kind ?? ""} ${first === undefined ? answer.name : qualified(first)}  (${m.label.callers}, ${precisionLabel(m, group.precision)}, ${group.uses.total})`);
		if (group.precision === "by-name" && group.reason !== null) lines.push(m.byNameNote(m.reason[group.reason]));
		if (group.uses.total === 0) lines.push(`${INDENT}${m.label.none}`);
		for (const use of group.uses.items) lines.push(`${INDENT}${use.path}:${use.line}  ${use.kind}${use.in === null ? "" : `  ${m.label.enclosing} ${use.in.name}`}`);
		for (const more of moreLine(m, group.uses)) lines.push(`${INDENT}${more}`);
		if (group.imports > 0) lines.push(`${INDENT}${m.importsNotShown(group.imports)}`);
	}
	if (answer.groupsMore > 0) lines.push(m.more(answer.groupsMore));
	if (answer.unresolved.total > 0) {
		lines.push(m.moreDefinitions(answer.unresolved.total));
		for (const symbol of answer.unresolved.items) lines.push(`${INDENT}${locator(symbol)}  ${symbol.kind} ${qualified(symbol)}`);
		for (const more of moreLine(m, answer.unresolved)) lines.push(`${INDENT}${more}`);
	}
	return lines.join("\n");
};

export const renderHistory = (m: MapMessages, answer: HistoryAnswer): string => {
	const lines: string[] = [];
	if (answer.target === "file") {
		lines.push(m.historyHeader(answer.path, answer.commits.total), ...answer.commits.items.map(commitLine), ...moreLine(m, answer.commits));
		return lines.join("\n");
	}
	for (const entry of answer.entries) {
		lines.push(m.symbolHistoryHeader(qualified(entry.symbol), entry.symbol.path, entry.symbol.line, entry.symbol.endLine, entry.commits.total));
		if (!entry.inHead) lines.push(m.historyNotInHead());
		if (entry.uncommittedInRange) lines.push(m.historyUncommitted());
		if (entry.capped) lines.push(m.historyCapped(entry.commits.total));
		lines.push(...entry.commits.items.map(commitLine), ...moreLine(m, entry.commits));
	}
	return lines.join("\n");
};

export const renderRelated = (m: MapMessages, answer: RelatedAnswer): string => {
	const lines: string[] = [m.relatedHeader(answer.path, answer.commits)];
	if (answer.files.total === 0) lines.push(`${INDENT}${m.label.none}`);
	for (const file of answer.files.items) lines.push(`${INDENT}${file.path}  ${m.relatedLine(file.commits, file.fileCommits, file.lastDate)}`);
	for (const more of moreLine(m, answer.files)) lines.push(`${INDENT}${more}`);
	return lines.join("\n");
};

export const renderStatus = (m: MapMessages, answer: StatusAnswer): string => {
	const s = m.status;
	const lines: string[] = [`${s.database}: ${answer.database}`, `${s.worktree}: ${answer.worktree}`];
	if (!answer.built) {
		lines.push(answer.needsRebuild ? s.schemaOld : s.notBuilt);
		return lines.join("\n");
	}
	const f = answer.files;
	lines.push(`${s.files}: ${f.total} (${s.indexed} ${f.indexed}, ${s.pending} ${f.pending}, ${s.parseErrors} ${f.parseErrors}, ${s.binary} ${f.binary}, ${s.large} ${f.large}, ${s.other} ${f.other})`);
	lines.push(`${s.languages}: ${answer.languages.map((row) => `${row.language} ${row.files}`).join(", ")}`);
	if (answer.withoutGrammar.length > 0) lines.push(`${s.withoutGrammar}: ${answer.withoutGrammar.join(", ")}`);
	lines.push(`${s.commits}: ${answer.commits}`, `${s.lastCommit}: ${answer.lastCommit === null ? m.label.none : answer.lastCommit.slice(0, SHORT_HASH)}`);
	lines.push(`${s.build}: ${answer.unfinished ? s.unfinished : s.complete}`);
	return lines.join("\n");
};
