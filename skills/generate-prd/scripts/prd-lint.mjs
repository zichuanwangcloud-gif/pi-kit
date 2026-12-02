#!/usr/bin/env node

// Deterministic form checks for a PRD written from ../references/prd-template.md.
//
// Public CLI contract (documented in ../SKILL.md):
//   node prd-lint.mjs <prd.md>            human-readable findings, exit 1 when any error
//   node prd-lint.mjs <prd.md> --json     same findings as JSON on stdout
//   node prd-lint.mjs <prd.md> --export   print the external-submission body on stdout:
//                                         frontmatter and local-only sections removed,
//                                         chapters renumbered. Never writes a file.
//
// This checks FORM only: placeholders, banned wording, traceability, table gaps, numbering,
// and whether the "ready for dev" claim is consistent with the open questions. It cannot tell
// whether a value was invented — that is what the source column and the independent review are for.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FUZZY_WORDS = ["尽快", "友好提示", "合理", "大概", "优化一下", "体验更好", "正常情况下"];
export const SOURCE_LABELS = ["原话", "用户确认", "现状取证", "行业惯例", "AI 推测"];
const LOCAL_MARKER = "<!-- local-only -->";
export const REVIEW_STATES = ["未评审", "独立评审通过", "独立评审-带已知问题", "冷读自审"];
const LOCAL_ONLY_ALLOWED = /事实核实台账|访谈与确认记录|竞品参照/u;
// Substring bans that must not fire on ordinary business words: 待定时任务, 符合理赔, 大概率.
const UNDECIDED = /\bTBD\b|\bTODO\b|待定(?!时)|后面再说/u;
const FUZZY_PATTERNS = FUZZY_WORDS.map((word) => {
	if (word === "合理") return [word, /(?<!符)合理/u];
	if (word === "大概") return [word, /大概(?!率)/u];
	return [word, new RegExp(word, "u")];
});
const TEMPLATE_NOTE = /^>\s*\*\*(?:条件章节|强制章节|完整档强制章节|硬要求|填写说明|绘制要求)/u;
const CODE_LEVEL = [
	/(?:^|[\s(（])[\w.-]+\/[\w./-]+\.(?:ts|tsx|js|jsx|mjs|vue|py|go|java|kt|rs|rb|php|sql)\b/u,
	/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[\w/{}:.-]+/u,
];

const splitCells = (line) =>
	line
		.trim()
		.replace(/^\|/u, "")
		.replace(/\|$/u, "")
		.split(/(?<!\\)\|/u)
		.map((cell) => cell.trim());
const isSeparator = (line) => /^\s*\|?[\s:|-]+\|?\s*$/u.test(line) && line.includes("-");
// Quoted spans and inline code are verbatim material (original wording, exact UI copy), not the
// author's own prose, so banned-wording and placeholder checks skip them.
const prose = (text) => text.replace(/`[^`]*`|「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/gu, "");

export function parsePrd(text) {
	const raw = text.split(/\r?\n/u);
	const frontmatter = new Map();
	let bodyStart = 0;
	if (raw[0]?.trim() === "---") {
		const end = raw.findIndex((line, index) => index > 0 && line.trim() === "---");
		if (end > 0) {
			for (const line of raw.slice(1, end)) {
				const field = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/u);
				if (!field) continue;
				const value = field[2].trim().match(/^("[^"]*"|'[^']*'|[^#]*)/u)[1].trim();
				frontmatter.set(field[1], value.replace(/^["']|["']$/gu, ""));
			}
			bodyStart = end + 1;
		}
	}
	const lines = [];
	const headings = [];
	let inFence = false;
	for (let i = bodyStart; i < raw.length; i += 1) {
		const textLine = raw[i];
		const fenceEdge = /^\s*(?:```|~~~)/u.test(textLine);
		const line = { index: lines.length, n: i + 1, text: textLine, fenced: inFence || fenceEdge, heading: null };
		if (fenceEdge) inFence = !inFence;
		else if (!inFence) {
			const heading = textLine.match(/^(#{1,6})\s+(.+?)\s*$/u);
			if (heading) {
				line.heading = { level: heading[1].length, title: heading[2] };
				headings.push(line);
			}
		}
		lines.push(line);
	}
	const sections = headings.map((line, position) => {
		let end = lines.length;
		for (let next = position + 1; next < headings.length; next += 1) {
			if (headings[next].heading.level <= line.heading.level) {
				end = headings[next].index;
				break;
			}
		}
		const nextHeading = headings[position + 1]?.index ?? lines.length;
		return { ...line.heading, n: line.n, start: line.index, end, ownEnd: Math.min(end, nextHeading) };
	});
	for (const section of sections) {
		section.localOnly = lines.slice(section.start, section.ownEnd).some((line) => line.text.includes(LOCAL_MARKER));
	}
	const localOnly = new Set();
	for (const section of sections.filter((s) => s.localOnly)) {
		for (let i = section.start; i < section.end; i += 1) localOnly.add(i);
	}
	return { frontmatter, lines, sections, localOnly, hasFrontmatter: bodyStart > 0 };
}

function tablesIn(doc, section) {
	const tables = [];
	let current = null;
	for (const line of doc.lines.slice(section.start + 1, section.end)) {
		const isRow = !line.fenced && /^\s*\|/u.test(line.text);
		if (!isRow) {
			current = null;
			continue;
		}
		if (!current) {
			current = { header: splitCells(line.text), rows: [] };
			tables.push(current);
		} else if (!isSeparator(line.text)) {
			current.rows.push({ n: line.n, cells: splitCells(line.text) });
		}
	}
	return tables;
}

export function lintPrd(text) {
	const doc = parsePrd(text);
	const findings = [];
	const add = (level, code, n, message) => findings.push({ level, code, line: n, message });
	const error = (code, n, message) => add("error", code, n, message);
	const warn = (code, n, message) => add("warn", code, n, message);
	// Never match the document title: a feature named 「验收标准模板管理」 is not the 验收标准 section.
	const find = (pattern, level) => doc.sections.find((s) => s.level >= 2 && pattern.test(s.title) && (!level || s.level === level));
	const column = (table, pattern) => table.header.findIndex((cell) => pattern.test(cell));

	// --- frontmatter ---
	if (!doc.hasFrontmatter) error("FM-MISSING", 1, "缺少 frontmatter");
	for (const key of ["feature", "module", "status", "version", "tier", "ui_change", "ready_for_dev", "open_questions", "review"]) {
		if (doc.hasFrontmatter && !doc.frontmatter.get(key)) error("FM-FIELD", 1, `frontmatter 缺少字段 ${key}`);
	}
	const tier = doc.frontmatter.get("tier") ?? "";
	const lite = tier.includes("简化");
	if (tier && !/^(?:完整档|简化档)$/u.test(tier)) error("FM-TIER", 1, `tier 只能是「完整档」或「简化档」，当前为「${tier}」`);

	const review = doc.frontmatter.get("review") ?? "";
	if (review && !REVIEW_STATES.includes(review)) error("FM-REVIEW", 1, `review 只能是 ${REVIEW_STATES.join(" / ")}，当前为「${review}」`);
	const uiChange = doc.frontmatter.get("ui_change");
	if (uiChange && !/^(?:true|false)$/u.test(uiChange)) error("FM-UI", 1, "ui_change 只能是 true 或 false");
	for (const section of doc.sections.filter((s) => s.localOnly && !LOCAL_ONLY_ALLOWED.test(s.title))) {
		error("LOCAL-ONLY-MISUSE", section.n, `「${section.title}」不允许标为本地留存；只有事实核实台账、访谈与确认记录、竞品参照可以`);
	}

	// --- chapters ---
	const chapters = doc.sections.filter((s) => s.level === 2);
	chapters.forEach((chapter, position) => {
		const number = Number(chapter.title.match(/^(\d+)\./u)?.[1]);
		if (number !== position + 1) error("NUMBERING", chapter.n, `章节编号不连续：第 ${position + 1} 个二级标题是「${chapter.title}」`);
		const subs = doc.sections.filter((s) => s.level === 3 && s.start > chapter.start && s.start < chapter.end);
		subs.forEach((sub, index) => {
			const match = sub.title.match(/^(\d+)\.(\d+)\s/u);
			if (match && (Number(match[1]) !== position + 1 || Number(match[2]) !== index + 1)) {
				error("NUMBERING", sub.n, `小节编号不连续：「${sub.title}」应为 ${position + 1}.${index + 1}`);
			}
		});
	});
	const requiredChapters = [
		[/概述/u, "概述", true],
		[/需求与验收/u, "需求与验收", true],
		[/技术约束/u, "技术约束", true],
		[/排除项/u, "排除项", true],
		[/待确认与遗留/u, "待确认与遗留", true],
		[/验收走查清单/u, "验收走查清单", false],
		[/影响范围/u, "影响范围", false],
		[/非功能要求/u, "非功能要求", false],
	];
	for (const [pattern, label, always] of requiredChapters) {
		if (!find(pattern, 2) && (always || !lite)) error("CHAPTER-MISSING", 1, `缺少章节「${label}」`);
	}
	for (const [pattern, label] of [[/背景与问题/u, "背景与问题"], [/术语对照表/u, "术语对照表"], [/访谈与确认记录/u, "访谈与确认记录"], [/需求清单/u, "需求清单"], [/验收标准/u, "验收标准"], [/待确认清单/u, "待确认清单"]]) {
		if (!find(pattern)) error("SECTION-MISSING", 1, `缺少小节「${label}」`);
	}
	if (!lite) {
		for (const label of ["业务规则", "异常与边界", "数据规则", "权限矩阵", "文案清单"]) {
			if (!find(new RegExp(label, "u"))) error("SECTION-MISSING", 1, `完整档缺少小节「${label}」（确实不涉及时保留标题并写一行「不适用：理由」）`);
		}
	}

	// --- line-level wording ---
	const pendingSection = find(/待确认与遗留/u, 2);
	const techSection = find(/技术约束/u, 2);
	const inRange = (section, index) => Boolean(section) && index >= section.start && index < section.end;
	for (const line of doc.lines) {
		if (line.fenced || doc.localOnly.has(line.index)) continue;
		if (TEMPLATE_NOTE.test(line.text)) error("TEMPLATE-NOTE", line.n, "模板里的填写说明引用块被带进了成品，删除");
		if (line.heading) continue;
		const body = prose(line.text);
		for (const [word, pattern] of FUZZY_PATTERNS) {
			if (pattern.test(body)) error("FUZZY", line.n, `模糊词「${word}」：写成可判定的数值、状态或准确文案（引用原话请放进「」）`);
		}
		// {待支付, 已支付} is an enumeration, not a placeholder; a bare "..." is an unfilled template slot.
		if (/\{[^{},，、\n]{1,60}\}/u.test(body) || /_{3,}/u.test(body) || /(?:^|[\s|，、：])(?:\.{3}|…{1,2})(?=$|[\s|，、。])/u.test(body)) {
			error("PLACEHOLDER", line.n, "残留占位符或未填的「...」（文案里的变量请用反引号包住）");
		}
		if (UNDECIDED.test(body)) error("UNDECIDED", line.n, "未定项：改成「待确认（Q-xxx）」并在待确认清单登记责任人与期限");
		if (!inRange(pendingSection, line.index)) {
			const rest = body.replaceAll("拓展项-待确认", "").replaceAll("待确认清单", "").replaceAll("待确认与遗留", "");
			if (rest.includes("待确认") && !/Q-\d+/u.test(rest)) error("PENDING-UNTRACKED", line.n, "「待确认」没有挂 Q 编号（它若是业务里的状态名，请用「」或反引号包住）");
		}
		if (!inRange(techSection, line.index) && CODE_LEVEL.some((pattern) => pattern.test(line.text.replace(/`[^`]*`/gu, "")))) {
			error("CODE-LEVEL", line.n, "正文出现代码级信息（文件路径或接口端点）；现状证据放进事实核实台账，代码入口放进技术约束章；对外契约本身请用反引号包住");
		}
	}

	// --- requirements, rules, acceptance criteria ---
	const requirements = new Map();
	const reqSection = find(/需求清单/u);
	// Verbatim interview records. A row may only claim 用户确认 by pointing at one of them, so that a
	// reviewer who never saw the conversation can read what the user actually said.
	const records = new Set();
	const recordSection = find(/访谈与确认记录/u);
	if (recordSection) {
		for (const table of tablesIn(doc, recordSection)) {
			for (const row of table.rows) {
				const id = row.cells[0]?.match(/^C-\d+$/u)?.[0];
				if (id) records.add(id);
			}
		}
	}
	const guesses = []; // { n, what, qids, priority }
	const sourceCheck = (cell, n, what, row) => {
		const label = SOURCE_LABELS.find((item) => cell.startsWith(item));
		if (!label) {
			error("SOURCE-MISSING", n, `${what} 的来源必须以 ${SOURCE_LABELS.join(" / ")} 之一开头，当前为「${cell}」`);
			return;
		}
		if (label === "用户确认") {
			const ids = cell.match(/C-\d+/gu) ?? [];
			if (!ids.length) error("CONFIRM-UNTRACED", n, `${what} 标为用户确认却没有指向确认记录（写成「用户确认（C-xxx）」）`);
			for (const id of ids) if (!records.has(id)) error("CONFIRM-UNDEFINED", n, `${what} 引用了访谈与确认记录里没有的 ${id}`);
		}
		if (label === "AI 推测") {
			const qids = cell.match(/Q-\d+/gu) ?? [];
			if (!qids.length) error("GUESS-UNTRACKED", n, `${what} 标为 AI 推测却没有挂 Q 编号`);
			guesses.push({ n, what, qids, priority: row?.priority ?? null });
			// A guessed value written into the body reads as a decision. The slot must say 待确认;
			// candidate values belong in the open-question row.
			if (row?.valueCells && !row.valueCells.some((value) => /待确认（Q-\d+）/u.test(value))) {
				error("GUESS-AS-FACT", n, `${what} 来源是 AI 推测，但内容写成了确定的说法；该处写「待确认（Q-xxx）」，候选值写进待确认清单`);
			}
		}
	};
	if (reqSection) {
		for (const table of tablesIn(doc, reqSection)) {
			const priority = column(table, /优先级/u);
			const source = column(table, /来源/u);
			if (source < 0) error("SOURCE-COLUMN", reqSection.n, "需求清单缺少「来源」列");
			for (const row of table.rows) {
				const id = row.cells[0]?.match(/^R-\d+$/u)?.[0];
				if (!id) continue;
				requirements.set(id, { n: row.n, priority: row.cells[priority] ?? "" });
				if (!/^P[0-2]$/u.test(row.cells[priority] ?? "")) error("PRIORITY", row.n, `${id} 的优先级必须是 P0 / P1 / P2`);
				if (source >= 0) sourceCheck(row.cells[source] ?? "", row.n, id, { priority: row.cells[priority] ?? "" });
			}
		}
		if (!requirements.size) error("REQ-EMPTY", reqSection.n, "需求清单没有任何 R-xxx 行");
	}
	if (lite && requirements.size > 3) error("TIER-TOO-BIG", reqSection?.n ?? 1, `简化档最多 3 条需求，当前 ${requirements.size} 条；改为完整档`);
	for (const label of ["业务规则", "异常与边界", "数据规则", "权限矩阵"]) {
		const section = find(new RegExp(label, "u"));
		if (!section) continue;
		for (const table of tablesIn(doc, section)) {
			const source = column(table, /来源/u);
			if (source < 0) {
				error("SOURCE-COLUMN", section.n, `「${label}」表缺少「来源」列`);
				continue;
			}
			for (const row of table.rows) {
				sourceCheck(row.cells[source] ?? "", row.n, `「${label}」第 ${row.n} 行`, { valueCells: row.cells.filter((_, i) => i !== source) });
			}
		}
	}

	const criteria = new Map();
	const acSection = find(/验收标准/u);
	if (acSection) {
		let owner = null;
		let current = null;
		const perRequirement = new Map();
		for (const line of doc.lines.slice(acSection.start + 1, acSection.end)) {
			if (line.heading) {
				current = null;
				owner = line.heading.title.match(/R-\d+/u)?.[0] ?? null;
				if (owner && !requirements.has(owner)) error("AC-ORPHAN", line.n, `验收标准挂在需求清单里不存在的 ${owner} 下`);
				continue;
			}
			if (line.fenced) continue;
			// Indented lines continue the criterion above, so GIVEN / WHEN / THEN may be split
			// across sub-bullets.
			if (/^\s+\S/u.test(line.text) && current) {
				current.text += ` ${line.text}`;
				continue;
			}
			if (!/^[-*]\s/u.test(line.text)) continue;
			const id = line.text.match(/AC-\d+/u)?.[0];
			if (!id) {
				current = null;
				error("AC-NO-ID", line.n, "验收标准缺少 AC-xxx 编号");
				continue;
			}
			if (criteria.has(id)) error("AC-DUPLICATE", line.n, `${id} 重复`);
			current = { n: line.n, owner, text: line.text };
			criteria.set(id, current);
			if (!owner) error("AC-ORPHAN", line.n, `${id} 没有挂在任何 R-xxx 标题下`);
			else perRequirement.set(owner, (perRequirement.get(owner) ?? 0) + 1);
		}
		for (const [id, item] of criteria) {
			if (!["GIVEN", "WHEN", "THEN"].every((word) => item.text.toUpperCase().includes(word))) {
				error("AC-FORM", item.n, `${id} 不是完整的 GIVEN / WHEN / THEN`);
			}
		}
		for (const [id, requirement] of requirements) {
			if (!perRequirement.get(id)) error("REQ-NO-AC", requirement.n, `${id} 没有任何验收标准`);
		}
		const minimum = lite ? 1 : 3;
		if (criteria.size < minimum) error("AC-COUNT", acSection.n, `${tier || "该档位"}至少需要 ${minimum} 条验收标准，当前 ${criteria.size} 条`);
	}

	const walkSection = find(/验收走查清单/u, 2);
	if (walkSection) {
		const covered = new Set();
		for (const table of tablesIn(doc, walkSection)) {
			const cover = column(table, /覆盖验收/u);
			if (cover < 0) error("WALK-COLUMN", walkSection.n, "验收走查清单缺少「覆盖验收」列");
			for (const row of table.rows) {
				if (!/^F-\d+$/u.test(row.cells[0] ?? "")) continue;
				const ids = (row.cells[cover] ?? "").match(/AC-\d+/gu) ?? [];
				if (!ids.length) error("WALK-NO-AC", row.n, `${row.cells[0]} 没有关联任何 AC`);
				for (const id of ids) {
					if (!criteria.has(id)) error("WALK-DANGLING", row.n, `${row.cells[0]} 引用了不存在的 ${id}`);
					covered.add(id);
				}
			}
		}
		for (const [id, item] of criteria) {
			if (!covered.has(id)) error("AC-NOT-WALKED", item.n, `${id} 没有出现在验收走查清单里`);
		}
	}

	// --- tables that must not have gaps ---
	for (const label of ["业务规则", "异常与边界", "数据规则", "权限矩阵", "文案清单", "验收走查清单", "待确认清单", "术语对照表"]) {
		const section = find(new RegExp(label, "u"));
		if (!section) continue;
		const tables = tablesIn(doc, section);
		for (const table of tables) {
			for (const row of table.rows) {
				if (row.cells.some((cell) => cell === "")) error("EMPTY-CELL", row.n, `「${label}」表有空单元格；确实不涉及写「不适用」，拿不到写「待确认（Q-xxx）」`);
			}
		}
		const bodyText = doc.lines.slice(section.start + 1, section.end).map((line) => line.text).join("\n");
		const hasRows = tables.some((table) => table.rows.length > 0);
		if (!hasRows && !/不适用[:：]\s*\S|^\s*无[。.]?\s*$/mu.test(bodyText)) {
			error("TABLE-EMPTY", section.n, `「${label}」没有内容；不涉及时写一行「不适用：理由」（待确认清单为空时写「无」）`);
		}
	}

	// --- out of scope, wireframes ---
	const outSection = find(/排除项/u, 2);
	if (outSection) {
		const bullets = doc.lines.slice(outSection.start + 1, outSection.end).filter((line) => /^\s*[-*]\s+\S/u.test(line.text));
		if (!bullets.length) error("SCOPE-EMPTY", outSection.n, "排除项为空；确实没有时写「- 无：理由」");
	}
	const nfrSection = find(/非功能要求/u, 2);
	if (nfrSection) {
		for (const line of doc.lines.slice(nfrSection.start + 1, nfrSection.end)) {
			if (!/^\s*[-*]\s/u.test(line.text) || !/\d/u.test(prose(line.text))) continue;
			if (!new RegExp(`来源[:：]\\s*(?:${SOURCE_LABELS.join("|")})`, "u").test(line.text) && !/待确认（Q-\d+）/u.test(line.text)) {
				error("NFR-NO-SOURCE", line.n, "非功能要求里的数值必须写明（来源：标签），拿不到写「待确认（Q-xxx）」");
			}
		}
	}
	const uiSection = find(/页面 UI/u, 2);
	if (uiChange === "true" && !uiSection) error("UI-CHAPTER-MISSING", 1, "ui_change=true，但没有「页面 UI/UX 设计」章");
	if (uiSection && !doc.lines.slice(uiSection.start, uiSection.end).some((line) => line.fenced)) {
		error("WIREFRAME-MISSING", uiSection.n, "页面 UI/UX 设计章节没有线框图代码块");
	}

	// --- open questions and the ready-for-dev claim ---
	const questions = new Map();
	const questionSection = find(/待确认清单/u);
	if (questionSection) {
		for (const table of tablesIn(doc, questionSection)) {
			const blocking = column(table, /阻塞/u);
			const owner = column(table, /责任人/u);
			const due = column(table, /期限/u);
			for (const row of table.rows) {
				const id = row.cells[0]?.match(/^Q-\d+$/u)?.[0];
				if (!id) continue;
				questions.set(id, { n: row.n, blocking: /^是/u.test(row.cells[blocking] ?? "") });
				if (due >= 0 && !/^(?:\d{4}-\d{2}-\d{2}|未约定)/u.test(row.cells[due] ?? "")) {
					error("Q-DUE", row.n, `${id} 的期限写日期（YYYY-MM-DD）；没有人给过日期就写「未约定」，不要自己定一个`);
				}
				if (!/^[是否]/u.test(row.cells[blocking] ?? "")) error("Q-BLOCKING", row.n, `${id} 的「阻塞开工」必须写「是」或「否」`);
				const ownerCell = row.cells[owner] ?? "";
				if (!ownerCell || /^(?:—|-|无|未知|有关人员|相关人员)$/u.test(ownerCell)) error("Q-NO-OWNER", row.n, `${id} 缺少责任人（写具体角色）`);
			}
		}
	}
	const referenced = new Map();
	for (const line of doc.lines) {
		if (inRange(questionSection, line.index)) continue;
		for (const id of line.text.match(/Q-\d+/gu) ?? []) if (!referenced.has(id)) referenced.set(id, line.n);
	}
	for (const [id, n] of referenced) if (!questions.has(id)) error("Q-UNDEFINED", n, `正文引用了待确认清单里没有的 ${id}`);
	for (const [id, question] of questions) if (!referenced.has(id)) warn("Q-UNREFERENCED", question.n, `${id} 没有在正文任何位置被引用，确认它影响的位置已标注`);

	// A guess on a P0 requirement, or a criterion whose expected value is still open, cannot sit
	// behind a non-blocking question: dev would build on it.
	const nonBlocking = (id) => questions.has(id) && !questions.get(id).blocking;
	for (const guess of guesses) {
		if (guess.priority === "P0" && guess.qids.some(nonBlocking)) {
			error("GUESS-NOT-BLOCKING", guess.n, `${guess.what} 是 P0 且来源为 AI 推测，对应的待确认项必须标「阻塞开工：是」`);
		}
	}
	for (const [id, item] of criteria) {
		const open = (item.text.match(/Q-\d+/gu) ?? []).filter(nonBlocking);
		if (open.length && requirements.get(item.owner)?.priority === "P0") {
			error("AC-PENDING-NOT-BLOCKING", item.n, `${id} 的预期值还在等 ${open.join("、")}，它属于 P0 需求，该待确认项必须标「阻塞开工：是」`);
		}
	}

	const blockers = [...questions.values()].filter((question) => question.blocking).length;
	const claimed = doc.frontmatter.get("ready_for_dev");
	const openCount = Number(doc.frontmatter.get("open_questions"));
	if (doc.frontmatter.has("open_questions") && openCount !== questions.size) {
		error("FM-OPEN-MISMATCH", 1, `frontmatter open_questions=${doc.frontmatter.get("open_questions")}，待确认清单实际 ${questions.size} 项`);
	}
	if (claimed && !/^(?:true|false)$/u.test(claimed)) error("FM-READY", 1, "ready_for_dev 只能是 true 或 false");
	if (claimed === "true" && blockers > 0) error("READY-OVERSTATED", 1, `ready_for_dev=true，但有 ${blockers} 项待确认阻塞开工`);
	if (claimed === "false" && blockers === 0) warn("READY-UNDERSTATED", 1, "ready_for_dev=false，但没有阻塞开工的待确认项；确认是否还有别的阻塞原因并写进「已知问题」");

	if (claimed === "true" && review === "未评审") error("READY-UNREVIEWED", 1, "ready_for_dev=true，但 review 仍是「未评审」");
	const banner = doc.lines.find((line) => /^>\s.*可开工/u.test(line.text));
	if (!banner) error("BANNER-MISSING", 1, "标题下缺少写明「可开工：是 / 否」的状态行（对外正文没有 frontmatter，研发只看得到这一行）");
	else if (claimed && /可开工\**[:：]\s*是/u.test(banner.text) !== (claimed === "true")) {
		error("BANNER-MISMATCH", banner.n, "状态行里的「可开工」与 frontmatter 的 ready_for_dev 不一致");
	}
	const errors = findings.filter((f) => f.level === "error").length;
	if (claimed === "true" && errors > 0) error("READY-WITH-ERRORS", 1, `ready_for_dev=true，但存在 ${errors} 项校验错误`);
	findings.sort((a, b) => a.line - b.line);
	return {
		findings,
		summary: {
			tier: tier || null,
			requirements: requirements.size,
			criteria: criteria.size,
			openQuestions: questions.size,
			blockers,
			errors: findings.filter((f) => f.level === "error").length,
			warnings: findings.filter((f) => f.level === "warn").length,
			readyForDev: blockers === 0 && errors === 0,
		},
	};
}

// The external-submission body: what goes into a tracker issue. Local-only sections hold the
// evidence trail and stay in the file on disk.
export function exportPrd(text) {
	const doc = parsePrd(text);
	const kept = doc.lines.filter((line) => !doc.localOnly.has(line.index));
	const chapterMap = new Map();
	const sectionMap = new Map();
	let chapter = 0;
	let sub = 0;
	for (const line of kept) {
		if (!line.heading) continue;
		const { level, title } = line.heading;
		const top = level === 2 && title.match(/^(\d+)\.\s*(.*)$/u);
		const second = level === 3 && title.match(/^(\d+)\.(\d+)\s+(.*)$/u);
		if (top) {
			chapter += 1;
			sub = 0;
			chapterMap.set(top[1], String(chapter));
			line.text = `## ${chapter}. ${top[2]}`;
		} else if (second) {
			sub += 1;
			sectionMap.set(`${second[1]}.${second[2]}`, `${chapter}.${sub}`);
			line.text = `### ${chapter}.${sub} ${second[3]}`;
		}
	}
	const dangling = [];
	const body = kept.map((line) => {
		if (line.fenced || line.heading) return line.text;
		return line.text
			.replace(/第\s*(\d+)\s*章/gu, (match, old) => {
				if (!chapterMap.has(old)) dangling.push(`第 ${line.n} 行：${match}`);
				return chapterMap.has(old) ? `第 ${chapterMap.get(old)} 章` : match;
			})
			.replace(/(\d+)\.(\d+)\s*节/gu, (match, a, b) => {
				const next = sectionMap.get(`${a}.${b}`);
				if (!next) dangling.push(`第 ${line.n} 行：${match}`);
				return next ? `${next} 节` : match;
			});
	});
	return { body: `${body.join("\n").replace(/\n{3,}/gu, "\n\n").trim()}\n`, dangling };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const file = args.find((arg) => !arg.startsWith("--"));
	const unknown = args.filter((arg) => arg.startsWith("--") && !["--json", "--export"].includes(arg));
	if (!file || unknown.length) {
		console.error("usage: node prd-lint.mjs <prd.md> [--json | --export]");
		process.exit(2);
	}
	const text = readFileSync(file, "utf8");
	if (args.includes("--export")) {
		const { body, dangling } = exportPrd(text);
		process.stdout.write(body);
		const errors = lintPrd(text).summary.errors;
		if (errors) console.error(`注意：这份 PRD 还有 ${errors} 项校验错误，先修到 0 再对外提交`);
		for (const item of dangling) console.error(`交叉引用指向了被剔除或不存在的章节，需手工改写 —— ${item}`);
		process.exit(0);
	}
	const result = lintPrd(text);
	if (args.includes("--json")) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		for (const f of result.findings) console.log(`${f.level === "error" ? "ERROR" : "WARN "} ${f.code} 第 ${f.line} 行：${f.message}`);
		const s = result.summary;
		console.log(`\n${s.tier ?? "档位未知"}｜需求 ${s.requirements}｜验收标准 ${s.criteria}｜待确认 ${s.openQuestions}（阻塞 ${s.blockers}）｜错误 ${s.errors}｜警告 ${s.warnings}｜可开工：${s.readyForDev ? "是" : "否"}`);
	}
	process.exit(result.summary.errors ? 1 : 0);
}
