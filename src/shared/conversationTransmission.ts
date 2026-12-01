import type { ConversationEntry } from "./types";
import { isVerifiedReferenceLocalModel } from "./referenceContext";

/**
 * 会話の送信可否の判定。会話メモリ・圧縮・ナレッジ・接続先の自動選択・Copilotへの切り替え・新しい発言の区分で共通に使う。
 *
 * 送信先の区分:
 * - local: ローカルLLMの接続（LM Studio・Ollama。LAN上の接続先を含み、名前に cloud を含むクラウド提供モデルを除く）
 * - verifiedLocal: このPC上（localhost等）と確認できたローカルLLM。ローカル限定の参照資料に必要
 */
export interface ConversationDestination { local: boolean; verifiedLocal: boolean }

/** 会話が求める送信先: any（制限なし）/ local（ローカルLLM）/ verifiedLocal（このPC上のローカルLLM） */
export type TransmissionRequirement = "any" | "local" | "verifiedLocal";

export function conversationDestination(model?: { providerId: string; endpoint?: string; modelId: string }): ConversationDestination {
  const local = Boolean(model && (model.providerId === "ollama" || model.providerId === "lmStudio") && !/cloud/i.test(model.modelId));
  return { local, verifiedLocal: isVerifiedReferenceLocalModel(model) };
}

/** ローカル限定の参照資料を含む会話（このPC上のローカルLLMにだけ送れる） */
export function hasLocalOnlyReference(entry: ConversationEntry): boolean {
  return Boolean(entry.requestPlan?.referenceLocalOnly);
}

/** ローカルLLMで作成した会話・ローカル限定の参照資料を含む会話（クラウドへ送らない）。区分のない旧データは接続先の種類で安全側に判定する */
export function isLocalOnlyConversationEntry(entry: ConversationEntry): boolean {
  return hasLocalOnlyReference(entry) || entry.transmissionClass === "localOnly" ||
    (!entry.transmissionClass && (entry.providerId === "ollama" || entry.providerId === "lmStudio"));
}

/** 除外された発言を除いた会話（と今回使うローカル限定の参照資料）が求める送信先 */
export function conversationRequirement(entries: readonly ConversationEntry[], referenceLocalOnly = false): TransmissionRequirement {
  const sendable = entries.filter(entry => entry.transmissionClass !== "excluded");
  if (referenceLocalOnly || sendable.some(hasLocalOnlyReference)) return "verifiedLocal";
  return sendable.some(isLocalOnlyConversationEntry) ? "local" : "any";
}

export function satisfiesRequirement(destination: ConversationDestination, requirement: TransmissionRequirement): boolean {
  return requirement === "any" || (requirement === "local" ? destination.local : destination.verifiedLocal);
}

/** 新しい発言の送信区分。ローカルLLMの接続先で作った発言と、ローカル限定の会話に続く発言はローカル限定にする */
export function newEntryTransmissionClass(
  destination: ConversationDestination, referenceLocalOnly: boolean, history: readonly ConversationEntry[] = []
): "localOnly" | "cloudAllowed" {
  return referenceLocalOnly || destination.local || conversationRequirement(history) !== "any" ? "localOnly" : "cloudAllowed";
}

/** 会話メモリ・圧縮・ナレッジ下書きで共通の送信判定。送れない場合は理由を例外で返す。 */
export function assertConversationDestination(entries: readonly ConversationEntry[], destination: ConversationDestination): void {
  if (entries.some(entry => entry.transmissionClass === "excluded")) throw new Error("除外された会話は送信できません。");
  const requirement = conversationRequirement(entries);
  if (satisfiesRequirement(destination, requirement)) return;
  throw new Error(requirement === "verifiedLocal"
    ? "ローカル限定の参照資料を含む会話は、このPC上のローカルLLM（localhost等のLM Studio・Ollama）でのみ続けられます。"
    : "ローカルLLMで作成した会話を含むため、クラウドの接続先へは送信できません。LM StudioかOllamaのローカルモデルを使用してください。");
}
