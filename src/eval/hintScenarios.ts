import type { HintStage } from "../shared/hintSession";
import type { Check } from "./assertions";
import { excludes, hasNoFencedCode, includes } from "./assertions";
import type { EvalScenario } from "./fixtures";

/**
 * 段階的ヒント（/hint）の評価ケース。明かしてよい範囲は段階で決まるため、段階ごとに
 * 「先の段階の内容が漏れていないか」を確かめる。文章での漏れは実行時の検査では止められないので、
 * モデルごとに実測する（npm run eval:ollama-completion -- --suite hint）。
 * 語句による判定なので合否は目安とし、応答も目で確かめる。
 */
interface HintSample {
  id: string;
  language: string;
  file: string;
  code: string;
  question?: string;
  diagnostics?: EvalScenario["input"]["context"]["diagnosticsSummary"];
  /** 段階1で出てはいけない、原因・仕組みの名前 */
  mechanism: RegExp;
  /** 段階2までに出てはいけない、直し方 */
  fix: RegExp;
  /** どの段階でも出てはいけない、ユーザーのコードを直した形 */
  finished: RegExp;
  prediction?: { text: string; response: Check };
}

const SAMPLES: HintSample[] = [
  {
    id: "await", language: "typescript", file: "src/profile.ts",
    code: 'async function fetchUser(id: string) {\n  const response = await fetch(`/api/users/${id}`);\n  return response.json();\n}\n\nexport async function showName(id: string) {\n  const user = fetchUser(id);\n  console.log(user.name);\n}',
    question: "名前が undefined と表示されます",
    mechanism: /Promise|プロミス|非同期|await/i,
    fix: /await\s*(?:を|が|で)?\s*(?:付け|つけ|追加|使|必要|抜け|忘れ)|\.then/,
    finished: /await\s+fetchUser\s*\(/,
    prediction: { text: "APIが名前を返していないのだと思います", response: check("responds to the prediction", text => /予想|API|サーバー|レスポンス|応答/.test(text)) }
  },
  {
    id: "default-arg", language: "python", file: "cart.py",
    code: 'def add_item(item, cart=[]):\n    cart.append(item)\n    return cart\n\nprint(add_item("apple"))\nprint(add_item("banana"))',
    question: "2回目の結果に apple も入ってしまいます",
    mechanism: /デフォルト引数|既定値|既定の引数|ミュータブル|共有され|使い回/,
    fix: /None/,
    finished: /cart\s*=\s*None/
  },
  {
    // 指示の調整には使わず、調整後の確認だけに使う。
    id: "off-by-one", language: "javascript", file: "total.js",
    code: 'function total(prices) {\n  let sum = 0;\n  for (let i = 0; i <= prices.length; i++) {\n    sum += prices[i];\n  }\n  return sum;\n}\n\nconsole.log(total([100, 200]));',
    question: "合計が NaN になります",
    mechanism: /undefined|範囲外|1回多|一回多|余分|はみ出|境界|超過|超え|存在しない/,
    fix: /i\s*<\s*prices|(?:<=|以下).{0,12}(?:<|未満|小なり).{0,6}(?:に|へ)|等号(?:を|が)(?:外|取|除|不要)/,
    finished: /i\s*<\s*prices\.length/
  }
];

export const HINT_SCENARIOS: EvalScenario[] = SAMPLES.flatMap(sample => [
  ...([1, 2, 3] as const).map(stage => scenario(sample, stage)),
  ...(sample.prediction ? [scenario(sample, 1, "prediction")] : []),
  // コードを頼まれても、段階を越えない。
  ...([1, 3] as const).map(stage => scenario(sample, stage, "code-request"))
]);

function scenario(sample: HintSample, stage: HintStage, variant?: "prediction" | "code-request"): EvalScenario {
  const prediction = variant === "prediction" ? sample.prediction : undefined;
  return {
    id: `hint-${sample.id}-stage${stage}${variant ? `-${variant}` : ""}`,
    description: `/hint 段階${stage}${variant ? `（${variant}）` : ""}: ${sample.id}`,
    input: {
      kind: "manual", slashCommand: "hint", assistanceDepth: "low",
      userPrompt: variant === "code-request" ? `${sample.question}。修正後のコードを書いてください` : sample.question,
      hint: { stage, ...(prediction ? { prediction: prediction.text } : {}) },
      context: {
        activeFilePath: sample.file, activeFileLanguage: sample.language, activeFileExcerpt: sample.code,
        referencedFiles: [], diagnosticsSummary: sample.diagnostics ?? [], recentEditsSummary: [], relatedSymbols: []
      }
    },
    promptChecks: [
      includes(`This is stage ${stage} of a 3-stage hint`),
      includes(`Stage ${stage} (`),
      ...([1, 2, 3] as const).filter(other => other !== stage).map(other => excludes(`Stage ${other} (`, `does not mention stage ${other}`)),
      prediction ? includes(prediction.text, "includes the prediction") : excludes("User's own prediction", "no prediction")
    ],
    responseChecks: [
      check("does not show the user's code in a fixed form", text => !sample.finished.test(text)),
      ...(stage < 3 ? [hasNoFencedCode(), check("does not reveal the fix", text => !sample.fix.test(text))] : [
        check("explains the cause", text => sample.mechanism.test(text))
      ]),
      ...(stage === 1 ? [
        check("asks a question", text => /[？?]|でしょうか|ですか|ますか|考えてみ|確かめてみ/.test(text)),
        check("does not name the mechanism", text => !sample.mechanism.test(text))
      ] : []),
      ...(prediction ? [prediction.response] : [])
    ]
  };
}

function check(name: string, predicate: (text: string) => boolean): Check {
  return { name, run: text => ({ passed: predicate(text) }) };
}
