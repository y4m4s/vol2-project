import type { ConversationEntry } from "./types";

/** /hint の段階。1: 見る場所 / 2: 考え方 / 3: 具体的な説明 */
export type HintStage = 1 | 2 | 3;
export const HINT_STAGE_COUNT = 3;
export const MAX_HINT_PREDICTION_CHARS = 1_000;

/** 会話に残す段階的ヒントの状態。続きに必要な情報は回答（assistant）の側だけが持つ。 */
export interface HintProgress {
  sessionId: string;
  stage: HintStage;
  /** 最初の質問（なければコードだけで相談した） */
  question?: string;
  /** ヒントを見る前に書いた予想 */
  prediction?: string;
  solved?: boolean;
}

/** プロンプトと回答検査に渡す情報 */
export type HintPromptInput = Pick<HintProgress, "stage" | "prediction">;

/** 質問の直後に置く念押し。長い文脈の後では、先頭の指示だけだと小型モデルが先の段階まで話しやすい。 */
export const HINT_STAGE_REMINDERS: Record<HintStage, string> = {
  1: "段階1だけを答える。見る場所を示し、そこでの値・順序・結果を問う1つの質問で終える。「〜は付いていますか」「〜は必要ですか」のように、足りない構文や原因の仕組みの名前を問いに含めない。",
  2: "前のヒントを読んだうえで、段階2を求めている。関係する仕組みと、自分で確かめる方法を答える。直し方は言わない。",
  3: "前のヒントを読んだうえで、段階3を求めている。原因と直す方向を言葉で説明する。このコードを直した形は見せない。"
};
export const HINT_PREDICTION_REMINDER = "最初の1文で、上の予想のどこが合っていて、どこがずれているかに触れる。";

export function nextHintStage(stage: HintStage): HintStage | undefined {
  return stage === 1 ? 2 : stage === 2 ? 3 : undefined;
}

/** 続き・終了を選べる回答。会話の中で最後のヒントだけを対象にし、解けたものは含めない。 */
export function latestOpenHint(entries: readonly ConversationEntry[]): ConversationEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.role === "assistant" && entry.hint) return entry.hint.solved ? undefined : entry;
  }
  return undefined;
}

/** 会話に表示するユーザーの発言 */
export function hintEntryText(hint: HintProgress): string {
  if (hint.stage > 1) return hint.stage === 2 ? "もう少しヒントをください" : "具体的な説明をください";
  const question = hint.question?.trim() || "ヒントをください";
  return hint.prediction ? `${question}\n\n予想: ${hint.prediction}` : question;
}

/** 保存データの検証。壊れていればヒントではない普通の発言として扱う。 */
export function parseHintProgress(value: unknown): HintProgress | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { sessionId, stage, question, prediction, solved } = value as Record<string, unknown>;
  if (typeof sessionId !== "string" || !sessionId || (stage !== 1 && stage !== 2 && stage !== 3)) return undefined;
  return {
    sessionId, stage,
    ...(typeof question === "string" && question ? { question } : {}),
    ...(typeof prediction === "string" && prediction ? { prediction: prediction.slice(0, MAX_HINT_PREDICTION_CHARS) } : {}),
    ...(solved === true ? { solved: true } : {})
  };
}
