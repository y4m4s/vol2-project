import type { HintStage } from "./hintSession";
import type { AssistanceDepth, ContextCategoryKey, SlashCommandScope } from "./types";

/**
 * スラッシュコマンド（擬似スキル）のレジストリ。
 *
 * ① データ定義化:
 *   各スキルを「データ」として 1 箇所に集約する。コマンドを追加するときは、この
 *   SKILLS に 1 エントリ足すだけでよい。型（SlashCommand）・入力検証・UI サジェスト・
 *   LLM への指示・深さの扱いがすべてここから導出される。
 *
 * ② プログレッシブ・ディスクロージャー:
 *   - 軽量メタデータ（description / suggestions の title・description）は、一覧表示・
 *     サジェスト・将来の自動ルーティング用に常時参照できる。
 *   - 重い指示本体（buildInstruction / depthRule）は、そのスキルが実際に選択された
 *     ときだけプロンプトへ注入される（AdviceService.buildPrompt を参照）。
 */

// UI サジェストパネルに表示する 1 項目。1 スキルが複数のバリアントを持てる（例: /next と /next deep）。
export interface SkillSuggestion {
  commandText: string; // 例 "/next deep"
  title: string;
  description: string;
  icon: string;
}

export interface SkillDefinition {
  // ルーティング・一覧用の短い説明（②の軽量メタデータ）。
  description: string;
  // /next deep のようにスコープ引数（deep/wide/full）を受け付けるか。
  supportsScope?: boolean;
  // /next のようにプロジェクト全体の文脈収集パスを使うか。
  usesProjectScope?: boolean;
  // /flow のように深さ設定を無視して固定するか。
  forceDepth?: AssistanceDepth;
  // ①: このスキルで送る文脈カテゴリの許可リスト。省略時は制限なし（従来どおり全カテゴリ）。
  // additionalContext（ユーザー入力）は許可リストに関わらず常に送る。
  contextPreset?: ContextCategoryKey[];
  // UI サジェスト候補（1 個以上）。
  suggestions: SkillSuggestion[];
  // 会話履歴に表示するユーザー発言テキスト。
  userEntryText: (scope?: SlashCommandScope) => string;
  // 深さルールの上書き（AdviceService.getDepthRule 相当）。省略時は標準の low/high ルールを使う。
  depthRule?: (depth: AssistanceDepth) => string;
  // ②: 選択時のみプロンプトへ注入される指示本体。hintStage は /hint だけが使う。
  buildInstruction: (depth: AssistanceDepth, scope?: SlashCommandScope, hintStage?: HintStage) => string;
}

// /hint の段階ごとに、明かしてよい範囲を決める（docs/23-staged-hints.md）。
const HINT_STAGE_INSTRUCTIONS: Record<HintStage, string[]> = {
  1: [
    // 段階1（見る場所）: 現在のコードの具体的な場所を1〜2か所と、読むか動かせば答えられる問いを1つだけ出してください。
    "Stage 1 (where to look): name one or two concrete locations in the current code and ask exactly one question that the user can answer by reading or running the code.",
    // 原因・仕組み・直し方・足りないものの名前は述べず、問いの中にも答えを入れないでください。
    "Do not name the cause, the mechanism, the fix, or what is missing, and do not embed the answer in the question.",
    // 問いは、その場所の値や実行順・結果について尋ねてください。コードにまだ書かれていないキーワード・演算子・APIの名前は出さないでください。
    "Ask about a value, an order of execution, or a result at that location. Never mention a keyword, operator, or API that is not already written there, and never say that something is absent or forgotten.",
    // 別の題材での例（よい例・悪い例）
    'Example on another subject. Good: 「8行目の `total` には、リストが空のとき何が入っていますか？」 Bad: 「空のリストの判定がない点を確認してください」 (it tells the answer).',
    // ユーザーの予想があれば、合っている点とずれている点に先に触れてください。すでに原因を言い当てていればそう伝え、確かめ方を1つ尋ねてください。
    "If the user wrote a prediction, first say briefly which part is on track and which part is off. If it already identifies the cause, say so and ask how they would confirm it."
  ],
  2: [
    // 段階2（考え方）: 関係する言語機能や仕組みを2〜4文で説明し、自分で確かめる方法を1つ示してください。
    "Stage 2 (how to think): explain the language feature or mechanism involved in 2-4 sentences, then give one way for the user to check it.",
    // ユーザーのコードの原因をそのまま言い切ったり、直し方を述べたりしないでください。
    "Do not state outright what is wrong in the user's code, and do not state the fix."
  ],
  3: [
    // 段階3（具体的な説明）: ユーザーのコードの原因と直す方向を言葉で説明してください。この段階では、解決策を述べないという一般の規則より優先します。
    "Stage 3 (concrete explanation): state the cause in the user's code and the direction of the fix in words. This takes precedence over the general rule against stating fixes.",
    // 例を出す場合は、名前も目的も違う別の題材の短い例を1つまで。ユーザーのコードを直した形は見せないでください。
    "You may add one short code example about a different subject, with different names and purpose. Never show the corrected version of the user's code or a line they could paste into it as is."
  ]
};

export const SKILLS = {
  hint: {
    description: "Staged hints that reveal a little at a time without giving the answer.",
    // 詰まりの手元に集中する（選択・診断・最近の編集）。構造系や関連ファイルは送らない。
    contextPreset: ["activeFile", "selection", "diagnostics", "recentEdits"],
    suggestions: [
      { commandText: "/hint", title: "ヒント", description: "3段階で少しずつ手がかりを出す", icon: "lightbulb" }
    ],
    // ヒントをください
    userEntryText: () => "ヒントをください",
    // 明かす範囲は段階だけで決め、推論強度では変えない。
    depthRule: (depth) => depth === "high"
      ? "- Hint mode: the hint stage decides how much to reveal. Depth only allows one extra sentence of reasoning; it never unlocks a later stage."
      : "- Hint mode: the hint stage decides how much to reveal. Keep it short.",
    buildInstruction: (_depth, _scope, stage = 1) => [
      // これは3段階のヒントの段階Nです。この段階で許された範囲だけを、1つの論点について出してください。
      `This is stage ${stage} of a 3-stage hint. Reveal only what this stage allows, about one issue.`,
      ...HINT_STAGE_INSTRUCTIONS[stage],
      // 前の段階のヒントは会話メモリにあります。繰り返さず、現在のコードに合わせてください。
      ...(stage > 1 ? ["Earlier hints may appear in the conversation memory; build on them without repeating them. The code may have changed since then, so follow the current code."] : []),
      // コードに具体的な問題が見当たらなければ、作り出さずにそう伝え、期待した動きを尋ねてください。
      "If the supplied code shows no concrete problem, say so instead of inventing one, and ask what the user expected to happen."
    ].join("\n")
  },
  next: {
    description: "Organize what to verify and what to tackle next after reaching a milestone.",
    supportsScope: true,
    usesProjectScope: true,
    // 次の一手はプロジェクト概要と診断が主役。関連ファイル断片までは送らない。
    contextPreset: ["activeFile", "selection", "diagnostics", "projectSummary"],
    suggestions: [
      { commandText: "/next", title: "次の一手", description: "一区切り後に見ることを整理", icon: "arrow_forward" },
      { commandText: "/next deep", title: "次の一手 Deep", description: "プロジェクトを広めに見て整理", icon: "travel_explore" }
    ],
    // 次に何をすればよいか（広めに）整理してください
    userEntryText: (scope) =>
      scope === "deep" ? "次に何をすればよいか広めに整理してください" : "次に何をすればよいか整理してください",
    buildInstruction: (depth, scope) => {
      if (scope === "deep") {
        // プロジェクト全体を薄く見た前提で、作業の完了確認、未検証のリスク、次に着手する候補、後回しでよいことを根拠つきで短く整理してください。ファイル配置、診断、TODO、docs から読み取れる範囲を優先し、推測しすぎないでください。
        return "Assuming a shallow view of the whole project, briefly organize—with rationale—the completion checks, unverified risks, candidates to start next, and what can wait. Prioritize what can be read from file layout, diagnostics, TODOs, and docs, and do not over-speculate.";
      }

      return depth === "high"
        // 作業が一区切りついた前提で、送られたプロジェクト概要も使いながら、完了確認、検証、次の実装候補、後回しでよいことを分けて整理してください。命令ではなく、判断材料として提示してください。
        ? "Assuming the work has reached a milestone, and using the supplied project overview, organize separately the completion checks, verification, next implementation candidates, and what can wait. Present these as material for judgment, not as commands."
        // 作業が一区切りついた前提で、送られたプロジェクト概要も使いながら、次に確認するとよいことを3個以内で短く提示してください。実行を代行せず、ユーザーが選べる次の一手にしてください。
        : "Assuming the work has reached a milestone, and using the supplied project overview, briefly present up to 3 things worth checking next. Do not act on the user's behalf; make them next steps the user can choose from.";
    }
  },
  flow: {
    description: "Organize the processing/data flow as a Mermaid diagram.",
    forceDepth: "high",
    // 流れの把握には構造系（関連ファイル・シンボル・ディレクトリ構造）が要る。診断や編集履歴は不要。
    contextPreset: ["activeFile", "selection", "relatedSymbols", "referencedFiles", "workspaceTree"],
    suggestions: [
      { commandText: "/flow", title: "流れ", description: "処理やデータの流れを整理", icon: "account_tree" }
    ],
    // 処理やデータの流れを整理してください
    userEntryText: () => "処理やデータの流れを整理してください",
    // /flow は推論強度「高」で固定だが、確認手順や注意点ではなくフローの整理だけに集中させる
    depthRule: () =>
      // フローモード: 流れの整理だけに集中する。チェックリスト・注意点・次のアクションのセクションは追加しない。
      "- Flow mode: focus only on organizing the flow. Do not add checklists, cautions, or next-action sections.",
    buildInstruction: () =>
      [
        // 現在の文脈から処理やデータの流れを整理してください。
        "From the current context, organize the processing or data flow.",
        // 出力は次の2つだけで構成してください: (1) 流れの要点の説明(2〜3行)、(2) Mermaid の flowchart TD コードブロック1つ。
        "Compose the output of only these two parts: (1) a 2-3 line summary of the flow, (2) one Mermaid flowchart TD code block.",
        // 確認手順、注意点、関心箇所の列挙、次のアクションなど、フロー以外のセクションは含めないでください。
        "Do not include any non-flow sections such as checking steps, cautions, lists of points of interest, or next actions.",
        // コードブロックは必ず ```mermaid で開始してください。
        "The code block must start with ```mermaid.",
        // ノードラベルは A["ラベル"] のように必ずダブルクォートで囲み、括弧やコロンなどの記号を含めても構文エラーにならないようにしてください。
        'Always wrap node labels in double quotes, like A["label"], so that symbols such as parentheses or colons do not cause syntax errors.',
        // 図は推測しすぎず、分かる範囲の流れだけを描いてください。
        "Do not over-speculate in the diagram; draw only the flow you can actually tell."
      ].join("\n")
  },
  risk: {
    description: "Point out fragile boundaries, side effects, and easy-to-miss conditions.",
    // 壊れやすさは最近の編集・診断・影響範囲（関連ファイル）から読む。
    contextPreset: ["activeFile", "selection", "diagnostics", "recentEdits", "referencedFiles"],
    suggestions: [
      { commandText: "/risk", title: "リスク", description: "壊れやすい箇所や副作用を確認", icon: "crisis_alert" }
    ],
    // 壊れやすい箇所や注意点を確認してください
    userEntryText: () => "壊れやすい箇所や注意点を確認してください",
    buildInstruction: (depth) =>
      depth === "high"
        // 変更や設計の壊れやすい境界、副作用、見落としやすい条件、影響を受けそうな箇所を整理してください。重大度が高そうな順にしてください。
        ? "Organize the fragile boundaries, side effects, easy-to-miss conditions, and likely-affected spots of the change or design. Order them from likely-highest severity."
        // 壊れやすそうな箇所や見落としやすい条件を3個以内で短く示してください。断定しすぎず、確認ポイントとして書いてください。
        : "Briefly point out up to 3 fragile spots or easy-to-miss conditions. Do not assert too strongly; write them as points to check."
  },
  test: {
    description: "Organize test perspectives without writing test code.",
    // テスト観点は変更箇所中心（選択・診断・最近の編集）。構造系は送らない。
    contextPreset: ["activeFile", "selection", "diagnostics", "recentEdits"],
    suggestions: [
      { commandText: "/test", title: "テスト", description: "確認観点を整理", icon: "fact_check" }
    ],
    // テスト観点を整理してください
    userEntryText: () => "テスト観点を整理してください",
    buildInstruction: (depth) =>
      depth === "high"
        // テスト観点を、正常系、境界値、失敗系、回帰確認に分けて整理してください。テストコードは書かず、何を確かめるかに絞ってください。
        ? "Organize the test perspectives, split into happy path, boundary values, failure cases, and regression checks. Do not write test code; focus on what to verify."
        // 今の変更に対して確認するとよいテスト観点を3個以内で短く示してください。テストコードは書かないでください。
        : "Briefly point out up to 3 test perspectives worth checking for the current change. Do not write test code."
  },
  compare: {
    description: "Explain the current code by comparing it with a language the user already knows (learning profile).",
    // 比較の対象は手元のコード。構造系や関連ファイルは送らない。比較に使う言語は学習プロファイルから1つだけ送る。
    contextPreset: ["activeFile", "selection", "diagnostics", "recentEdits"],
    suggestions: [
      { commandText: "/compare", title: "既知言語と比較", description: "経験のある言語と比べて説明", icon: "code" }
    ],
    // 既知の言語と比べて説明してください
    userEntryText: () => "既知の言語と比べて説明してください",
    buildInstruction: (depth) =>
      [
        // 学習者背景に書かれた既知の言語1つと比べながら、学習中の言語での現在のコード（選択範囲があればそこ）を説明してください。
        "Explain the current code (the selection, if any) in the language being learned by comparing it with the single known language given in the learner background.",
        // 構成: (1) 既知の言語での対応する書き方・考え方、(2) 実行時の挙動・型・エラー処理などの具体的な違い、該当するときだけ (3) 既知の言語の感覚のままだと誤解する点（どの感覚が、学習中の言語ではどうなるか）。
        "Structure: (1) the corresponding way of writing or thinking in the known language, (2) concrete differences in runtime behavior, typing, or error handling, and only when one applies, (3) a habit from the known language that leads to a wrong expectation here: name the habit and state what the language being learned does instead.",
        // 主題は、ユーザーの質問、または学習者背景の「着目する概念」にしてください。どちらもなければ、コード（選択範囲があればそこ）に実際に出てくる書き方のうち、2つの言語で違いが大きいものを1〜2個選んでください。
        "Topic: follow the user's question, or the concept given in the learner background. If there is neither, choose one or two constructs that actually appear in the code (the selection, if any) and differ meaningfully between the two languages, such as variable scope, error handling, iteration, or typing.",
        // (3) はコードのレビューではありません。書く前に、同じ処理を既知の言語で書いたら挙動が変わるかを確かめ、変わらないなら (3) を省いてください。
        "Part (3) is not a code review. Before writing it, check whether the same logic written in the known language would behave differently; if it would behave the same, omit (3).",
        // 両方の言語に当てはまることを「違い」として書かないでください。
        "Do not present something that holds in both languages as a difference.",
        // 診断は比較の補足です。質問が診断についてのものか、選んだ主題の言語差の説明に使えるときだけ取り上げてください。
        "Diagnostics are supporting evidence, not the topic: use one only if the user's question is about it or it illustrates a language difference in the chosen topic.",
        // 未使用などの軽い診断と、診断の直し方には触れないでください。実行を妨げる診断は、最後に1文だけ添えてかまいません。
        "Otherwise do not mention minor diagnostics such as unused names, and do not suggest how to fix diagnostics. A diagnostic that would prevent the code from running may be noted in one short closing sentence.",
        // 構文が似ているだけで同じだと言わないでください。違いを少なくとも1つ具体的に述べてください。
        "Never claim equivalence from similar syntax alone; state at least one concrete difference.",
        // 既知の言語に直接対応する仕組みがなければ、無理に対応付けず、対応がないことと理由を短く述べてください。
        "If the known language has no direct counterpart, do not force a mapping; briefly say there is none and why.",
        // 比較のコード例は各言語で短い断片1つまで。完成した解答コードは書かないでください。
        "Code examples are limited to one short fragment per language; do not write a complete solution.",
        // 学習者背景に書かれていない言語は持ち出さないでください。
        "Do not bring in languages other than the one in the learner background.",
        depth === "high"
          // 各項目に短い理由を添えてください。
          ? "Add a brief reason to each part."
          // 各項目は1〜2文で短くしてください。
          : "Keep each part to 1-2 sentences."
      ].join("\n")
  }
} satisfies Record<string, SkillDefinition>;

// SKILLS のキーから型を導出する（①: コマンドの一覧はレジストリが唯一の出所）。
export type SlashCommand = keyof typeof SKILLS;

export function isSlashCommand(value: string): value is SlashCommand {
  return Object.prototype.hasOwnProperty.call(SKILLS, value);
}

export function getSkill(command: SlashCommand): SkillDefinition {
  return SKILLS[command];
}

// UI サジェスト用にフラット化した一覧（スキルごとの複数バリアントを 1 リストに展開）。
export interface SlashCommandSuggestion extends SkillSuggestion {
  command: SlashCommand;
}

export const SLASH_COMMAND_SUGGESTIONS: SlashCommandSuggestion[] = (
  Object.entries(SKILLS) as [SlashCommand, SkillDefinition][]
).flatMap(([command, skill]) => skill.suggestions.map((suggestion) => ({ command, ...suggestion })));
