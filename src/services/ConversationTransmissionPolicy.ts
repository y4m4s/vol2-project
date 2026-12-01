import type { ConversationEntry } from "../shared/types";
import { isVerifiedReferenceLocalModel } from "../shared/referenceContext";

/**
 * 会話の送信先の区分。
 * - local: ローカルLLMの接続（LM Studio・Ollama。クラウド提供のモデルを除く）。LAN上の接続先も含む
 * - verifiedLocal: このPC上（localhost等）と確認できたローカルLLM。ローカル限定の参照資料に必要
 */
export interface ConversationDestination { local: boolean; verifiedLocal: boolean }

export function conversationDestination(model?: { providerId: string; endpoint?: string; modelId: string }): ConversationDestination {
  const local = Boolean(model && (model.providerId === "ollama" || model.providerId === "lmStudio") && !/cloud/i.test(model.modelId));
  return { local, verifiedLocal: isVerifiedReferenceLocalModel(model) };
}

/** ローカル限定の参照資料を含む会話（このPC上のローカルLLMにだけ送れる） */
export function hasLocalOnlyReference(entry: ConversationEntry): boolean {
  return Boolean(entry.requestPlan?.referenceLocalOnly);
}

/** ローカルLLMで作成した会話・ローカル限定の参照資料を含む会話（クラウドへ送らない） */
export function isLocalOnlyConversationEntry(entry: ConversationEntry): boolean {
  return hasLocalOnlyReference(entry) || entry.transmissionClass === "localOnly" ||
    (!entry.transmissionClass && (entry.providerId === "ollama" || entry.providerId === "lmStudio"));
}

/** 会話メモリ・圧縮・ナレッジ下書きで共通の送信判定。送れない場合は理由を例外で返す。 */
export function assertConversationDestination(entries: readonly ConversationEntry[], destination: ConversationDestination): void {
  if (entries.some(entry => entry.transmissionClass === "excluded")) throw new Error("除外された会話は送信できません。");
  const sendable = entries.filter(entry => entry.transmissionClass !== "excluded");
  if (!destination.verifiedLocal && sendable.some(hasLocalOnlyReference)) {
    throw new Error("ローカル限定の参照資料を含む会話は、このPC上のローカルLLM（localhost等のLM Studio・Ollama）でのみ続けられます。");
  }
  if (!destination.local && sendable.some(isLocalOnlyConversationEntry)) {
    throw new Error("ローカルLLMで作成した会話を含むため、クラウドの接続先へは送信できません。LM StudioかOllamaのローカルモデルを使用してください。");
  }
}
