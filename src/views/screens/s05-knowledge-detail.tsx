import { PageHeader, PageTitleWithIcon } from "../webview/components/BackHeader";
import { useApp } from "../webview/state/AppContext";
import { formatRelativeTime } from "../webview/utils/formatTime";
import { ConfirmDeleteButton } from "../webview/components/ConfirmDeleteButton";

export function S05KnowledgeDetail() {
  const { viewModel, send } = useApp();
  const detail = viewModel?.selectedKnowledge;

  if (!detail) {
    return (
      <div className="knowledge-detail-root">
        <div className="s05-sticky-top">
          <PageHeader title={<PageTitleWithIcon icon="auto_stories">ナレッジ詳細</PageTitleWithIcon>} />
        </div>
        <div className="empty-state">
          <span className="material-symbols-outlined empty-state-icon">auto_stories</span>
          <div className="empty-title">ナレッジを表示できません</div>
          <div className="empty-desc">一覧からもう一度ナレッジを選択してください</div>
        </div>
      </div>
    );
  }

  const sourceConversation = detail.sourceConversation;
  const showSourceConversationSection = Boolean(sourceConversation || detail.sourceConversationDeleted);

  return (
    <div className="knowledge-detail-root">
      <div className="s05-sticky-top">
        <PageHeader
          title={<PageTitleWithIcon icon="auto_stories">{detail.title}</PageTitleWithIcon>}
          actions={(
            <ConfirmDeleteButton
              className="knowledge-detail-delete-btn"
              ariaLabel={`${detail.title}を削除`}
              onConfirm={() => send({ type: "deleteKnowledge", id: detail.id })}
            />
          )}
        />
      </div>

      {detail.reviewRequired && (
        <div className="knowledge-review-panel">
          <div>
            <strong>AIが作成した確認待ちの下書きです</strong>
            <div>内容を確認して有効化するまで、次回以降のAI回答には再利用されません。</div>
          </div>
          <button
            type="button"
            className="knowledge-approve-btn"
            disabled={viewModel?.isBusy}
            onClick={() => send({ type: "approveKnowledge", id: detail.id })}
          >
            内容を確認して有効化
          </button>
        </div>
      )}

      {detail.referenceRestriction ? <div className="knowledge-detail-section">
        <div className="knowledge-panel-title">{detail.referenceRestriction === "verifiedLocal" ? "利用範囲: このPC上のローカルLLM限定" : "利用範囲: 添付資料の許可を確認できる場合のみ"}</div>
        <div>{detail.referenceRestriction === "verifiedLocal"
          ? "ローカル限定の、または外部送信の許可を取り消した添付資料を使った会話から作成しました。このPC上のローカルLLM（localhost等のLM Studio・Ollama）の接続中にだけ回答に再利用します。"
          : "添付資料の送信許可の記録がない以前のナレッジです。このPC上のローカルLLMの接続中か、元の添付が付いた会話でだけ回答に再利用します。"}</div>
      </div> : detail.localOnly && <div className="knowledge-detail-section">
        <div className="knowledge-panel-title">利用範囲: ローカル限定</div>
        <div>有効化後も、ローカルLLM（LM Studio・Ollama）の接続中にだけ回答に再利用します。</div>
      </div>}
      <div className="knowledge-detail-section">
        <div className="knowledge-panel-title">内容プレビュー</div>
        <div className="knowledge-summary-text">{detail.summary}</div>
      </div>

      <div className="knowledge-detail-section">
        <div className="knowledge-panel-title">本文</div>
        <div className="knowledge-body-text">{detail.body}</div>
      </div>

      <div className="knowledge-detail-section knowledge-meta-section">
        <div className="knowledge-panel-title">作成モデル</div>
        <div className="knowledge-meta-model" title={detail.modelLabel ?? undefined}>
          {detail.modelLabel ?? "記録なし"}
        </div>
      </div>

      {showSourceConversationSection && (
        <div className="knowledge-detail-section knowledge-source-section">
          <div className="knowledge-panel-title">元になった会話履歴</div>
          {sourceConversation ? (
            <button
              type="button"
              className="knowledge-source-conversation"
              disabled={viewModel?.isBusy}
              onClick={() => send({ type: "selectConversationStream", id: sourceConversation.id })}
            >
              <span className="knowledge-source-copy">
                <span className="knowledge-source-title">{sourceConversation.title}</span>
                {sourceConversation.additionalContext && (
                  <span className="knowledge-source-context" title={sourceConversation.additionalContext}>
                    <span className="material-symbols-outlined">description</span>
                    {getContextPreview(sourceConversation.additionalContext)}
                  </span>
                )}
              </span>
              <span className="knowledge-source-meta">
                <span className="knowledge-source-time">{formatRelativeTime(sourceConversation.updatedAt)}</span>
                <span className="material-symbols-outlined knowledge-source-open-icon">chevron_right</span>
              </span>
            </button>
          ) : (
            <div className="knowledge-source-missing">
              <span className="material-symbols-outlined">history_off</span>
              <span className="knowledge-source-copy">
                <span className="knowledge-source-title">元の会話履歴は削除されています</span>
                <span className="knowledge-source-context">
                  {detail.reviewRequired
                    ? "内容を確認して有効化すると利用できます"
                    : "このナレッジ自体は引き続き利用できます"}
                </span>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function getContextPreview(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 90 ? `${normalized.slice(0, 90)}...` : normalized;
}
