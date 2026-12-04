import { assertConversationDestination, conversationDestination, hasLocalOnlyReference, isLocalOnlyConversationEntry } from "../../shared/conversationTransmission";
import { AdviceService } from "../../services/AdviceService";
import { ConnectionService } from "../../services/ConnectionService";
import { ConversationStore } from "../../services/ConversationStore";
import { KnowledgeStore, type KnowledgeRecord } from "../../services/KnowledgeStore";
import {
  ConversationEntry,
  GuidanceContext,
  KnowledgeDetailViewData,
  KnowledgeListItem,
  NavigatorSessionState
} from "../../shared/types";

export interface KnowledgeCoordinatorHost {
  getState(): NavigatorSessionState;
  prepareHistory(entries: ConversationEntry[], streamId?: string): Promise<ConversationEntry[]>;
  /** 記録に残す送信区分を付けた履歴。取り消しの記録を読めないだけの制限を含めない。 */
  getConfirmedHistory(entries: ConversationEntry[], streamId?: string): ConversationEntry[];
  patchSession(partial: Partial<NavigatorSessionState>): void;
  getCurrentModelLabel(): string | undefined;
  getGuidanceContext(entryId: string): GuidanceContext | undefined;
  /** 添付資料の送信許可による利用範囲の制限 */
  getReferenceRestriction?(record: KnowledgeRecord): KnowledgeDetailViewData["referenceRestriction"];
}

export class KnowledgeCoordinator {
  public constructor(
    private readonly knowledgeStore: KnowledgeStore,
    private readonly conversationStore: ConversationStore,
    private readonly connectionService: ConnectionService,
    private readonly adviceService: AdviceService,
    private readonly host: KnowledgeCoordinatorHost
  ) {}

  public buildItems(state: NavigatorSessionState): KnowledgeListItem[] {
    return this.knowledgeStore.list({ query: state.knowledgeQuery }).map((item) => ({
      localOnly: item.localOnly,
      id: item.id,
      title: item.title,
      summary: item.summary,
      providerId: item.providerId,
      modelId: item.modelId,
      modelLabel: item.modelLabel,
      updatedAt: item.updatedAt,
      reviewRequired: item.status === "disabled"
    }));
  }

  public buildSelected(state: NavigatorSessionState): KnowledgeDetailViewData | undefined {
    const selected = state.selectedKnowledgeId ? this.knowledgeStore.get(state.selectedKnowledgeId) : undefined;
    if (!selected) return undefined;
    const sourceConversation = selected.sourceAdviceId
      ? this.conversationStore.findStreamByEntryId(selected.sourceAdviceId)
      : undefined;
    return {
      localOnly: selected.localOnly,
      referenceRestriction: this.host.getReferenceRestriction?.(selected),
      id: selected.id,
      title: selected.title,
      summary: selected.summary,
      providerId: selected.providerId,
      modelId: selected.modelId,
      modelLabel: selected.modelLabel,
      body: selected.body,
      createdAt: selected.createdAt,
      updatedAt: selected.updatedAt,
      reviewRequired: selected.status === "disabled",
      sourceConversation,
      sourceConversationDeleted: Boolean(selected.sourceAdviceId && !sourceConversation)
    };
  }

  public search(query: string): void {
    this.host.patchSession({ knowledgeQuery: query, selectedKnowledgeId: undefined });
  }

  public select(id: string): void {
    const record = this.knowledgeStore.get(id);
    if (!record) {
      this.host.patchSession({
        selectedKnowledgeId: undefined,
        statusMessage: { kind: "warning", text: "表示するナレッジが見つかりません。" }
      });
      return;
    }
    const state = this.host.getState();
    this.host.patchSession({
      screen: "knowledge_detail",
      screenHistory: state.screen === "knowledge_detail" ? state.screenHistory : [...state.screenHistory, state.screen],
      selectedKnowledgeId: id,
      statusMessage: undefined
    });
  }

  public async save(conversationId?: string): Promise<void> {
    const state = this.host.getState();
    if (state.requestState !== "idle") return;
    const source = conversationId
      ? state.conversationHistory.find((entry) => entry.id === conversationId && entry.role === "assistant")
      : findSelectedConversation(state) ?? findLatestAssistant(state.conversationHistory);
    const existing = source ? this.knowledgeStore.getBySourceAdviceId(source.id) : undefined;
    if (existing) {
      this.select(existing.id);
      this.host.patchSession({
        statusMessage: {
          kind: "info",
          text: existing.status === "disabled"
            ? "このナレッジ下書きは確認待ちです。内容を確認して有効化してください。"
            : "このアドバイスはすでにナレッジ化されています。"
        }
      });
      return;
    }

    if (!source) {
      this.host.patchSession({ statusMessage: { kind: "warning", text: "保存できるアドバイスがまだありません。" } });
      return;
    }

    this.host.patchSession({
      requestState: "saving_knowledge",
      statusMessage: { kind: "info", text: "接続中の AI でアドバイスをナレッジ用に整理しています..." }
    });
    try {
      const history = await this.host.prepareHistory(state.conversationHistory, state.activeConversationStreamId);
      const conversation = buildConversationWindow(history, source);
      if (conversation.some(entry => entry.transmissionClass === "excluded")) {
        this.host.patchSession({ statusMessage: { kind: "warning", text: "除外された会話を含むため、ナレッジ化を中止しました。" } });
        return;
      }
      // 古い発言の資料も後の回答へ引き継がれる。
      const isSendableLocalReference = (entry: ConversationEntry) => entry.transmissionClass !== "excluded" && hasLocalOnlyReference(entry);
      const localReferences = history.filter(isSendableLocalReference);
      const confirmedReferences = this.host.getConfirmedHistory(state.conversationHistory, state.activeConversationStreamId).filter(isSendableLocalReference);
      const model = this.connectionService.getConnectedModel();
      try { assertConversationDestination([...conversation, ...localReferences], conversationDestination(model)); }
      catch (error) {
        this.host.patchSession({ statusMessage: { kind: "warning", text: (error as Error).message } });
        return;
      }
      const modelLabel = this.host.getCurrentModelLabel();
      const draftResult = await this.adviceService.createKnowledgeDraft({
        source: { ...source, context: this.host.getGuidanceContext(source.id) },
        conversation
      });
      if (!draftResult.ok) {
        this.host.patchSession({
          connectionState: draftResult.connectionState,
          statusMessage: {
            kind: draftResult.connectionState === "restricted" || draftResult.connectionState === "unavailable" ? "error" : "warning",
            text: draftResult.message
          }
        });
        return;
      }

      const record = await this.knowledgeStore.create({
        title: draftResult.draft.title,
        summary: draftResult.draft.summary,
        body: draftResult.draft.body,
        sourceAdviceId: source.id,
        localOnly: conversation.some(isLocalOnlyConversationEntry),
        referenceLocalOnly: confirmedReferences.length > 0,
        referenceSourceIds: [...new Set(state.conversationHistory.flatMap(entry =>
          entry.requestPlan?.referenceSourceIds ?? entry.requestPlan?.referenceDocuments?.map(doc => doc.sourceId) ?? []))],
        providerId: model?.providerId,
        modelId: model?.modelId,
        modelLabel,
        requiresReview: true
      });
      this.host.patchSession({
        screen: "knowledge_detail",
        screenHistory: state.screen === "knowledge_detail" ? state.screenHistory : [...state.screenHistory, state.screen],
        selectedKnowledgeId: record.id,
        statusMessage: { kind: "info", text: "ナレッジ下書きを作成しました。内容を確認して有効化してください。" }
      });
    } finally {
      if (this.host.getState().requestState === "saving_knowledge") {
        this.host.patchSession({ requestState: "idle" });
      }
    }
  }

  public async approve(id: string): Promise<void> {
    if (this.host.getState().requestState !== "idle") return;
    const approved = await this.knowledgeStore.approve(id);
    this.host.patchSession({
      ...(approved ? { selectedKnowledgeId: approved.id } : {}),
      statusMessage: {
        kind: approved ? "info" : "warning",
        text: approved
          ? "内容を確認済みとして、ナレッジの再利用を有効にしました。"
          : "有効化するナレッジが見つかりません。"
      }
    });
  }

  public async update(input: { id: string; title: string; summary: string; body: string }): Promise<void> {
    const updated = await this.knowledgeStore.update(input.id, {
      title: input.title,
      summary: input.summary,
      body: input.body
    });
    this.host.patchSession({
      selectedKnowledgeId: updated?.id,
      statusMessage: {
        kind: updated ? "info" : "warning",
        text: updated ? "ナレッジを保存しました。" : "更新対象のナレッジが見つかりません。"
      }
    });
  }

  public async delete(id: string): Promise<void> {
    const state = this.host.getState();
    const deleted = await this.knowledgeStore.delete(id);
    this.host.patchSession({
      selectedKnowledgeId: state.selectedKnowledgeId === id ? undefined : state.selectedKnowledgeId,
      ...(state.screen === "knowledge_detail" && state.selectedKnowledgeId === id ? { screen: "knowledge" as const } : {}),
      statusMessage: {
        kind: deleted ? "info" : "warning",
        text: deleted ? "ナレッジを削除しました。" : "削除対象のナレッジが見つかりません。"
      }
    });
  }
}

function findSelectedConversation(state: NavigatorSessionState): ConversationEntry | undefined {
  return state.selectedConversationId
    ? state.conversationHistory.find((entry) => entry.id === state.selectedConversationId && entry.role === "assistant")
    : undefined;
}

function findLatestAssistant(history: ConversationEntry[]): ConversationEntry | undefined {
  return [...history].reverse().find((entry) => entry.role === "assistant");
}

function buildConversationWindow(history: ConversationEntry[], source: ConversationEntry): ConversationEntry[] {
  const sourceIndex = history.findIndex((entry) => entry.id === source.id);
  if (sourceIndex < 0) return [source];
  return history.slice(Math.max(0, sourceIndex - 4), sourceIndex + 3);
}
