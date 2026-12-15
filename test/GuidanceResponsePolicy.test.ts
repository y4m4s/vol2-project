import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGuidanceFormatRepairPrompt,
  diagnoseGuidanceEnvelope,
  guidanceResponseValidationOptions,
  isExplicitComparison,
  userExplicitlyRequestedImplementationCode,
  validateGuidanceResponse
} from "../src/services/GuidanceResponsePolicy";

const repeatedAnswer = '「■」を5つ並べて表示させるためには、print("■" * 5)のように文字列を繰り返し表示する必要があります。';
const automaticInput = {
  kind: "always" as const,
  context: { activeFileExcerpt: 'print("■" * 5)', additionalContext: "■を横に5つ表示", referencedFiles: [],
    diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] }
};

test("縦並びへの改行の助言を既存コードの再提案として抑制しない", () => {
  const text = "print関数は末尾に改行を出力するため、横一列にするには改行の扱いに着目してください。";
  const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text }),
    guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context,
      activeFileExcerpt: Array(5).fill('print("■")').join('\n') } }));
  assert.ok(result.ok && result.outcome === "advice");
});

test("再報告の既存コード再提案をモデルの生成に依存せず表示前に抑制する", () => {
  for (const code of ['print("■" * 5)', "print( '■' * 5 )"]) {
    for (const text of [repeatedAnswer, repeatedAnswer.replace("*", "\\*")]) {
      const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text }),
        guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context, activeFileExcerpt: code } }));
      assert.deepEqual(result, { ok: true, outcome: "no_advice", text: "", focus: "none", normalized: false,
        suppressionReason: "existingCodeProposal" });
    }
  }
});

test("現在のコードと違う提案・コメント・文字列中の例・関数定義を既存の呼び出しと誤認しない", () => {
  for (const code of ['print("■")', 'print("■" * 4)', '# print("■" * 5)',
    '// print("■" * 5)', '/* print("■" * 5) */', `example = 'print("■" * 5)'`,
    'print("■ " * 5)']) {
    const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text: repeatedAnswer }),
      guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context, activeFileExcerpt: code } }));
    assert.ok(result.ok && result.outcome === "advice", code);
  }
  const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text: "render()のように呼び出してください。" }),
    guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context, activeFileExcerpt: "def render():\n    pass" } }));
  assert.ok(result.ok && result.outcome === "advice");
  const literalMarker = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text: 'print("")のように表示してください。' }),
    guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context, activeFileExcerpt: 'print("<<<NAVICOM_CURSOR>>>")' } }));
  assert.ok(literalMarker.ok && literalMarker.outcome === "advice");
});

test("手動・解説・レビュー・明示的コード依頼と別の処理を含む提案は抑制しない", () => {
  for (const focus of ["explain", "review"] as const) {
    const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus, text: repeatedAnswer }), guidanceResponseValidationOptions(automaticInput));
    assert.ok(result.ok && result.outcome === "advice");
  }
  for (const extra of [{ kind: "manual" as const }, { userPrompt: "コードを書いてください" },
    { context: { ...automaticInput.context, additionalContext: undefined } }]) {
    const options = guidanceResponseValidationOptions({ ...automaticInput, ...extra });
    const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", text: repeatedAnswer,
      ...(options.kind === "always" ? { focus: "continue" } : {}) }), options);
    assert.ok(result.ok && result.outcome === "advice");
  }
  for (const text of [repeatedAnswer + "ただしエラーの場合は入力を確認します。",
    'print("■" * 5)のように表示し、save()を実行してください。', 'print("■" * 5)ではなく別の出力を考えましょう。',
    'print("■" * 5)を実行して結果を記録してください。']) {
    const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text }), guidanceResponseValidationOptions(automaticInput));
    assert.ok(result.ok && result.outcome === "advice");
  }
});

test("過去の編集だけにあるコードは抑制根拠にせず、現在のカーソル周辺は根拠にする", () => {
  const current = { ...automaticInput, context: { ...automaticInput.context, activeFileExcerpt: 'print("■")',
    recentEditsSummary: ['変更前 print("■" * 5)'] } };
  const raw = JSON.stringify({ kind: "advice", focus: "continue", text: repeatedAnswer });
  const first = validateGuidanceResponse(undefined, raw, guidanceResponseValidationOptions(current));
  assert.ok(first.ok && first.outcome === "advice");
  const second = validateGuidanceResponse(undefined, raw, guidanceResponseValidationOptions({ ...current,
    automaticObservation: { triggerReasons: ["text_edit"], idleDurationMs: 10000, selectionPresent: true,
      cursorExcerpt: 'print("■" * 5<<<NAVICOM_CURSOR>>>)' } }));
  assert.ok(second.ok && second.outcome === "no_advice");
});

test("同じ呼び出しをもう一度行う必要がある助言は既存コードというだけで抑制しない", () => {
  for (const text of ['print("Hi")のように出力する行をもう一度書いてみてください。',
    'print("Hi")を追加してください。', 'print("Hi")のように2回表示してみてください。']) {
    const result = validateGuidanceResponse(undefined, JSON.stringify({ kind: "advice", focus: "continue", text }),
      guidanceResponseValidationOptions({ ...automaticInput, context: { ...automaticInput.context,
        activeFileExcerpt: 'print("Hi")', additionalContext: "Hiを2回表示する" } }));
    assert.ok(result.ok && result.outcome === "advice");
  }
});

function advice(text: string): string {
  return JSON.stringify({ kind: "advice", text });
}

test("/flowの有効なMermaidブロックを受け入れる", () => {
  const text = "要点です。\n\n```mermaid\nflowchart TD\n  A[\"入力\"] --> B[\"出力\"]\n```";
  assert.deepEqual(validateGuidanceResponse("flow", advice(text)), {
    ok: true, outcome: "advice", text, normalized: false
  });
});

test("コード未依頼でも/flowのMermaidだけは許可する", () => {
  const text = "要点です。\n\n```mermaid\nflowchart TD\n  A[\"入力\"] --> B[\"出力\"]\n```";
  assert.equal(validateGuidanceResponse("flow", advice(text), {
    kind: "manual",
    allowImplementationCode: false
  }).ok, true);
});

test("フェンスなしのflowchartだけなら安全にMermaidブロックへ補正する", () => {
  const text = "入力から出力へ流れます。\n\nflowchart TD\n  A[\"入力\"] --> B[\"出力\"]";
  assert.deepEqual(validateGuidanceResponse("flow", advice(text)), {
    ok: true,
    outcome: "advice",
    text: "入力から出力へ流れます。\n\n```mermaid\nflowchart TD\n  A[\"入力\"] --> B[\"出力\"]\n```",
    normalized: true
  });
});

test("Mermaid欠落・未閉鎖・複数ブロックを拒否する", () => {
  assert.deepEqual(validateGuidanceResponse("flow", advice("説明だけです")), {
    ok: false,
    reason: "missingMermaidBlock"
  });
  assert.deepEqual(validateGuidanceResponse("flow", advice("```mermaid\nflowchart TD\nA --> B")), {
    ok: false,
    reason: "unclosedMermaidBlock"
  });
  const twice = "```mermaid\nflowchart TD\nA --> B\n```\n```mermaid\nflowchart TD\nC --> D\n```";
  assert.deepEqual(validateGuidanceResponse("flow", advice(twice)), {
    ok: false,
    reason: "multipleMermaidBlocks"
  });
});

test("/flowでは別種の図と空のflowchartを拒否する", () => {
  assert.deepEqual(validateGuidanceResponse("flow", advice("```mermaid\nsequenceDiagram\nA->>B: test\n```")), {
    ok: false,
    reason: "wrongDiagramType"
  });
  assert.deepEqual(validateGuidanceResponse("flow", advice("```mermaid\nflowchart TD\n```")), {
    ok: false,
    reason: "emptyDiagram"
  });
});

test("/flow以外でもJSON契約を検証する", () => {
  assert.deepEqual(validateGuidanceResponse("hint", advice("説明だけです")), {
    ok: true,
    outcome: "advice",
    text: "説明だけです",
    normalized: false
  });
});

test("修正再生成プロンプトは元の文脈と完全なflowchart契約を保持する", () => {
  const prompt = buildGuidanceFormatRepairPrompt("original", "missingMermaidBlock");
  assert.match(prompt, /^original/);
  assert.match(prompt, /exactly one closed ```mermaid block/);
  assert.match(prompt, /flowchart TD/);
  assert.match(prompt, /missingMermaidBlock/);
});

test("常時モードのno_adviceを正常結果として扱い、手動では拒否する", () => {
  const response = JSON.stringify({ kind: "no_advice", focus: "none" });
  assert.deepEqual(validateGuidanceResponse(undefined, response, { kind: "always" }), {
    ok: true,
    outcome: "no_advice",
    focus: "none",
    text: "",
    normalized: false
  });
  assert.deepEqual(validateGuidanceResponse(undefined, response, { kind: "manual" }), {
    ok: false,
    reason: "invalidEnvelope"
  });
});

test("自動focusを厳密に検証し、手動への混入と不正な組み合わせを拒否する", () => {
  for (const focus of ["continue", "review", "explain", "overview"]) {
    const json = JSON.stringify({ kind: "advice", focus, text: "確認の観点です。" });
    const result = validateGuidanceResponse(undefined, json, { kind: "always" });
    assert.ok(result.ok);
    assert.equal(result.focus, focus);
    assert.equal(validateGuidanceResponse(undefined, json, { kind: "manual" }).ok, false);
  }
  for (const value of [
    { kind: "advice", text: "missing focus" },
    { kind: "advice", focus: "none", text: "bad" },
    { kind: "advice", focus: "unknown", text: "bad" },
    { kind: "advice", focus: "constructor", text: "bad" },
    { kind: "advice", focus: "continue", text: "" },
    { kind: "advice", focus: "continue", text: "text", extra: true },
    { kind: "no_advice", focus: "review" },
    { kind: "no_advice", focus: "none", text: "" }
  ]) assert.equal(validateGuidanceResponse(undefined, JSON.stringify(value), { kind: "always" }).ok, false);
  const repair = buildGuidanceFormatRepairPrompt("original", "invalidEnvelope", "always");
  assert.match(repair, /"focus":"none"/);
  assert.match(repair, /continue\|review\|explain\|overview/);
});

test("JSON外のテキストと未依頼の実装コードを拒否する", () => {
  assert.deepEqual(validateGuidanceResponse(undefined, "説明だけです"), {
    ok: false,
    reason: "invalidEnvelope"
  });
  assert.deepEqual(validateGuidanceResponse(undefined, advice("```ts\nconst x = 1;\n```"), {
    allowImplementationCode: false
  }), {
    ok: false,
    reason: "implementationCodeNotRequested"
  });
  assert.deepEqual(validateGuidanceResponse(undefined, advice("~~~ts\nconst x = 1;\n~~~"), {
    allowImplementationCode: false
  }), {
    ok: false,
    reason: "implementationCodeNotRequested"
  });
});

test("手動相談は短いコード例を許可し、自動助言は同じ例を拒否する", () => {
  const shortExample = advice("次の例です。\n\n```ruby\nmessage = \"こんにちは\"\nputs message\n```");
  for (const kind of ["manual", "context"] as const) {
    const result = validateGuidanceResponse(undefined, shortExample, { kind, allowImplementationCode: false });
    assert.ok(result.ok && result.outcome === "advice");
  }
  assert.deepEqual(validateGuidanceResponse(undefined, JSON.stringify({
    kind: "advice", focus: "continue", text: "```ruby\nputs 'hello'\n```"
  }), { kind: "always", allowImplementationCode: false }), {
    ok: false,
    reason: "implementationCodeNotRequested"
  });
  assert.deepEqual(validateGuidanceResponse("hint", shortExample, {
    kind: "manual", allowImplementationCode: false
  }), {
    ok: false,
    reason: "implementationCodeNotRequested"
  });
});

test("暗黙許可の手動コード例は1ブロック・20行・1000文字以内に制限する", () => {
  const validate = (text: string) => validateGuidanceResponse(undefined, advice(text), {
    kind: "manual", allowImplementationCode: false
  });
  const twentyLines = Array.from({ length: 20 }, (_, index) => `puts ${index}`).join("\n");
  assert.equal(validate(`\`\`\`ruby\n${twentyLines}\n\`\`\``).ok, true);
  for (const text of [
    `\`\`\`ruby\n${twentyLines}\nputs 20\n\`\`\``,
    `\`\`\`text\n${"x".repeat(1001)}\n\`\`\``,
    "```ruby\nputs 1\n```\n```ruby\nputs 2\n```",
    "```ruby\nputs 1",
    "~~~ruby\nputs 1\n~~~"
  ]) assert.deepEqual(validate(text), { ok: false, reason: "implementationCodeNotRequested" });
});

test("形式診断は本文を保持せずJSON契約の崩れ方を分類する", () => {
  const plain = diagnoseGuidanceEnvelope("秘密の通常文", false);
  assert.deepEqual(plain, {
    responseChars: 6,
    trimmedChars: 6,
    envelopeIssue: "invalidJson",
    markdownFence: false
  });
  const surrounded = diagnoseGuidanceEnvelope('prefix {"kind":"advice","text":"秘密"} suffix', false);
  assert.equal(surrounded.envelopeIssue, "surroundingText");
  const extra = diagnoseGuidanceEnvelope(JSON.stringify({ kind: "advice", text: "秘密", extra: true }), false);
  assert.equal(extra.envelopeIssue, "unexpectedKeys");
  assert.equal(extra.actualKeyCount, 3);
  assert.equal(extra.missingKeyCount, 0);
  assert.equal(extra.unexpectedKeyCount, 1);
  assert.doesNotMatch(JSON.stringify([plain, surrounded, extra]), /秘密|prefix|suffix/);
});

test("Mermaidは/flowだけで許可し、未閉鎖フェンスは拒否する", () => {
  const mermaid = "```mermaid\nflowchart TD\nA --> B\n```";
  assert.deepEqual(validateGuidanceResponse("hint", advice(mermaid), {
    allowImplementationCode: false
  }), {
    ok: false,
    reason: "implementationCodeNotRequested"
  });
  assert.deepEqual(validateGuidanceResponse("flow", advice("```mermaid\nflowchart TD\nA --> B"), {
    allowImplementationCode: false
  }), {
    ok: false,
    reason: "unclosedMermaidBlock"
  });
});

test("コードへの言及だけでは実装コード出力を許可しない", () => {
  assert.equal(userExplicitlyRequestedImplementationCode("このコードの問題点を教えて"), false);
  assert.equal(userExplicitlyRequestedImplementationCode("コードを修正して書いてください"), true);
  assert.equal(userExplicitlyRequestedImplementationCode("Please provide a code example"), true);
  assert.equal(userExplicitlyRequestedImplementationCode("Explain what this code does"), false);
});

test("コードの出力を頼んだ質問だけを実装コードの依頼とみなす", () => {
  for (const prompt of [
    "コードを書いて",
    "コードを書いてください",
    "コード書いてよ",
    "解答コードを提示",
    "コードの提示をお願いします",
    "コードを書いて頂けると助かります",
    "コードを見せてください",
    "コードを見せて",
    "実装コードを出力してください",
    "実装例を示してください",
    "サンプルコードをください",
    "コード例をください",
    "コードください",
    "コードを教えて",
    "修正後のコードを教えてください",
    "コードを修正して書いてください",
    "修正したコードを提示してほしい",
    "実装してください",
    "実装をお願いします",
    "コードにしてください",
    "このコードを修正したコードを見せて",
    "答えのコードを見せてもらえますか？",
    "コードを全部書いて。",
    "コードで示してください",
    "コードを生成してくれますか",
    "スニペットをお願いします",
    "完成コードを書いてほしいです",
    "TypeScriptのコードで書いて",
    "コードを書いてもらえないでしょうか",
    "実装コードを書いてくれる？",
    "コードも書いてくれない？",
    "具体的なコードを書いてみせて",
    "コードを書いて説明してください",
    "コードを例示してください",
    "コードを書いてほしいんだけど",
    "コードを見せてもらっていいですか",
    "コードを書いてみてください",
    "コードを作って！",
    "コードお願いします",
    "コードの例を見せて",
    "コード全体を見せて",
    "コードを実装してください",
    "関数を実装して",
    "この関数を実装してほしい",
    "修正コードを出して",
    "実装方法のコードを書いて",
    "Please provide a code example",
    "Write the code",
    "Can you write the code for me?",
    "Show me the code",
    "code example please",
    "give me the full implementation",
    "I want the code",
    "Please show me working code for this",
    "generate code",
    "Please write the full code without recursion.",
    "Please write the code instead of pseudocode.",
    "Please write the code, but do not use a library.",
    "I don't understand Python, please write the code",
    "I don't think hints are enough, please write the code",
    "I don't see the problem, please show me the code",
    "Please write Python code without legacy code",
    "Please write TypeScript code instead of Python code",
    "Please write Go code, not Rust code",
    "Please write TypeScript code rather than JavaScript code",
    "Please write code that sorts this list"
  ]) assert.equal(userExplicitlyRequestedImplementationCode(prompt), true, prompt);
});

test("コードについての質問・報告・拒否では実装コードを許可しない", () => {
  for (const prompt of [
    "このコードの意味を教えてください",
    "このコードの出力は？",
    "コードを書いてよいか迷っています",
    "このコードのどこが悪いか教えてください",
    "コードを書いた意図を整理したい",
    "このコードを作成した人の考えは？",
    "エラーの原因を示してこのコードを読むヒントをください",
    "コードは見せないで、ヒントだけください",
    "コードを書かずに考え方だけ教えて",
    "ヒントをください",
    "コードを書かないでください",
    "Why does this code not work? please explain",
    "このコードをレビューしてください",
    "コードレビューをください",
    "答えのコードは出さないでください",
    "答えを全部教えて",
    "エラーコードを教えて",
    "終了コードを教えてください",
    "ステータスコードを教えて",
    "レコードを作成して",
    "コードを書いていますが、うまくいきません",
    "コードを書いてみましたが動きません、教えてください",
    "コードを書いてもいいですか",
    "このコードを教えて",
    "このコードの問題点を教えて",
    "Explain what this code does",
    "このコードを読んで要点を示してください",
    "コードを実装してみたけど、ヒントをください",
    "実装してみたのですが動きません",
    "実装していますがヒントをください",
    "実装して動かしたらエラーになりました。教えてください",
    "コードを書いてから、レビューをお願いしたい",
    "コードを見せてもらう必要はありません",
    "コードを書いてほしくない",
    "コードを書いてほしいわけではありません",
    "コードを書いてください、とは言っていません",
    "コードを見せてくれなくていいです",
    "コードを書いて、動かしたらエラーが出ました。",
    "コードを書いて、エラーが出たので原因を教えてください",
    "コードを書いてくださいではなくヒントがほしい",
    "Don't write the code",
    "Do not show me code, just give hints",
    "Can you show me what this code does?",
    "Please explain this code",
    "show me how this code works",
    "I want code to run faster",
    "without code please",
    "without any sample code please",
    "Instead of code please give me hints",
    "I do not want you to write code",
    "I don't need code",
    "No Python code please",
    "I don't want full working code",
    "I don't want to see the code please",
    "I don't think I need code",
    "Help me, but don't just hand me the code and write code",
    "Without any C++ code please",
    "No C# code please",
    "No SQL code please",
    "What does the code do",
    "No code please",
    "Please give me a hint about this code",
    "Please give feedback on my code",
    "Show me the bug in this code",
    "Please give me a code review",
    "Can you write a summary of the code?",
    "provide hints, not code",
    "Please never write code",
    "文字コードにして",
    "コードを図示してください",
    "コードを指示してください",
    "コードの書き方のヒントを示してください",
    "コードの誤りを示してください",
    "コードは出力しないで考え方を教えてください",
    "このコードを実行して結果を教えて",
    "コードがほしいのではありません",
    "コード不要です。考え方をお願い",
    "コードよりヒントがほしい",
    "このコードで実装してもいい？",
    "なぜこのように実装しているのか教えて",
    "実装しているコードの意図を教えて",
    "コードを読みやすくするヒントをください",
    "コードなしで教えてください",
    "コードを見てください",
    "コードを書いてくれなくていいので、ヒントをください",
    "このコードを貼ってあるのでヒントをください",
    "このコードを貼って、ヒントをください"
  ]) assert.equal(userExplicitlyRequestedImplementationCode(prompt), false, prompt);
});

test("コードについての質問への長いコードは検査で止める", () => {
  const context = { referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
  const long = advice("答えです。\n```ts\n" + Array(300).fill("line").join("\n") + "\n" + "```");
  const validate = (userPrompt: string) => validateGuidanceResponse(undefined, long,
    guidanceResponseValidationOptions({ kind: "manual", userPrompt, context }));
  for (const prompt of ["このコードのどこが悪いか教えてください", "コードを書かずに考え方だけ教えて"]) {
    assert.deepEqual(validate(prompt), { ok: false, reason: "implementationCodeNotRequested" }, prompt);
  }
  assert.equal(validate("修正後のコードを見せてください").ok, true);
  assert.equal(validate("Please write the full code without recursion.").ok, true);
});

test("明示的な比較では、2つの言語の短いコード例を許可する", () => {
  const context = { referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
  type Source = "question" | "command" | "auto" | "chip" | "inline";
  const block = (code: string) => "```" + "php\n" + code + "\n" + "```" + "\n";
  const validate = (text: string, slashCommand: "compare" | "hint" | undefined, source: Source | undefined,
    kind: "manual" | "context" | "always" = "manual") =>
    validateGuidanceResponse(slashCommand,
      kind === "always" ? JSON.stringify({ kind: "advice", focus: "continue", text }) : advice(text),
      guidanceResponseValidationOptions({
        kind, context, userPrompt: "PHPと比べてこの関数を説明して", slashCommand,
        ...(source ? { learnerBackground: { targetLanguageLabel: "TypeScript", compareLanguageId: "php", compareLanguageLabel: "PHP", source } } : {})
      })).ok;
  const two = "対応する書き方です。\n" + block("$n = 1;") + block("$m = 2;");
  for (const source of ["command", "auto"] as const) {
    for (const kind of ["manual", "context"] as const) assert.equal(validate(two, "compare", source, kind), true);
  }
  for (const source of ["question", "chip"] as const) assert.equal(validate(two, undefined, source), true);
  // 比較を求めていない相談・自動助言・他のコマンドの上限は変えない。
  assert.equal(validate(two, undefined, undefined), false);
  assert.equal(validate(two, undefined, "inline"), false);
  assert.equal(validate(two, "hint", undefined), false);
  assert.equal(validate(two, undefined, "inline", "always"), false);
  // 比較でも、3つ目のブロックと長いコードは許可しない。
  assert.equal(validate(two + block("$x = 3;"), "compare", "command"), false);
  assert.equal(validate(block(Array(21).fill("$x;").join("\n")), "compare", "command"), false);
  assert.equal(validate(block("x".repeat(1001)), "compare", "command"), false);
  assert.equal(isExplicitComparison({ kind: "always", slashCommand: "compare" }), false);
});
