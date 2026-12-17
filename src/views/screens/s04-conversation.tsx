import { useEffect, useRef, useState } from "react";
import { automaticGuidanceLabel } from "../../shared/automaticGuidance";
import type { ReactNode, UIEvent } from "react";
import { PageHeader } from "../webview/components/BackHeader";
import { ChatInputComposer } from "../webview/components/ChatInputComposer";
import { CurrentLearningSuggestion } from "../webview/components/LearningSuggestionChip";
import { HintActions, HintPrompt } from "../webview/components/HintPrompt";
import { MermaidDiagram } from "../webview/components/MermaidDiagram";
import { ReferencedFilesBadge } from "../webview/components/ReferencedFilesBadge";
import { useApp } from "../webview/state/AppContext";
import { formatTime } from "../webview/utils/formatTime";
import { formatCostUsd, formatTokenCount } from "../webview/utils/formatUsage";
import { getSelectionLabel } from "../webview/utils/labelUtils";
import { HINT_STAGE_COUNT, latestOpenHint } from "../../shared/hintSession";
import type { ConversationEntry, FeedbackRating, RequestPlanSnapshot, TokenUsage } from "../../shared/types";

declare global {
  interface Window { __ICON_URI__: string; }
}

type MarkdownBlock =
  | { type: "paragraph"; text: string }
  | { type: "heading"; text: string }
  | { type: "bullet" | "ordered"; items: string[] }
  | { type: "code"; text: string; lang?: string };

type ThinkingPhase = "preparing" | "generating";

const AUTO_SCROLL_THRESHOLD_PX = 80;

export function S04Conversation() {
  const { viewModel, send } = useApp();
  const chatRef = useRef<HTMLDivElement>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);

  useEffect(() => {
    const chat = chatRef.current;
    const isNowAtBottom = chat
      ? chat.scrollHeight - chat.scrollTop - chat.clientHeight <= AUTO_SCROLL_THRESHOLD_PX
      : false;

    if (isAtBottomRef.current || isNowAtBottom) {
      isAtBottomRef.current = true;
      chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [viewModel?.conversationHistory, viewModel?.isBusy]);

  function handleChatScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    isAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= AUTO_SCROLL_THRESHOLD_PX;
  }

  if (!viewModel) {
    return null;
  }

  const {
    requestState,
    conversationStreams,
    activeConversationStreamId,
    conversationHistory,
    savedKnowledgeSourceIds
  } = viewModel;

  // 進行表示はこの会話領域だけが担う（フロート側は guidanceProgressState が抑止する）。
  const thinkingPhase: ThinkingPhase | undefined = requestState === "preparing_guidance"
    ? "preparing"
    : requestState === "requesting_guidance"
      ? "generating"
      : undefined;

  const openHintId = latestOpenHint(conversationHistory)?.id;
  const activeStream = conversationStreams.find((stream) => stream.id === activeConversationStreamId);

  return (
    <div className="s04-root">
      <PageHeader
        title={activeStream?.title ?? "新しい相談"}
        back={{ title: "相談ホームへ戻る", ariaLabel: "相談ホームへ戻る", onClick: () => send({ type: "navigate", screen: "main" }) }}
        navIcons={[
          { icon: "history", title: "会話履歴", onClick: () => send({ type: "navigate", screen: "history" }) },
          { icon: "book", title: "ナレッジ", onClick: () => send({ type: "navigate", screen: "knowledge" }) },
          { icon: "settings", title: "設定", onClick: () => send({ type: "navigate", screen: "settings" }) },
          { icon: "add_comment", title: "新しい相談", onClick: () => send({ type: "navigate", screen: "main" }) },
        ]}
      />

      <div ref={chatRef} className="s04-chat" onScroll={handleChatScroll}>
        {conversationHistory.length === 0 && (
          <div className="s04-empty">
            <img src={window.__ICON_URI__} alt="NaviCom" className="s04-empty-icon" />
            <div className="s04-empty-title">ここから会話が始まります</div>
            <div className="s04-empty-desc">
              質問と回答はここに保存されます。次のAI入力には要件と入力予算内の会話メモリを引き継ぎます
            </div>
          </div>
        )}

        {conversationHistory.map((entry) => (
          <ChatBubble
            key={entry.id}
            entry={entry}
            alreadySaved={savedKnowledgeSourceIds.includes(entry.id)}
            isSavingKnowledge={requestState === "saving_knowledge"}
            isFeedbackDisabled={requestState !== "idle"}
            isOpenHint={entry.id === openHintId}
            canAsk={viewModel.canAskForGuidance}
            onSave={(id) => send({ type: "saveKnowledge", id })}
            onRate={(id, rating) => send({ type: "rateAdvice", id, rating })}
          />
        ))}

        {thinkingPhase && <ThinkingIndicator phase={thinkingPhase} />}

        <div ref={chatBottomRef} />
      </div>

      <CurrentLearningSuggestion />
      <HintPrompt />

      <div className="s04-stateless-note">
        各質問では、その時点の作業文脈、入力内容、入力予算内の会話メモリをAIへ送信します。
      </div>

      <ChatInputComposer resetKey={activeConversationStreamId} />
    </div>
  );
}
function ChatBubble(
  {
    entry,
    alreadySaved,
    isSavingKnowledge,
    isFeedbackDisabled,
    isOpenHint,
    canAsk,
    onSave,
    onRate
  }: {
    entry: ConversationEntry;
    alreadySaved: boolean;
    isSavingKnowledge: boolean;
    isFeedbackDisabled: boolean;
    isOpenHint: boolean;
    canAsk: boolean;
    onSave: (id: string) => void;
    onRate: (id: string, rating: FeedbackRating) => void;
  }
) {
  const isUser = entry.role === "user";
  const label = isUser ? "あなた" : entry.kind === "always" ? automaticGuidanceLabel(entry.focus) : "NaviCom";
  const selectedText = entry.basedOn?.selectedTextPreview;
  const isSelectionRequest = isUser && entry.kind === "context" && Boolean(selectedText);
  const slashCommandLabel = entry.slashCommand
    ? `/${entry.slashCommand}${entry.slashCommandScope === "deep" ? " deep" : ""}${entry.hint ? ` ${entry.hint.stage}/${HINT_STAGE_COUNT}` : ""}`
    : undefined;
  const depthLabel = entry.assistanceDepth === "high" ? "推論強度: 高" : entry.assistanceDepth === "low" ? "推論強度: 低" : undefined;
  const modelLabel = !isUser ? entry.modelLabel : undefined;
  const responseMetadata = !isUser ? entry.responseMetadata : undefined;
  const modelDetails = [
    modelLabel,
    responseMetadata?.referenceSearchCount ? `資料検索: ${responseMetadata.referenceSearchCount}回` : undefined,
    responseMetadata?.finishReasons?.length
      ? `終了理由: ${responseMetadata.finishReasons.join(" → ")}`
      : undefined,
    responseMetadata?.requestIds?.length
      ? `リクエストID: ${responseMetadata.requestIds.join(", ")}`
      : undefined,
    responseMetadata && responseMetadata.providerRequestCount > responseMetadata.attemptCount
      ? `通信試行: ${responseMetadata.providerRequestCount}回`
      : undefined
  ].filter((value): value is string => Boolean(value)).join("\n");

  return (
    <div className={`s04-bubble-wrap ${isUser ? "user" : "assistant"}`}>
      <div className="s04-bubble-meta">
        {isUser ? (
          <span className="material-symbols-outlined s04-bubble-icon">person</span>
        ) : (
          <img src={window.__ICON_URI__} alt="NaviCom" className="s04-bubble-icon s04-bubble-logo" />
        )}
        <span className="s04-bubble-role">{label}</span>
        {slashCommandLabel && <span className="s04-meta-pill command">{slashCommandLabel}</span>}
        {depthLabel && !isUser && <span className="s04-meta-pill depth">{depthLabel}</span>}
        {modelLabel && <span className="s04-meta-pill model" title={modelDetails}>{modelLabel}</span>}
        {entry.routeReason && <span className="s04-meta-pill" title={entry.routeReason}>{entry.routeReason}</span>}
        <span className="s04-bubble-time">{formatTime(entry.createdAt)}</span>
      </div>

      <div className={`s04-bubble ${isUser ? "user" : "assistant"}`}>
        {isSelectionRequest ? (
          <>
            <SelectionReference selectedText={selectedText} />
            {entry.text.trim() && entry.text !== "この選択範囲を相談" && (
              <div className="s04-bubble-text s04-selection-question">{entry.text}</div>
            )}
          </>
        ) : (
          <div className="s04-bubble-text">
            {isUser ? entry.text : <MarkdownText text={entry.text} />}
          </div>
        )}
      </div>

      {!isUser && entry.hint && (
        <HintActions entryId={entry.id} hint={entry.hint} open={isOpenHint} disabled={isFeedbackDisabled} canAsk={canAsk} />
      )}

      {!isUser && (
        <ResponseActions
          text={entry.text}
          referencedFiles={entry.requestPlan?.targetFiles}
          referenceDocuments={entry.requestPlan?.referenceDocuments}
          tokenUsage={(entry.providerId === "lmStudio" || entry.providerId === "ollama") ? undefined : entry.tokenUsage}
          regenerated={Boolean(responseMetadata && responseMetadata.attemptCount > 1)}
          alreadySaved={alreadySaved}
          isSavingKnowledge={isSavingKnowledge}
          isFeedbackDisabled={isFeedbackDisabled}
          feedback={entry.feedback}
          onRate={(rating) => onRate(entry.id, rating)}
          onSave={() => onSave(entry.id)}
        />
      )}
    </div>
  );
}

function MarkdownText({ text }: { text: string }) {
  const { send, viewModel } = useApp();
  const blocks = parseMarkdownBlocks(text);
  const renderInline = (value: string) => renderInlineMarkdown(value, (path, line) => {
    send({ type: "openReferencedFile", path, line });
  });

  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "heading":
            return (
              <div key={index} className="s04-md-heading">
                {renderInline(block.text)}
              </div>
            );
          case "bullet":
          case "ordered": {
            const ListTag = block.type === "ordered" ? "ol" : "ul";
            return (
              <ListTag key={index} className="s04-md-list">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item)}</li>
                ))}
              </ListTag>
            );
          }
          case "code":
            if (isMermaidBlock(block)) {
              return (
                <MermaidDiagram
                  key={index}
                  code={block.text}
                  onRetry={viewModel?.canAskForGuidance && !viewModel.isBusy
                    ? () => send({ type: "ask", text: "/flow" })
                    : undefined}
                />
              );
            }
            return (
              <pre key={index} className="s04-md-code">
                <code>{block.text}</code>
              </pre>
            );
          case "paragraph":
          default:
            return (
              <p key={index} className="s04-md-paragraph">
                {renderInline(block.text)}
              </p>
            );
        }
      })}
    </>
  );
}

function isMermaidBlock(block: Extract<MarkdownBlock, { type: "code" }>): boolean {
  if (block.lang === "mermaid") {
    return true;
  }

  // 言語タグなしのフェンスでも、先頭行が Mermaid のダイアグラム宣言なら描画を試みる
  if (block.lang) {
    return false;
  }

  const firstLine = block.text.trimStart().split("\n")[0]?.trim() ?? "";
  return /^(flowchart|graph)\s/.test(firstLine) || /^(sequenceDiagram|classDiagram|stateDiagram)/.test(firstLine);
}

function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let paragraph: string[] = [];
  let listItems: string[] = [];
  let listType: "bullet" | "ordered" | undefined;
  let codeLines: string[] = [];
  let codeLang: string | undefined;
  let inCode = false;

  function flushParagraph() {
    if (paragraph.length === 0) {
      return;
    }

    blocks.push({ type: "paragraph", text: paragraph.join(" ").trim() });
    paragraph = [];
  }

  function flushList() {
    if (listItems.length === 0 || !listType) {
      return;
    }

    blocks.push({ type: listType, items: listItems });
    listItems = [];
    listType = undefined;
  }

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      if (inCode) {
        blocks.push({ type: "code", text: codeLines.join("\n"), lang: codeLang });
        codeLines = [];
        codeLang = undefined;
        inCode = false;
      } else {
        flushParagraph();
        flushList();
        codeLang = trimmed.slice(3).trim().toLowerCase() || undefined;
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      flushList();
      blocks.push({ type: "heading", text: headingMatch[2].trim() });
      continue;
    }

    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      if (listType && listType !== "bullet") {
        flushList();
      }
      listType = "bullet";
      listItems.push(bulletMatch[1].trim());
      continue;
    }

    const orderedMatch = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (orderedMatch) {
      flushParagraph();
      if (listType && listType !== "ordered") {
        flushList();
      }
      listType = "ordered";
      listItems.push(orderedMatch[1].trim());
      continue;
    }

    flushList();
    paragraph.push(trimmed);
  }

  if (inCode) {
    blocks.push({ type: "code", text: codeLines.join("\n"), lang: codeLang });
  }

  flushParagraph();
  flushList();

  return blocks.length > 0 ? blocks : [{ type: "paragraph", text }];
}

function renderInlineMarkdown(
  text: string,
  onOpenFile: (path: string, line?: number) => void
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${match.index}-${token.length}`;
    if (token.startsWith("`")) {
      const value = token.slice(1, -1);
      const fileReference = parseWorkspaceFileReference(value);
      nodes.push(fileReference ? (
        <button
          key={key}
          type="button"
          className="s04-md-inline-code s04-md-file-reference"
          title={`${fileReference.path}${fileReference.line ? `:${fileReference.line}` : ""} を開く`}
          onClick={() => onOpenFile(fileReference.path, fileReference.line)}
        >
          {value}
        </button>
      ) : (
        <code key={key} className="s04-md-inline-code">{value}</code>
      ));
    } else {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

const WORKSPACE_FILE_EXTENSIONS = new Set([
  "c", "cc", "cpp", "cs", "css", "dart", "go", "h", "hpp", "html", "java", "js", "jsx",
  "json", "kt", "kts", "md", "php", "ps1", "py", "rb", "rs", "scss", "sh", "sql", "svelte",
  "swift", "toml", "ts", "tsx", "vue", "xml", "yaml", "yml"
]);

function parseWorkspaceFileReference(value: string): { path: string; line?: number } | undefined {
  const match = /^(.+?\.([a-zA-Z0-9]+))(?::(\d+))?$/.exec(value.trim());
  if (!match || /^https?:\/\//i.test(match[1]) || !WORKSPACE_FILE_EXTENSIONS.has(match[2].toLowerCase())) {
    return undefined;
  }
  const line = match[3] ? Number(match[3]) : undefined;
  return {
    path: match[1].replaceAll("\\", "/"),
    line: line && Number.isSafeInteger(line) && line > 0 ? line : undefined
  };
}

function SelectionReference({ selectedText }: { selectedText?: string }) {
  if (!selectedText) {
    return null;
  }

  return (
    <div className="s04-selection-reference" title={selectedText}>
      <span className="s04-selection-reference-label">選択範囲:</span>
      <span className="s04-selection-reference-text">{getSelectionLabel(selectedText)}</span>
    </div>
  );
}

function ResponseActions(
  {
    text,
    referencedFiles,
    referenceDocuments,
    tokenUsage,
    regenerated,
    alreadySaved,
    isSavingKnowledge,
    isFeedbackDisabled,
    feedback,
    onRate,
    onSave
  }: {
    text: string;
    referencedFiles?: RequestPlanSnapshot["targetFiles"];
    referenceDocuments?: RequestPlanSnapshot["referenceDocuments"];
    tokenUsage?: TokenUsage;
    regenerated: boolean;
    alreadySaved: boolean;
    isSavingKnowledge: boolean;
    isFeedbackDisabled: boolean;
    feedback?: FeedbackRating;
    onRate: (rating: FeedbackRating) => void;
    onSave: () => void;
  }
) {
  const recordedCostUsd = tokenUsage?.costUsd;

  const [pendingSave, setPendingSave] = useState(false);
  const [copied, setCopied] = useState(false);
  const saveDisabled = alreadySaved || pendingSave || isSavingKnowledge;

  useEffect(() => {
    if (!isSavingKnowledge && !alreadySaved) {
      setPendingSave(false);
    }
  }, [alreadySaved, isSavingKnowledge]);

  function handleSave() {
    if (saveDisabled) {
      return;
    }

    setPendingSave(true);
    onSave();
  }

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="s04-response-actions">
      <div className="s04-response-info">
          {tokenUsage && (
          <span
            className="s04-response-usage"
            title={`入力 ${tokenUsage.inputTokens} / 出力 ${tokenUsage.outputTokens} トークン${recordedCostUsd !== undefined ? ` · 記録料金 ${formatCostUsd(recordedCostUsd)}` : ""}`}
          >
            約{formatTokenCount(tokenUsage.inputTokens + tokenUsage.outputTokens)}トークン
            {recordedCostUsd !== undefined && (
              <>（応答時点の記録料金 {formatCostUsd(recordedCostUsd)}、確定請求額ではありません）</>
            )}
          </span>
          )}
          {regenerated && (
            <span className="s04-response-regenerated" title="出力形式を満たさなかったため、回答を自動で1回再生成しました">
              回答を自動再生成済み
            </span>
          )}
        <ReferencedFilesBadge files={referencedFiles} documents={referenceDocuments} />
      </div>
      <div className="s04-response-tools-row">

        <button
          className={`s04-response-action ${feedback === "good" ? "active feedback-good" : ""}`}
          title={isFeedbackDisabled ? "処理完了後に評価できます" : feedback ? "評価を変更" : "Good"}
          disabled={isFeedbackDisabled}
          onClick={() => onRate("good")}
          aria-label="この回答をGoodと評価"
          aria-pressed={feedback === "good"}
        >
          <span className="material-symbols-outlined">thumb_up</span>
        </button>

        <button
          className={`s04-response-action ${feedback === "bad" ? "active feedback-bad" : ""}`}
          title={isFeedbackDisabled ? "処理完了後に評価できます" : feedback ? "評価を変更" : "Bad"}
          disabled={isFeedbackDisabled}
          onClick={() => onRate("bad")}
          aria-label="この回答をBadと評価"
          aria-pressed={feedback === "bad"}
        >
          <span className="material-symbols-outlined">thumb_down</span>
        </button>

        <button
          className={`s04-response-action ${alreadySaved ? "active" : ""}`}
          title={
            alreadySaved
              ? "ナレッジに保存しました"
              : pendingSave || isSavingKnowledge
                ? "ナレッジに整理しています"
                : "ナレッジとして保存"
          }
          disabled={saveDisabled}
          onClick={handleSave}
          aria-label={alreadySaved ? "ナレッジに保存済み" : "ナレッジとして保存"}
          aria-pressed={alreadySaved}
        >
          <span className="material-symbols-outlined">
            {alreadySaved ? "bookmark_added" : pendingSave ? "hourglass_empty" : "bookmark_add"}
          </span>
        </button>

        <button
          className={`s04-response-action ${copied ? "active" : ""}`}
          title={copied ? "コピーしました" : "内容をコピー"}
          onClick={() => void handleCopy()}
          aria-label={copied ? "内容をコピーしました" : "内容をコピー"}
        >
          <span className="material-symbols-outlined">{copied ? "done" : "content_copy"}</span>
        </button>
      </div>
    </div>
  );
}


const THINKING_PHASE_TEXT: Record<ThinkingPhase, { label: string; ariaLabel: string }> = {
  preparing: { label: "送信準備中", ariaLabel: "NaviComが送信の準備をしています" },
  generating: { label: "回答を生成しています", ariaLabel: "NaviComが回答を生成しています" }
};

function ThinkingIndicator({ phase }: { phase: ThinkingPhase }) {
  const { label, ariaLabel } = THINKING_PHASE_TEXT[phase];
  return (
    <div className="s04-bubble-wrap assistant" role="status" aria-live="polite" aria-label={ariaLabel}>
      <div className="s04-bubble-meta">
        <img src={window.__ICON_URI__} alt="NaviCom" className="s04-bubble-icon s04-bubble-logo" />
        <span className="s04-bubble-role">NaviCom</span>
      </div>
      <div className="s04-bubble assistant">
        <div className="s04-thinking">
          <span className="s04-thinking-dots" aria-hidden="true">
            <span className="s04-thinking-dot" />
            <span className="s04-thinking-dot" />
            <span className="s04-thinking-dot" />
          </span>
          <span>{label}</span>
        </div>
      </div>
    </div>
  );
}
