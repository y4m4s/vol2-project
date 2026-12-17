import { PageHeader } from "../webview/components/BackHeader";
import { ChatInputComposer } from "../webview/components/ChatInputComposer";
import { CurrentLearningSuggestion } from "../webview/components/LearningSuggestionChip";
import { HintPrompt } from "../webview/components/HintPrompt";
import { useApp } from "../webview/state/AppContext";
import { formatTokenCount } from "../webview/utils/formatUsage";

declare global {
  interface Window { __ICON_URI__: string; }
}

export function S02Main() {
  const { viewModel, send } = useApp();

  if (!viewModel) {
    return null;
  }

  const {
    connectionState,
    usageToday,
    providerId,
    modelLabel,
    settings
  } = viewModel;
  const usageModelLabel = connectionState === "connected" && providerId === "copilot"
    ? settings.copilotModelId
      ? modelLabel ?? "GitHub Copilot · 指定モデル"
      : "GitHub Copilot：自動"
    : connectionState === "connected" && providerId === "orcaRouter"
      ? modelLabel ?? settings.orcaRouterModelId ?? "OrcaRouter"
      : undefined;

  return (
    <div className="s02-root">
      <PageHeader
        title="新しい相談"
        back={false}
        navIcons={[
          { icon: "history", title: "会話履歴", onClick: () => send({ type: "navigate", screen: "history" }) },
          { icon: "book", title: "ナレッジ", onClick: () => send({ type: "navigate", screen: "knowledge" }) },
          { icon: "settings", title: "設定", onClick: () => send({ type: "navigate", screen: "settings" }) },
        ]}
      />

      <div className="s02-stage">
        <div className="s02-empty">
          <div className="s02-empty-brand">
            <img src={window.__ICON_URI__} alt="NaviCom" className="s02-empty-icon" />
            <div className="s02-empty-title">NaviCom</div>
          </div>

          <div className="s02-empty-points">
            <div className="s02-empty-point">
              <span className="material-symbols-outlined">history</span>
              <div className="s02-empty-point-copy">
                <div className="s02-empty-point-title">履歴は別ページで管理</div>
                <div className="s02-empty-point-desc">右上の履歴アイコンから過去の質問と回答を見返せます</div>
              </div>
            </div>

            <div className="s02-empty-point">
              <span className="material-symbols-outlined">file_open</span>
              <div className="s02-empty-point-copy">
                <div className="s02-empty-point-title">開いているファイルを文脈に反映</div>
                <div className="s02-empty-point-desc">選択範囲や診断情報を付けてそのまま相談できます</div>
              </div>
            </div>

            <div className="s02-empty-point">
              <span className="material-symbols-outlined">book</span>
              <div className="s02-empty-point-copy">
                <div className="s02-empty-point-title">回答をナレッジとして保存</div>
                <div className="s02-empty-point-desc">会話画面の保存ボタンから有用な回答を蓄積できます</div>
              </div>
            </div>

            <div className="s02-empty-point">
              <span className="material-symbols-outlined">description</span>
              <div className="s02-empty-point-copy">
                <div className="s02-empty-point-title">追加コンテキストを付与して相談</div>
                <div className="s02-empty-point-desc">入力欄の添付ボタンから自由な補足情報を加えられます</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {providerId === "copilot" && usageToday && (
        <div className={`s02-usage ${usageToday.tokenLimitExceeded ? "exceeded" : ""}`}>
          <span className="material-symbols-outlined">data_usage</span>
          <span className="s02-usage-text">
            今日の利用 {usageToday.requestCount}回 / 約{formatTokenCount(usageToday.totalTokens)}トークン
          </span>
          {usageModelLabel && <span className="s02-usage-model">{usageModelLabel}</span>}
        </div>
      )}

      {providerId === "orcaRouter" && usageToday && (
        <div className={`s02-usage ${usageToday.tokenLimitExceeded ? "exceeded" : ""}`}>
          <span className="material-symbols-outlined">data_usage</span>
          <span className="s02-usage-text">
            今日の利用 {usageToday.requestCount}回 / {formatTokenCount(usageToday.totalTokens)}トークン
            {usageToday.recordedCostText && <> / 応答時点の記録料金 {usageToday.recordedCostText}（確定請求額ではありません）</>}
          </span>
          {usageModelLabel && <span className="s02-usage-model">{usageModelLabel}</span>}
        </div>
      )}

      {/* ローカル実行は普段の利用量を出さないが、上限に当たって自動助言が止まったことは伝える。 */}
      {(providerId === "lmStudio" || providerId === "ollama") && usageToday?.tokenLimitExceeded && (
        <div className="s02-usage exceeded">
          <span className="material-symbols-outlined">data_usage</span>
          <span className="s02-usage-text">
            今日の利用 {usageToday.requestCount}回 / 約{formatTokenCount(usageToday.totalTokens)}トークン（設定した上限に達したため自動助言を停止しました）
          </span>
          {usageModelLabel && <span className="s02-usage-model">{usageModelLabel}</span>}
        </div>
      )}

      <CurrentLearningSuggestion />
      <HintPrompt />
      <ChatInputComposer />
    </div>
  );
}
