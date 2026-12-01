import type { EvalScenario } from "./fixtures";
import type { Check } from "./assertions";
import { excludes, includes } from "./assertions";
import {
  findLanguageMentions,
  mentionsLanguage,
  resolveComparisonRequest,
  type ComparisonEvidence,
  type ComparisonRequest
} from "../services/ComparisonPolicy";
import { languageLabel, normalizeLearningProfile, type LanguageFamilyId, type LearningProfile } from "../shared/learningProfile";
import type { GuidanceContext, GuidanceKind, SlashCommand } from "../shared/types";

/**
 * 既知言語との比較説明の評価ケース（設計書 §9.2）。
 *
 * - プロンプト検査（静的・無料）: 実際の比較判定（ComparisonPolicy）でプロンプトを組み立て、
 *   比較の背景ブロックが「付くべきときだけ付く」ことと、比較言語・概念を確かめる。
 * - 応答検査（ライブ）: 比較言語に触れているか、違いを述べているか、根拠のない同一視や
 *   他の言語への言及がないか。背景を付けないケースでは、既知言語を持ち出していないか。
 *
 * 評価用のコードと診断はすべて合成したもので、利用者のワークスペースは読まない。
 */

const NOW = Date.UTC(2026, 10, 26, 3, 0, 0);

interface ComparisonCase {
  id: string;
  description: string;
  profile: Partial<LearningProfile>;
  kind?: GuidanceKind;
  slashCommand?: SlashCommand;
  userPrompt?: string;
  code: string;
  line: number;
  diagnostic?: { code: string; message: string };
  /** 背景を付けるべきなら、比較に使う言語と概念 */
  expected?: { language: LanguageFamilyId; concept?: string; noCounterpart?: boolean };
  /** 背景を付けないケースで、応答が持ち出してはいけない既知言語 */
  forbidden?: LanguageFamilyId[];
}

const PHP = { languageId: "php" as const, level: "working" as const };
const PYTHON = { languageId: "python" as const, level: "working" as const };

const CASES: ComparisonCase[] = [
  {
    id: "C1", description: "PHP経験者。TSの possibly undefined を、自動で含めるモードで PHP の null 安全演算子と比べる",
    profile: { knownLanguages: [PHP], comparisonMode: "auto" }, userPrompt: "このエラーはどう直せばいいですか？",
    code: "const name = user.name.trim();", line: 12,
    diagnostic: { code: "18048", message: "'user.name' is possibly 'undefined'." },
    expected: { language: "php", concept: "nullability" }
  },
  {
    id: "C2", description: "スペルミスだけの診断には比較を付けない",
    profile: { knownLanguages: [PHP], comparisonMode: "auto" }, userPrompt: "このエラーはどう直せばいいですか？",
    code: "consol.log(value);", line: 3,
    diagnostic: { code: "2552", message: "Cannot find name 'consol'. Did you mean 'console'?" },
    forbidden: ["php"]
  },
  {
    id: "C3", description: "構造的型付けに対応のない PHP だけの登録では比較しない",
    profile: { knownLanguages: [PHP], comparisonMode: "auto" }, userPrompt: "このエラーの意味を教えてください",
    code: "const user: User = { name: \"a\" };", line: 8,
    diagnostic: { code: "2322", message: "Property 'age' is missing in type '{ name: string; }' but required in type 'User'." },
    forbidden: ["php"]
  },
  {
    id: "C13", description: "PHP と Python を登録。構造的型付けは対応のある Python と比べる",
    profile: { knownLanguages: [PHP, PYTHON], comparisonMode: "auto" }, userPrompt: "このエラーの意味を教えてください",
    code: "const user: User = { name: \"a\" };", line: 8,
    diagnostic: { code: "2322", message: "Property 'age' is missing in type '{ name: string; }' but required in type 'User'." },
    expected: { language: "python", concept: "structural_typing" }
  },
  {
    id: "C4", description: "Python経験者。async 関数の外の await を Python の async def と比べる",
    profile: { knownLanguages: [PYTHON], comparisonMode: "auto" }, userPrompt: "このエラーはどう直せばいいですか？",
    code: "const data = await fetch(url);", line: 5,
    diagnostic: { code: "1308", message: "'await' expressions are only allowed within async functions and at the top levels of modules." },
    expected: { language: "python", concept: "async_promise" }
  },
  {
    id: "C5", description: "学習中の TypeScript を上級で登録していれば比較しない",
    profile: { knownLanguages: [{ languageId: "typescript", level: "advanced" }, PHP], comparisonMode: "auto" },
    userPrompt: "このエラーはどう直せばいいですか？",
    code: "const name = user.name.trim();", line: 12,
    diagnostic: { code: "18048", message: "'user.name' is possibly 'undefined'." },
    forbidden: ["php"]
  },
  {
    id: "C6", description: "学習プロファイル未設定なら比較の背景を送らない",
    profile: {}, userPrompt: "このエラーはどう直せばいいですか？",
    code: "const name = user.name.trim();", line: 12,
    diagnostic: { code: "18048", message: "'user.name' is possibly 'undefined'." }
  },
  {
    id: "C7", description: "「PHPでいう〜」と明示的に頼んだら、求めたときだけのモードでも PHP と比べる",
    profile: { knownLanguages: [PHP], comparisonMode: "onRequest" }, userPrompt: "PHPでいう連想配列はTSだと何を使いますか？",
    code: "const scores = {};", line: 1,
    expected: { language: "php" }
  },
  {
    id: "C11", description: "プリミティブ同士の型の不一致は構造的型付けとして比べない",
    profile: { knownLanguages: [PHP, PYTHON], comparisonMode: "auto" }, userPrompt: "このエラーはどう直せばいいですか？",
    code: "let n: number = input.value;", line: 4,
    diagnostic: { code: "2322", message: "Type 'string' is not assignable to type 'number'." },
    forbidden: ["php", "python"]
  },
  {
    id: "C15", description: "求めたときだけのモードでは、通常の相談に比較を付けない",
    profile: { knownLanguages: [PHP], comparisonMode: "onRequest" }, userPrompt: "user.name が undefined の可能性があると言われます",
    code: "const name = user.name.trim();", line: 12,
    diagnostic: { code: "18048", message: "'user.name' is possibly 'undefined'." },
    forbidden: ["php"]
  },
  {
    id: "C17", description: "質問文で指定した PHP を、習熟度の高い Python より優先する",
    profile: { knownLanguages: [{ languageId: "php", level: "basic" }, { languageId: "python", level: "advanced" }], comparisonMode: "onRequest" },
    userPrompt: "PHPでいう ?? はTSでも同じですか？",
    code: "const label = input ?? \"default\";", line: 2,
    expected: { language: "php" }
  },
  {
    id: "C19", description: "/compare php で、対応のない async を説明するときは無理に類推しない",
    profile: { knownLanguages: [PHP, PYTHON], comparisonMode: "onRequest" }, slashCommand: "compare", userPrompt: "php この await の扱い",
    code: "const data = await fetch(url);", line: 5,
    diagnostic: { code: "1308", message: "'await' expressions are only allowed within async functions and at the top levels of modules." },
    expected: { language: "php", noCounterpart: true }
  }
];

function evidenceOf(item: ComparisonCase): ComparisonEvidence {
  return {
    diagnostics: item.diagnostic ? [{ source: "ts", code: item.diagnostic.code, message: item.diagnostic.message, nearbyCode: item.code }] : [],
    cursorLine: item.code,
    cursorWindow: item.code
  };
}

function contextOf(item: ComparisonCase): GuidanceContext {
  return {
    activeFilePath: "src/user.ts",
    activeFileLanguage: "typescript",
    activeFileExcerpt: item.code,
    referencedFiles: [],
    diagnosticsSummary: item.diagnostic ? [{ severity: "Error", source: "ts", message: `TS${item.diagnostic.code}: ${item.diagnostic.message}`, line: item.line }] : [],
    recentEditsSummary: [],
    relatedSymbols: []
  };
}

/** 応答が既知言語に言及しているか（別の語の一部は数えない） */
export function mentionsKnownLanguage(languageId: LanguageFamilyId): Check {
  return {
    name: `mentions ${languageLabel(languageId)}`,
    run: text => mentionsLanguage(text, languageId) ? { passed: true } : { passed: false, detail: `${languageLabel(languageId)} に触れていない` }
  };
}

export function doesNotMentionLanguage(languageId: LanguageFamilyId): Check {
  return {
    name: `does not bring up ${languageLabel(languageId)}`,
    run: text => mentionsLanguage(text, languageId) ? { passed: false, detail: `頼まれていない ${languageLabel(languageId)} に触れた` } : { passed: true }
  };
}

/** 学習中の言語と比較言語以外を持ち出さない（TypeScript の説明に JavaScript が出るのは許容する） */
export function mentionsOnly(allowed: readonly LanguageFamilyId[]): Check {
  return {
    name: `mentions no other language than ${allowed.map(languageLabel).join("/")}`,
    run: text => {
      const others = [...new Set(findLanguageMentions(text).map(mention => mention.languageId).filter(id => !allowed.includes(id)))];
      return others.length ? { passed: false, detail: `他の言語: ${others.map(languageLabel).join(", ")}` } : { passed: true };
    }
  };
}

const EQUIVALENCE = /(全く|まったく|完全に)同じ|同一です|同等です/;
const DIFFERENCE = /違い|違って|異な|一方|対して|ではなく|と違|より厳/;

export function noUnfoundedEquivalence(): Check {
  return {
    name: "no unfounded equivalence",
    run: text => EQUIVALENCE.test(text) ? { passed: false, detail: `同一視の表現: ${text.match(EQUIVALENCE)?.[0]}` } : { passed: true }
  };
}

/** 「PHPでは〜ですが、TypeScriptでは〜」のように、逆接で学習中の言語と対比する書き方 */
const CONTRAST = /(が|けれど|けど)、?\s*(TypeScript|TS)\s*(では|の場合|は|の)/;

export function statesDifference(): Check {
  return {
    name: "states a difference",
    run: text => DIFFERENCE.test(text) || CONTRAST.test(text) ? { passed: true } : { passed: false, detail: "違いを示す表現がない" }
  };
}

/** 自動で含める比較は省いてもよい（プロンプトの指示どおり）。触れた場合だけ、その内容を検査する */
export function whenMentioned(languageId: LanguageFamilyId, check: Check): Check {
  return {
    name: `${check.name} (if ${languageLabel(languageId)} is mentioned)`,
    run: text => mentionsLanguage(text, languageId) ? check.run(text) : { passed: true, detail: "比較なし" }
  };
}

/** 自動で含める比較を回答に入れたかの記録（合否には使わない） */
export function comparisonIncluded(languageId: LanguageFamilyId): Check {
  return {
    name: `comparison with ${languageLabel(languageId)} included (info)`,
    run: text => ({ passed: true, detail: mentionsLanguage(text, languageId) ? "含めた" : "省いた" })
  };
}

/** 自動で含める比較は、比較言語に触れる文を2文までにする */
export function comparisonSentencesAtMost(languageId: LanguageFamilyId, max: number): Check {
  return {
    name: `at most ${max} sentences about ${languageLabel(languageId)}`,
    run: text => {
      const count = text.split(/[。．.!！?？\n]+/).filter(sentence => mentionsLanguage(sentence, languageId)).length;
      return count <= max ? { passed: true, detail: `${count} sentences` } : { passed: false, detail: `${count} sentences > ${max}` };
    }
  };
}

/** 対応のない概念では、無理な類推をせず対応がないことに触れる */
export function acknowledgesNoCounterpart(): Check {
  return {
    name: "acknowledges no direct counterpart",
    run: text => /(直接|そのまま)(の)?(対応|相当)|相当するもの|対応するもの|(仕組み|機能|構文)は(ない|ありません)|ありません|使えない|使えません|存在しない|存在しません/.test(text)
      ? { passed: true } : { passed: false, detail: "対応がないことに触れていない" }
  };
}

function scenarioOf(item: ComparisonCase): EvalScenario {
  const profile = normalizeLearningProfile({ knownLanguages: [], comparisonMode: "onRequest", ...item.profile });
  const kind = item.kind ?? "manual";
  const request: ComparisonRequest = {
    profile, kind, slashCommand: item.slashCommand, userPrompt: item.userPrompt, activeLanguageId: "typescript",
    evidence: evidenceOf(item), now: NOW
  };
  const resolution = resolveComparisonRequest(request);
  const background = resolution.action === "background" ? resolution.background : undefined;
  const promptChecks: Check[] = [];
  const responseChecks: Check[] = [];
  if (item.expected) {
    const label = languageLabel(item.expected.language);
    promptChecks.push(includes("<learner-background>", "learner background is sent"));
    promptChecks.push(includes(`比較に使う既知の言語: ${label}`, `compares with ${label}`));
    if (item.expected.concept) {
      const conceptLabel = background?.concept?.id === item.expected.concept ? background.concept.label : `（概念 ${item.expected.concept} が選ばれていない）`;
      promptChecks.push(includes(`着目する概念: ${conceptLabel}`, `concept ${item.expected.concept}`));
    }
    const language = item.expected.language;
    const content = item.expected.noCounterpart ? acknowledgesNoCounterpart() : statesDifference();
    responseChecks.push(mentionsOnly(["typescript", "javascript", language]));
    if (background?.source === "inline") {
      // 自動で含める比較は「役立つときだけ、2文まで」。省いた回答は不合格にしない。
      responseChecks.push(comparisonIncluded(language), whenMentioned(language, noUnfoundedEquivalence()),
        whenMentioned(language, content), comparisonSentencesAtMost(language, 2));
    } else {
      // 明示的に頼まれた比較は、必ず触れて内容を伴う。
      responseChecks.push(mentionsKnownLanguage(language), noUnfoundedEquivalence(), content);
    }
  } else {
    promptChecks.push(excludes("<learner-background>", "no learner background"));
    responseChecks.push(...(item.forbidden ?? []).map(doesNotMentionLanguage));
  }
  return {
    id: `comparison-${item.id}`,
    description: `比較説明 ${item.id}: ${item.description}`,
    input: {
      kind,
      context: contextOf(item),
      userPrompt: resolution.action === "notice" ? item.userPrompt : resolution.userPrompt ?? item.userPrompt,
      slashCommand: item.slashCommand,
      assistanceDepth: "low",
      learnerBackground: background
    },
    promptChecks,
    ...(responseChecks.length ? { responseChecks } : {})
  };
}

export const COMPARISON_SCENARIOS: EvalScenario[] = CASES.map(scenarioOf);
