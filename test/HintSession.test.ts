import assert from "node:assert/strict";
import test from "node:test";
import { hintEntryText, latestOpenHint, nextHintStage, parseHintProgress, type HintStage } from "../src/shared/hintSession";
import { parseWebviewMessage } from "../src/shared/messages";
import { guidanceResponseValidationOptions, validateGuidanceResponse } from "../src/services/GuidanceResponsePolicy";
import { buildGuidancePrompt, buildGuidancePromptMessages } from "../src/services/PromptBuilder";
import type { ConversationEntry, GuidanceContext } from "../src/shared/types";

const context: GuidanceContext = { activeFilePath: "a.ts", activeFileExcerpt: "const x = 1;", referencedFiles: [],
  diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
const prompt = (stage: HintStage, extra: Partial<Parameters<typeof buildGuidancePrompt>[0]> = {}) =>
  buildGuidancePrompt({ kind: "manual", slashCommand: "hint", context, hint: { stage }, ...extra });
const entry = (id: string, value: Partial<ConversationEntry>): ConversationEntry =>
  ({ id, role: "assistant", text: "", createdAt: "", kind: "manual", ...value });

test("段階ごとに、その段階の指示だけを送る", () => {
  for (const stage of [1, 2, 3] as const) {
    const text = prompt(stage);
    for (const other of [1, 2, 3] as const) assert.equal(text.includes(`Stage ${other} (`), other === stage, `${stage}/${other}`);
  }
  assert.match(prompt(1), /Do not output any fenced code block/);
  assert.match(prompt(3), /different subject/);
});

test("推論強度を高にしても、明かす範囲を広げる指示にしない", () => {
  assert.doesNotMatch(prompt(1, { assistanceDepth: "high" }), /- High mode:/);
});

test("予想と段階は質問の側に入れ、質問がなくても送る", () => {
  const { userPrompt } = buildGuidancePromptMessages({ kind: "manual", slashCommand: "hint", context, hint: { stage: 1, prediction: "x が空なのでは" } });
  assert.match(userPrompt, /## User's question\nUser's own prediction[^\n]*\nx が空なのでは/);
  assert.match(prompt(2, { userPrompt: "なぜ？" }), /## User's question\nなぜ？\n\n前のヒントを読んだうえで、段階2を求めている。/);
  assert.match(prompt(1), /## User's question\n段階1だけを答える。/);
});

test("段階1・2はコードブロックを通さず、段階3は1つまで。コードを頼まれていても変えない", () => {
  const fence = "```ts\nconst y = 2;\n```";
  const check = (stage: HintStage, text: string) => validateGuidanceResponse("hint", JSON.stringify({ kind: "advice", text }),
    guidanceResponseValidationOptions({ kind: "manual", slashCommand: "hint", userPrompt: "修正後のコードを書いてください", context, hint: { stage } })).ok;
  assert.deepEqual([1, 2, 3].map(stage => check(stage as HintStage, `説明\n${fence}`)), [false, false, true]);
  assert.equal(check(3, `${fence}\n${fence}`), false);
  assert.equal(check(1, "`user` には何が入っていますか？"), true);
});

test("続きを選べるのは、会話の最後のヒントが解けていないときだけ", () => {
  const first = entry("1", { hint: { sessionId: "s", stage: 1 } });
  const asked = entry("2", { role: "user", hint: { sessionId: "s", stage: 2 } });
  assert.equal(latestOpenHint([first, asked, entry("3", {})])?.id, "1", "続きの生成に失敗しても、前の段階から選べる");
  assert.equal(latestOpenHint([first, entry("4", { hint: { sessionId: "s", stage: 2, solved: true } })]), undefined);
  assert.deepEqual([1, 2, 3].map(stage => nextHintStage(stage as HintStage)), [2, 3, undefined]);
});

test("会話に表示する発言には、質問と予想を残す", () => {
  assert.equal(hintEntryText({ sessionId: "s", stage: 1 }), "ヒントをください");
  assert.equal(hintEntryText({ sessionId: "s", stage: 1, question: "なぜ？", prediction: "空" }), "なぜ？\n\n予想: 空");
  assert.equal(hintEntryText({ sessionId: "s", stage: 2, question: "なぜ？", prediction: "空" }), "もう少しヒントをください");
});

test("壊れた保存データは、ヒントとして扱わない", () => {
  for (const value of [undefined, null, "x", {}, { sessionId: "s", stage: 4 }, { sessionId: "", stage: 1 }]) assert.equal(parseHintProgress(value), undefined);
  assert.deepEqual(parseHintProgress({ sessionId: "s", stage: 2, question: "q", solved: true, extra: 1 }), { sessionId: "s", stage: 2, question: "q", solved: true });
});

test("画面からのメッセージを検証する", () => {
  assert.ok(parseWebviewMessage({ type: "startHint", id: "h" }));
  assert.ok(parseWebviewMessage({ type: "startHint", id: "h", prediction: "予想" }));
  assert.equal(parseWebviewMessage({ type: "startHint", id: "h", prediction: "あ".repeat(1001) }), undefined);
  for (const type of ["cancelHint", "continueHint", "solveHint"]) {
    assert.ok(parseWebviewMessage({ type, id: "h" }));
    assert.equal(parseWebviewMessage({ type, id: "" }), undefined);
  }
});
