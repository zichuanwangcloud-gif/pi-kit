#!/usr/bin/env node
// Pins prd-lint's verdicts on a known-good PRD and a deliberately broken one, and checks the
// external-submission export. The broken fixture is the point: a checker that only ever says
// "clean" proves nothing.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportPrd, lintPrd } from "../../skills/generate-prd/scripts/prd-lint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const text = (name) => readFileSync(resolve(here, name), "utf8");
let failures = 0;
const expect = (condition, message) => {
	if (!condition) {
		failures += 1;
		console.error(`FAIL ${message}`);
	}
};

const goodText = text("good.md");
const good = lintPrd(goodText);
const goodErrors = good.findings.filter((f) => f.level === "error");
expect(goodErrors.length === 0, `good.md should have no errors, got: ${goodErrors.map((f) => `${f.code}@${f.line}`).join(", ")}`);
expect(good.summary.requirements === 2 && good.summary.criteria === 4, "good.md should parse 2 requirements and 4 criteria (one split across sub-bullets)");
expect(good.summary.openQuestions === 2 && good.summary.blockers === 1, "good.md should report 2 open questions, 1 blocking");
expect(good.summary.readyForDev === false, "a blocking open question must keep the PRD not ready for dev");

// Claiming readiness over a blocking question is the failure this skill exists to prevent.
const overstated = lintPrd(goodText.replace("ready_for_dev: false", "ready_for_dev: true"));
expect(overstated.findings.some((f) => f.code === "READY-OVERSTATED"), "flipping ready_for_dev to true must trigger READY-OVERSTATED");

// An invented number hidden behind a convention label still needs a tracked question once relabelled.
const mutate = (from, to) => {
	if (!goodText.includes(from)) throw new Error(`fixture drifted: good.md no longer contains ${from}`);
	return new Set(lintPrd(goodText.replace(from, to)).findings.filter((f) => f.level === "error").map((f) => f.code));
};
// Each of these is a way to make an invented PRD look finished. They must all stay closed.
const bypasses = [
	["a guess with no tracked question", "| AI 推测（Q-002） |\n\n### 2.3", "| AI 推测 |\n\n### 2.3", "GUESS-UNTRACKED"],
	["a guessed number written as a decision", "单次导出条数上限：待确认（Q-002）", "单次导出条数上限 100,000 条", "GUESS-AS-FACT"],
	["a P0 guess parked behind a non-blocking question", "需保持页面打开 | 是 |", "需保持页面打开 | 否 |", "GUESS-NOT-BLOCKING"],
	["an open expected value parked behind a non-blocking question", "需保持页面打开 | 是 |", "需保持页面打开 | 否 |", "AC-PENDING-NOT-BLOCKING"],
	["a confirmation nobody can read", "用户确认（C-2）", "用户确认", "CONFIRM-UNTRACED"],
	["a confirmation pointing at a record that does not exist", "用户确认（C-2）", "用户确认（C-8）", "CONFIRM-UNDEFINED"],
	["open questions hidden from the exported body", "### 9.1 待确认清单\n", "### 9.1 待确认清单\n<!-- local-only -->\n", "LOCAL-ONLY-MISUSE"],
	["a large feature declared lite to skip review", "| R-002 | 导出完成通知 | P0 |", "| R-003 | 甲 | P1 | 作为财务 | 原话 |\n| R-004 | 乙 | P1 | 作为财务 | 原话 |\n| R-002 | 导出完成通知 | P0 |", null],
	["an invented deadline", "| 客户财务 | 2026-01-12 |", "| 客户财务 | 有空的时候 |", "Q-DUE"],
	["a non-functional number with no source", "（来源：用户确认，C-3）", "", "NFR-NO-SOURCE"],
	["the banner claiming readiness the frontmatter denies", "**可开工**：否（1 项阻塞，见「待确认清单」）", "**可开工**：是", "BANNER-MISMATCH"],
	["a review state that was never reached", 'review: "独立评审通过"', 'review: "看过了"', "FM-REVIEW"],
	["an interface change with no wireframe chapter", "## 4. 页面 UI/UX 设计", "## 4. 其他", "UI-CHAPTER-MISSING"],
	["a skipped sub-section number", "### 2.3 验收标准", "### 2.9 验收标准", "NUMBERING"],
	["an unfilled template slot", "| F-002 | 1. 用无订单的账号登录", "| F-002 | ... 1. 用无订单的账号登录", "PLACEHOLDER"],
];
for (const [what, from, to, code] of bypasses) {
	if (code) expect(mutate(from, to).has(code), `${what} must trigger ${code}`);
}
const liteText = goodText.replace('tier: "完整档"', 'tier: "简化档"').replace("| R-002 | 导出完成通知 | P0 |", "| R-003 | 甲 | P1 | 作为财务 | 原话 |\n| R-004 | 乙 | P1 | 作为财务 | 原话 |\n| R-002 | 导出完成通知 | P0 |");
expect(lintPrd(liteText).findings.some((f) => f.code === "TIER-TOO-BIG"), "a four-requirement PRD declared 简化档 must trigger TIER-TOO-BIG");

// Ordinary business wording must not be mistaken for banned wording: forcing an author to
// rewrite a real term to pass the check would break the terminology rule.
const benign = [
	"- 等待定时任务执行完毕后生成文件",
	"- 订单符合理赔条件时显示入口",
	"- 该分支大概率不会出现在本页",
	"- 状态为「待确认」的订单不参与导出",
	"- 状态取值 {待支付, 已支付}",
	"- 对外契约为 `GET /v1/orders/export`",
];
const benignCodes = mutate("- 涉及模块：订单管理", `- 涉及模块：订单管理\n${benign.join("\n")}`);
expect(benignCodes.size === 0, `ordinary business wording must not be flagged, got ${[...benignCodes].join(", ")}`);
// A feature whose name contains a section keyword must not be parsed as that section.
expect(mutate("# 订单全量导出 - 产品需求文档", "# 验收标准模板管理 - 产品需求文档").size === 0, "a title containing 验收标准 must not be parsed as the criteria section");
// The frontmatter block in the template carries trailing comments; copying it must not fail.
expect(mutate('tier: "完整档"', 'tier: "完整档"            # 完整档 | 简化档').size === 0, "trailing frontmatter comments must be ignored");

const bad = lintPrd(text("bad.md"));
const badCodes = new Set(bad.findings.map((f) => f.code));
for (const code of [
	"FM-FIELD",
	"FM-REVIEW",
	"LOCAL-ONLY-MISUSE",
	"CONFIRM-UNTRACED",
	"CONFIRM-UNDEFINED",
	"GUESS-AS-FACT",
	"NFR-NO-SOURCE",
	"Q-DUE",
	"BANNER-MISSING",
	"NUMBERING",
	"CHAPTER-MISSING",
	"SECTION-MISSING",
	"TEMPLATE-NOTE",
	"FUZZY",
	"PLACEHOLDER",
	"UNDECIDED",
	"PENDING-UNTRACKED",
	"CODE-LEVEL",
	"PRIORITY",
	"SOURCE-MISSING",
	"GUESS-UNTRACKED",
	"AC-FORM",
	"AC-NO-ID",
	"AC-ORPHAN",
	"REQ-NO-AC",
	"AC-COUNT",
	"WALK-DANGLING",
	"AC-NOT-WALKED",
	"EMPTY-CELL",
	"SCOPE-EMPTY",
	"WIREFRAME-MISSING",
	"Q-NO-OWNER",
	"Q-UNDEFINED",
	"FM-OPEN-MISMATCH",
	"READY-OVERSTATED",
	"READY-WITH-ERRORS",
]) {
	expect(badCodes.has(code), `bad.md should trigger ${code}`);
}
// Quoted original wording is evidence, not the author's prose: it must not be flagged.
expect(!bad.findings.some((f) => f.code === "FUZZY" && f.line === 20), "the quoted original request must not be flagged as fuzzy wording");

const exported = exportPrd(goodText);
expect(!exported.body.includes("local-only") && !exported.body.includes("事实核实台账"), "export must drop local-only sections");
expect(!exported.body.startsWith("---"), "export must drop the frontmatter");
expect(exported.body.includes("待确认清单") && exported.body.includes("AC-003"), "export must keep requirements, criteria and open questions");
const exportedChapters = [...exported.body.matchAll(/^## (\d+)\./gmu)].map((m) => Number(m[1]));
expect(exportedChapters.every((n, i) => n === i + 1), `exported chapters must be consecutive, got ${exportedChapters.join(",")}`);
expect(exported.body.includes("### 1.5 术语对照表") && !exported.body.includes("### 1.6") && !exported.body.includes("访谈与确认记录"), "export must renumber sub-sections after a removed one");

if (failures) {
	console.error(`prd-lint self-check FAILED (${failures})`);
	process.exit(1);
}
console.log(`prd-lint self-check OK (good: 0 errors; broken: ${bad.summary.errors} errors across ${badCodes.size} codes)`);
