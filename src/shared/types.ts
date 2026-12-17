import type { ReferenceContextView, ReferenceExcerpt, ReferenceProvenance } from "./referenceContext";
import type { LearningProfile } from "./learningProfile";
import type { HintProgress } from "./hintSession";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "consent_pending"
  | "connected"
  | "restricted"
  | "unavailable";

export type AiProviderId = "copilot" | "lmStudio" | "orcaRouter" | "ollama";

export interface AutomaticRoutingSettings {
  mode: "manual" | "automatic";
  allowedProviderIds: AiProviderId[];
  preferredProviderId?: AiProviderId;
  thresholdPercent: number;
  dailyProviderTokenSoftLimits: Partial<Record<AiProviderId, number>>;
  dailyCloudTokenSoftLimit: number;
  orcaDailyCostSoftLimit: number;
  compressionStrategy: "automatic" | "localPreferred" | "cloudOnly";
  localHelperProviderId?: "ollama" | "lmStudio";
}

export type RoutingTaskPurpose = "learning" | "explanation" | "implementation" | "review" | "riskAssessment" | "summarization";
export type RoutingComplexity = "low" | "medium" | "high";
export type RoutingScope = "selection" | "singleFile" | "multiFile" | "project";
export type RoutingLearningStatus = "manual" | "learning" | "readySingleProvider" | "active";

export interface RoutingTaskProfile {
  purpose: RoutingTaskPurpose;
  complexity: RoutingComplexity;
  scope: RoutingScope;
  confidence: number;
  reasons: string[];
}

export interface RoutingLearningViewData {
  status: RoutingLearningStatus;
  successfulResponseCount: number;
  threshold: number;
  eligibleProviderCount: number;
  reason: string;
}

export interface ConversationRoutingPreference {
  mode?: AutomaticRoutingSettings["mode"];
  providerId?: AiProviderId;
}

export interface RoutingProviderConnectionStatus {
  providerId: AiProviderId;
  state: "connecting" | "connected" | "failed";
  revision: number;
}

export interface TestedProviderModel {
  providerId: AiProviderId;
  modelId: string;
  modelLabel: string;
}

export type AdviceMode = "manual" | "always";

export type AssistanceDepth = "low" | "high";

// SlashCommand の実体は skills.ts のレジストリ（SKILLS）から導出される。
// 互換のためここから再エクスポートする。コマンドの追加は skills.ts のみで完結する。
import type { SlashCommand } from "./skills";
export type { SlashCommand };

export type SlashCommandScope = "standard" | "deep";

export type ProjectContextScope = "project-lite" | "project" | "deep";

export type AdviceTriggerReason = "text_edit" | "selection_change" | "editor_change" | "diagnostics_change" | "stuck_reevaluation";

export type AutomaticGuidanceFocus = "continue" | "review" | "explain" | "overview" | "none";

export interface AutomaticTriggerSignal {
  reason: AdviceTriggerReason;
  occurredAt: number;
  /** ローカルの再判定予約用。通常の操作には付けない */
  topicKey?: string;
}

export interface AutomaticEditObservation {
  lineStart: number;
  lineEnd: number;
  changedLineCount: number;
  insertedCharCount: number;
  deletedCharCount: number;
  cursorDistanceLines?: number;
  beforePreview?: string;
  afterPreview?: string;
}

export interface AutomaticDiagnosticsObservation {
  added: DiagnosticSummary[];
  resolvedCount: number;
  remainingCount: number;
}

export interface AutomaticGuidanceObservation {
  triggerReasons: AdviceTriggerReason[];
  idleDurationMs: number;
  cursor?: { line: number; column: number };
  cursorExcerpt?: string;
  selectionPresent: boolean;
  selectionLineCount?: number;
  lastEdit?: AutomaticEditObservation;
  diagnostics?: AutomaticDiagnosticsObservation;
  previousFocus?: AutomaticGuidanceFocus;
  overviewAlreadyShown?: boolean;
  struggle?: {
    level: "likely";
    signals: string[];
    topic: { kind: "diagnostic" | "region"; lineStart: number; lineEnd: number; code?: string };
    durationSec: number;
  };
}

export type NavigatorScreen =
  | "onboarding"
  | "main"
  | "history"
  | "conversation"
  | "feedback_form"
  | "error"
  | "advice_detail"
  | "knowledge"
  | "knowledge_detail"
  | "settings";

export type RequestState =
  | "idle"
  | "managing_context"
  | "connecting"
  | "preparing_guidance"
  | "requesting_guidance"
  | "compacting_memory"
  | "saving_knowledge"
  | "saving_feedback";

export type DiagnosticSeverityLabel = "Error" | "Warning" | "Information" | "Hint";

export type GuidanceKind = "manual" | "context" | "always";

export type ConversationRole = "user" | "assistant";

export type FeedbackRating = "good" | "bad";

export type GoodFeedbackReason =
  | "concise"
  | "concrete"
  | "well_structured"
  | "right_depth"
  | "comparison_helpful"
  | "guided_thinking"
  | "other";

export type BadFeedbackReason =
  | "too_long"
  | "off_topic"
  | "gives_answer"
  | "comparison_unhelpful"
  | "too_vague"
  | "other";

export type FeedbackReason = GoodFeedbackReason | BadFeedbackReason;

export interface AdviceFeedbackInput {
  conversationEntryId: string;
  rating: FeedbackRating;
  reasons: FeedbackReason[];
  comment?: string;
}

export interface FeedbackTendencySummary {
  goodPatterns: string[];
  badAvoidPatterns: string[];
}

export type ContextCategoryKey =
  | "automaticObservation"
  | "activeFile"
  | "selection"
  | "diagnostics"
  | "recentEdits"
  | "relatedSymbols"
  | "workspaceTree"
  | "referencedFiles"
  | "projectSummary"
  | "knowledge"
  | "feedback"
  | "additionalContext"
  | "referenceDocuments"
  | "learningProfile"
  | "conversationHistory";

export interface DiagnosticSummary {
  severity: DiagnosticSeverityLabel;
  message: string;
  source?: string;
  line: number;
}

export interface NavigatorContextPreview {
  activeFilePath?: string;
  selectedTextPreview?: string;
  diagnosticsSummary: DiagnosticSummary[];
}

export type ReferencedFileReason =
  | "open"
  | "diagnostic"
  | "recentEdit"
  | "sameDirectory"
  | "workspace";

export interface ReferencedFileContext {
  path: string;
  languageId?: string;
  reason: ReferencedFileReason;
  excerpt?: string;
  diagnosticsSummary: DiagnosticSummary[];
  recentEditsSummary: string[];
  score: number;
}

export interface WorkspaceTreeContext {
  rootPath: string;
  treeText: string;
  truncated: boolean;
}

export interface ProjectContextSummary {
  scope: ProjectContextScope;
  openFiles: string[];
  diagnosticsSummary: string[];
  recentEditsSummary: string[];
  todoSummary: string[];
  manifestSummary: string[];
  docsSummary: string[];
}

export interface GuidanceContext {
  referenceDocuments?: ReferenceExcerpt[];
  /** Local-only excerpts kept out of this destination. Never carries text. */
  withheldReferenceDocuments?: ReferenceProvenance[];
  referenceRevision?: number;
  activeFilePath?: string;
  activeFileLanguage?: string;
  activeFileExcerpt?: string;
  selectedText?: string;
  workspaceTree?: WorkspaceTreeContext;
  referencedFiles: ReferencedFileContext[];
  diagnosticsSummary: DiagnosticSummary[];
  recentEditsSummary: string[];
  relatedSymbols: string[];
  projectSummary?: ProjectContextSummary;
  additionalContext?: string;
}

export interface NavigatorSettings {
  routing?: AutomaticRoutingSettings;
  providerId: AiProviderId;
  defaultMode: AdviceMode;
  defaultAssistanceDepth: AssistanceDepth;
  copilotModelId?: string;
  lmStudioBaseUrl: string;
  lmStudioModelKey?: string;
  ollamaBaseUrl?: string;
  ollamaModelKey?: string;
  orcaRouterModelId?: string;
  requestIntervalMs: number;
  idleDelayMs: number;
  dailyTokenLimit: number;
  // ユーザーが外せない保護パターン。実体は services/protectedGlobs にあり書き換えない。
  protectedExcludedGlobs: readonly string[];
  excludedGlobs: string[];
}

export interface CopilotModelOption {
  id: string;
  label: string;
  tokenLimitText: string;
}

export interface LmStudioModelOption {
  key: string;
  label: string;
}

export interface OrcaRouterModelOption {
  id: string;
  label: string;
  provider: string;
  contextLength?: number;
  maxCompletionTokens?: number;
  isRouter?: boolean;
  availabilityWarning?: string;
  billingCategory?: "free" | "metered" | "unknown";
}

export type LmStudioServerState =
  | "checking"
  | "stopped"
  | "starting"
  | "running"
  | "statusMismatch"
  | "portMismatch"
  | "stopping"
  | "authRequired"
  | "cliUnavailable"
  | "portConflict"
  | "error";

export interface LmStudioServerViewData {
  state: LmStudioServerState;
  port?: number;
  configuredPort?: number;
  message?: string;
  canStart: boolean;
  canStop: boolean;
}

export interface UsageTodayViewData {
  date: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  recordedCostText?: string;
  tokenLimitExceeded: boolean;
}

export interface RequestPlanCategory {
  key: ContextCategoryKey;
  label: string;
  description: string;
  enabled: boolean;
  included: boolean;
  note?: string;
}

export interface RequestPlanFile {
  path: string;
  sizeText: string;
  included: boolean;
  excludedReason?: string;
}

export interface RequestPlanSnapshot {
  referenceSourceIds?: string[];
  /** Sticky provenance: derived answers and summaries remain local-only. */
  referenceLocalOnly?: boolean;
  referenceDocuments?: ReferenceProvenance[];
  kind: GuidanceKind;
  assistanceDepth?: AssistanceDepth;
  slashCommand?: SlashCommand;
  slashCommandScope?: SlashCommandScope;
  categories: RequestPlanCategory[];
  targetFiles: RequestPlanFile[];
  excludedGlobs: string[];
  estimatedSizeText: string;
}

export interface GuidanceCard {
  focus?: AutomaticGuidanceFocus;
  id: string;
  requestedAt: string;
  mode: AdviceMode;
  assistanceDepth: AssistanceDepth;
  slashCommand?: SlashCommand;
  slashCommandScope?: SlashCommandScope;
  providerId?: AiProviderId;
  modelId?: string;
  modelLabel?: string;
  text: string;
  basedOn: NavigatorContextPreview;
  requestPlan: RequestPlanSnapshot;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

export interface ProviderResponseMetadata {
  referenceSearchCount?: number;
  attemptCount: number;
  providerRequestCount: number;
  requestIds?: string[];
  resolvedModelIds?: string[];
  finishReasons?: string[];
  formatNormalized?: boolean;
}

export interface ConversationEntry {
  transmissionClass?: "localOnly" | "cloudAllowed" | "excluded";
  routeReason?: string;
  routingTaskPurpose?: RoutingTaskPurpose;
  focus?: AutomaticGuidanceFocus;
  id: string;
  role: ConversationRole;
  text: string;
  createdAt: string;
  kind: GuidanceKind;
  basedOn?: NavigatorContextPreview;
  mode?: AdviceMode;
  assistanceDepth?: AssistanceDepth;
  slashCommand?: SlashCommand;
  slashCommandScope?: SlashCommandScope;
  providerId?: AiProviderId;
  modelId?: string;
  modelLabel?: string;
  requestPlan?: RequestPlanSnapshot;
  tokenUsage?: TokenUsage;
  responseMetadata?: ProviderResponseMetadata;
  feedback?: FeedbackRating;
  /** /hint の段階（docs/23-staged-hints.md） */
  hint?: HintProgress;
}

export interface ConversationStreamListItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview?: string;
  additionalContext?: string;
}

export interface NavigatorStatusMessage {
  /** Identifies request notifications without matching their displayed text. */
  scope?: "guidance";
  /** Identifies one occurrence, so the same text announced again is shown again. */
  revision?: number;
  kind: "info" | "warning" | "error";
  text: string;
  action?: "openConnectionSettings";
}

export interface AutoAdviceState {
  enabled: boolean;
  paused: boolean;
  waitingForIdle: boolean;
  idleRemainingMs: number;
  cooldownRemainingMs: number;
  pendingTriggerReason?: AdviceTriggerReason;
  lastAdviceAt?: string;
}

export interface KnowledgeListItem {
  localOnly?: boolean;
  id: string;
  title: string;
  summary: string;
  providerId?: AiProviderId;
  modelId?: string;
  modelLabel?: string;
  updatedAt: string;
  reviewRequired?: boolean;
}

export interface KnowledgeDetailViewData extends KnowledgeListItem {
  /** verifiedLocal: このPC上のローカルLLMだけで再利用 / unknown: 添付資料の送信許可を確認できない旧データ */
  referenceRestriction?: "verifiedLocal" | "unknown";
  body: string;
  createdAt: string;
  sourceConversation?: ConversationStreamListItem;
  sourceConversationDeleted?: boolean;
}

export interface NavigatorSessionState {
  guidanceCompletedStreamId?: string;
  guidanceCompleted?: boolean;
  guidanceCompletionRevision?: number;
  screen: NavigatorScreen;
  screenHistory: NavigatorScreen[];
  connectionState: ConnectionState;
  requestState: RequestState;
  mode: AdviceMode;
  assistanceDepth: AssistanceDepth;
  autoAdvice: AutoAdviceState;
  statusMessage?: NavigatorStatusMessage;
  contextPreview: NavigatorContextPreview;
  latestGuidance?: GuidanceCard;
  conversationStreams: ConversationStreamListItem[];
  activeConversationStreamId?: string;
  conversationHistory: ConversationEntry[];
  selectedConversationId?: string;
  pendingFeedbackEntryId?: string;
  pendingFeedbackRating?: FeedbackRating;
  knowledgeQuery: string;
  selectedKnowledgeId?: string;
  activeAdditionalContext?: string;
  pendingAdditionalContext?: string;
}

export interface NavigatorViewModel {
  providerIsVerifiedLocal?: boolean;
  referenceContext?: ReferenceContextView;
  guidanceCompletedStreamId?: string;
  guidanceCompleted?: boolean;
  guidanceCompletionRevision?: number;
  conversationRoutingPreference?: ConversationRoutingPreference;
  routingLearning?: RoutingLearningViewData;
  testedProviderIds?: AiProviderId[];
  testedProviderModels?: TestedProviderModel[];
  routingProviderConnection?: RoutingProviderConnectionStatus;
  screen: NavigatorScreen;
  connectionState: ConnectionState;
  requestState: RequestState;
  mode: AdviceMode;
  assistanceDepth: AssistanceDepth;
  canConnect: boolean;
  canAskForGuidance: boolean;
  canSwitchMode: boolean;
  canSwitchAssistanceDepth: boolean;
  isBusy: boolean;
  autoAdvice: AutoAdviceState;
  usageToday: UsageTodayViewData;
  providerId: AiProviderId;
  modelLabel?: string;
  copilotModelOptions: CopilotModelOption[];
  lmStudioModelOptions: LmStudioModelOption[];
  ollamaModelOptions?: LmStudioModelOption[];
  ollamaModelsBaseUrl?: string;
  providerEndpoint?: string;
  ollamaStatus?: string;
  orcaRouterModelOptions: OrcaRouterModelOption[];
  orcaRouterApiKeyConfigured: boolean;
  lmStudioServer: LmStudioServerViewData;
  settingsRevision: number;
  statusMessage?: NavigatorStatusMessage;
  contextPreview: NavigatorContextPreview;
  conversationStreams: ConversationStreamListItem[];
  activeConversationStreamId?: string;
  activeAdditionalContext?: string;
  conversationHistory: ConversationEntry[];
  pendingFeedbackEntryId?: string;
  pendingFeedbackRating?: FeedbackRating;
  pendingFeedbackHasComparison?: boolean;
  settings: NavigatorSettings;
  /** 学習プロファイル（globalState）。設定画面の「学習プロファイル」で編集する */
  learningProfile?: LearningProfile;
  learningHistory?: { reactions: number; resolved: number; totalDurationSec: number;
    /** 苦手分野（2回以上解決した診断コード。最大5件） */
    weakAreas: { code: string; count: number; averageDurationSec: number }[] };
  /** 回答の後に出す比較の提案（suggest モード）。提案元の文書を開いているときだけ設定される */
  /** kind が "consultation" のときは、つまずいたときの相談の提案（比較ではない） */
  learningSuggestion?: { id: string; label: string; canDismissConcept?: boolean; kind?: "comparison" | "consultation" };
  /** 段階的ヒントを始める前に、予想を書く欄。ここではまだAIを呼んでいない */
  hintDraft?: { id: string; question?: string; prediction?: string };
  knowledgeItems: KnowledgeListItem[];
  selectedKnowledge?: KnowledgeDetailViewData;
  savedKnowledgeSourceIds: string[];
  knowledgeQuery: string;
}
