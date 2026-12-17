import type { LearningComparison } from "../services/LearningHistory";
import { conversationDestination, newEntryTransmissionClass } from "../shared/conversationTransmission";
import * as vscode from "vscode";
import { guidanceContentDepth } from "../services/GuidanceDepthPolicy";
import { randomUUID } from "node:crypto";
import {
  ConversationMemoryCoordinator,
  type CommandMemoryCompactionResult,
  type MemoryCompactionTarget
} from "./coordinators/ConversationMemoryCoordinator";
import { normalizeRoutingSettings, PROVIDER_IDS, PROVIDER_LABELS, routingConnectionProviderIds } from "../shared/providerRouting";
import { ProviderRoutingCoordinator } from "./coordinators/ProviderRoutingCoordinator";
import { reconcileRequestPlan } from "../services/RequestPlanTransmission";
import { SessionStore } from "./SessionStore";
import { ContextCollector } from "../services/ContextCollector";
import { AdviceService, type ReferenceSearchPlanningResult } from "../services/AdviceService";
import { AdviceScheduler, type AutoAdviceTriggerEvent } from "../services/AdviceScheduler";
import type { AutomaticGuidanceObservation, AutomaticGuidanceFocus } from "../shared/types";
import { ConversationStore } from "../services/ConversationStore";
import { ConnectionService } from "../services/ConnectionService";
import { KnowledgeStore, RESTORE_KNOWLEDGE_BACKUP_COMMAND, type KnowledgeRecord, type ReferenceAccess } from "../services/KnowledgeStore";
import { FeedbackStore, type FeedbackTendencyScope } from "../services/FeedbackStore";
import { RequestPlanner, PreparedGuidanceRequest } from "../services/RequestPlanner";
import { SettingsService } from "../services/SettingsService";
import { SingleFlightGate } from "../services/SingleFlightGate";
import { UsageMeter } from "../services/UsageMeter";
import { ProviderEvaluationStore } from "../services/ProviderEvaluationStore";
import { deriveModelProfile } from "../services/ModelProfile";
import { LmStudioServerService } from "../services/LmStudioServerService";
import { LmStudioCoordinator } from "./coordinators/LmStudioCoordinator";
import { ConversationCoordinator } from "./coordinators/ConversationCoordinator";
import {
  NavigationCoordinator,
  resolveHomeScreen,
  resolveScreenAfterFailure,
  resolveScreenAfterSuccess,
  resolveSelectedConversationIdAfterSuccess
} from "./coordinators/NavigationCoordinator";
import { FeedbackCoordinator } from "./coordinators/FeedbackCoordinator";
import { KnowledgeCoordinator } from "./coordinators/KnowledgeCoordinator";
import { RequestPlanCoordinator } from "./coordinators/RequestPlanCoordinator";
import {
  ConnectionSettingsCoordinator,
  SettingsInput
} from "./coordinators/ConnectionSettingsCoordinator";
import {
  createAutomaticFingerprint,
  hasMeaningfulContext,
  normalizeAdditionalContext,
  parseSlashInput,
  resolveAdditionalContext,
  resolveEffectiveAssistanceDepth,
  resolveNextProjectScope,
  resolveUserEntryText,
  withAdditionalContext
} from "./GuidanceInput";
import { parseProviderCommand } from "../shared/providerCommands";
import { getSkill } from "../shared/skills";
import { hintEntryText, latestOpenHint, nextHintStage, type HintProgress } from "../shared/hintSession";
import { LearningProfileService } from "../services/LearningProfileService";
import { StuckDetectionCoordinator } from "./coordinators/StuckDetectionCoordinator";
import { LearningSupportCoordinator, interventionKey, type InterventionOutcome } from "./coordinators/LearningSupportCoordinator";
import type { StuckEvent, StuckTopicSnapshot } from "../services/StuckSignalTracker";
import {
  dismissedConceptKey,
  EMPTY_COMPARISON_EVIDENCE,
  recentlyShownKey,
  resolveComparisonRequest,
  checkSuggestionClick,
  resolveSuggestionBackground,
  mentionsLanguage,
  suggestionStillApplies,
  type ComparisonEvidence,
  type ComparisonResolution,
  type ComparisonSuggestionCandidate,
  type LearnerBackground
} from "../services/ComparisonPolicy";
import { DEFAULT_LEARNING_PROFILE, languageLabel, toLanguageFamily, type LanguageFamilyId, type LearningProfile } from "../shared/learningProfile";
import { findConcept } from "../shared/languageConcepts";
import type { AdditionalContextCoordinator } from "./coordinators/AdditionalContextCoordinator";
import { isVerifiedReferenceLocalModel, ReferenceContextError, splitReferencesForDestination, type ReferenceAction } from "../shared/referenceContext";
import { REFERENCE_SEARCH_LIMITS, type ReferenceSearchRequest } from "../services/ReferenceRetrieval";
import {
  AdviceMode,
  AiProviderId,
  AssistanceDepth,
  ConversationEntry,
  GuidanceCard,
  GuidanceKind,
  GuidanceContext,
  NavigatorScreen,
  NavigatorSessionState,
  NavigatorSettings,
  NavigatorViewModel,
  ProviderResponseMetadata,
  SlashCommand,
  SlashCommandScope,
  UsageTodayViewData,
  FeedbackRating,
  FeedbackReason
} from "../shared/types";

const SUPPRESS_DUPLICATE_AUTO_ADVICE = true;

interface GuidanceExecutionOptions {
  learningTopicKey?: string;
  automaticTriggerEvent?: AutoAdviceTriggerEvent;
  automaticDocumentSnapshot?: string;
  automaticFilePath?: string;
  automaticObservation?: AutomaticGuidanceObservation;
  kind: GuidanceKind;
  userPrompt?: string;
  prepared?: PreparedGuidanceRequest;
  preview?: NavigatorSessionState["contextPreview"];
  additionalContext?: string;
  assistanceDepth?: AssistanceDepth;
  slashCommand?: SlashCommand;
  slashCommandScope?: SlashCommandScope;
  /** 比較を求めたとき・auto モードで比較が役立ちそうなときだけ設定する（ComparisonPolicy）。未設定なら学習プロファイルは送らない。 */
  learnerBackground?: LearnerBackground;
  /** suggest モードで、回答の後に出す比較チップの候補。判定した時点の文書に結び付ける */
  comparisonSuggestion?: BoundSuggestionCandidate;
  /** 段階的ヒント（slashCommand が hint のときだけ） */
  hint?: HintProgress;
}

/** /hint の予想を書く欄。送信するまではメモリ上だけに持ち、AIは呼ばない。 */
interface HintDraft {
  id: string;
  question?: string;
  prediction?: string;
  /** 欄を開いたときに編集していた文書 */
  documentUri?: string;
  /** つまずき検知の「相談する」から開いたときの論題 */
  topicKey?: string;
}

type BoundSuggestionCandidate = ComparisonSuggestionCandidate & { documentUri: string; documentVersion: number };

/** 回答の後に出す比較チップ。提案時の文書・言語・概念に固定し、クリック時に再検証する。 */
interface StoredLearningSuggestion {
  id: string;
  label: string;
  documentUri: string;
  documentVersion: number;
  languageId: LanguageFamilyId;
  conceptId: string;
  targetLanguageId?: LanguageFamilyId;
  sourceEntryId?: string;
  /** 提案の判定に使った質問（質問から出た候補を、文書が変わったときに再検証するため） */
  question?: string;
}

interface StoredStuckSuggestion {
  id: string;
  label: string;
  documentUri: string;
  topicKey: string;
  comparison?: ComparisonSuggestionCandidate;
}

function hasReferenceProvenance(entries: readonly ConversationEntry[]): boolean {
  return entries.some(entry => entry.requestPlan?.referenceSourceIds?.length || entry.requestPlan?.referenceDocuments?.length);
}

function struggleObservation(topic: StuckTopicSnapshot): NonNullable<AutomaticGuidanceObservation["struggle"]> {
  return {
    level: "likely",
    signals: topic.groups.map(group => ({ A: "persistent_error", B: "recurring_error", C: "edit_churn", D: "repeated_question", E: "idle_with_error", F: "prolonged_error" })[group]),
    topic: { kind: topic.kind, lineStart: (topic.lineStart ?? 0) + 1, lineEnd: (topic.lineEnd ?? topic.lineStart ?? 0) + 1, code: topic.code },
    durationSec: Math.round(topic.durationMs / 1000)
  };
}

type GuidanceExecutionOptionsFactory = () => Promise<GuidanceExecutionOptions | undefined>;

export class NavigatorController implements vscode.Disposable {
  private readonly conversationMemoryCoordinator: ConversationMemoryCoordinator;
  private readonly providerRoutingCoordinator: ProviderRoutingCoordinator;
  private readonly sessionStore: SessionStore;
  private readonly connectionSettingsCoordinator: ConnectionSettingsCoordinator;
  private readonly lmStudioCoordinator: LmStudioCoordinator;
  private readonly conversationCoordinator: ConversationCoordinator;
  private readonly navigationCoordinator: NavigationCoordinator;
  private unavailableSharedStores?: Set<string>;
  /** 進行中の相談で、共有データの排他を待つのをやめるため */
  private sharedRefreshAbort?: AbortController;
  /** 旧ナレッジの出典の補完が終わっていない（起動時に失敗した） */
  private knowledgeBackfillPending = false;
  /** バックアップ表示中の復元の案内を出したか。復元するか正本を読めるまで繰り返さない。 */
  private knowledgeRestoreOffered = false;
  private readonly feedbackCoordinator: FeedbackCoordinator;
  private readonly knowledgeCoordinator: KnowledgeCoordinator;
  private readonly requestPlanCoordinator: RequestPlanCoordinator;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly didChangeStateEmitter = new vscode.EventEmitter<void>();
  private pendingSelectionContext?: GuidanceContext;
  private pendingSelectionPreview?: NavigatorSessionState["contextPreview"];
  private lastAutomaticContextFingerprint?: string;
  private lastActiveDocumentKey?: string;
  private readonly automaticFingerprints = new Set<string>();
  private readonly automaticFocusByFile = new Map<string, AutomaticGuidanceFocus>();
  private readonly automaticOverviewByFile = new Map<string, string>();
  private activeGuidanceRequest?: {
    id: number;
    tokenSource: vscode.CancellationTokenSource;
  };
  private nextGuidanceRequestId = 1;
  // requestState がまだ "idle" のまま進む準備区間を含めて、助言リクエストを 1 本に絞る。
  private readonly guidanceRequestGate = new SingleFlightGate();
  private schedulerConfigurationKey?: string;
  private routingProviderConnection?: NavigatorViewModel["routingProviderConnection"];
  private routingProviderConnectionRevision = 0;
  private initialized = false;
  private lastReferenceRevision = -1;
  /** 比較を提示した時刻（`${学習中の言語}:${概念}:${言語}`）。同じ比較を30分は繰り返さない（セッション内のみ） */
  private readonly comparisonShownAt = new Map<string, number>();
  private learningSuggestion?: StoredLearningSuggestion;
  private hintDraft?: HintDraft;
  private composerTextActive = false;
  /** つまずき検知（Phase 3a）。判定と記録だけを行い、表示や介入は LearningSupportCoordinator が行う */
  private readonly stuckDetection?: StuckDetectionCoordinator;
  private readonly learningSupport?: LearningSupportCoordinator;
  private readonly learningResolutionIds = new Map<string, { id: string; at: number }>();
  private readonly learningStuckTopics = new Set<string>();
  private stuckSuggestion?: StoredStuckSuggestion;
  /** Last stop reason shown for automatic guidance; repeated triggers do not re-announce it. */
  private lastAutomaticStopNotice?: string;
  private lastGuidanceNotice?: { revision: number; text: string };

  public readonly onDidChangeState = this.didChangeStateEmitter.event;

  public constructor(
    private readonly contextCollector: ContextCollector,
    private readonly connectionService: ConnectionService,
    private readonly adviceService: AdviceService,
    private readonly adviceScheduler: AdviceScheduler,
    private readonly requestPlanner: RequestPlanner,
    private readonly settingsService: SettingsService,
    lmStudioServerService: LmStudioServerService,
    private readonly conversationStore: ConversationStore,
    private readonly knowledgeStore: KnowledgeStore,
    private readonly feedbackStore: FeedbackStore,
    private readonly providerEvaluationStore: ProviderEvaluationStore,
    private readonly usageMeter: UsageMeter,
    private readonly diagnostic: (entry: Record<string, unknown>) => void = () => {},
    private readonly referenceContext?: AdditionalContextCoordinator,
    private readonly learningProfileService?: LearningProfileService
  ) {
    this.sessionStore = new SessionStore(this.createInitialState());
    this.stuckDetection = new StuckDetectionCoordinator({
      isEnabled: () => Boolean(this.learningProfileService) && this.getLearningProfile().stuckDetectionEnabled,
      isExcluded: (filePath) => this.isComparisonFileExcluded(filePath),
      log: (entry) => this.diagnostic(entry),
      onEvent: event => this.recordStuckHistoryEvent(event),
      onAssessment: (topics, knownKeys) => this.learningSupport?.update(topics, knownKeys)
    });
    this.learningSupport = new LearningSupportCoordinator({
      runtime: () => {
        const state = this.sessionStore.getState(), profile = this.getLearningProfile(), settings = this.settingsService.getSettings();
        return {
          enabled: profile.stuckDetectionEnabled && profile.stuckInterventionEnabled && vscode.workspace.isTrusted,
          mode: state.mode, connected: state.connectionState === "connected", requestIdle: state.requestState === "idle",
          composerActive: this.adviceScheduler.isComposerActive(), paused: this.adviceScheduler.getState().paused,
          focused: vscode.window.state?.focused ?? true, documentKey: vscode.window.activeTextEditor?.document.uri.toString(),
          editorIdleMs: this.stuckDetection?.idleDuration() ?? 0,
          idleDelayMs: settings.idleDelayMs, requestIntervalMs: settings.requestIntervalMs
        };
      },
      requestReevaluation: topic => this.adviceScheduler.requestReevaluation(interventionKey(topic)),
      cancelReevaluation: key => this.adviceScheduler.cancelReevaluation(key),
      showSuggestion: topic => {
        this.stuckSuggestion = topic ? this.createStuckSuggestion(topic) : undefined;
        this.didChangeStateEmitter.fire();
      },
      log: entry => this.writeDiagnostic(entry)
    });
    this.providerRoutingCoordinator = new ProviderRoutingCoordinator(
      this.connectionService, this.usageMeter, conversationStore, this.providerEvaluationStore, this.diagnostic
    );
    this.conversationMemoryCoordinator = new ConversationMemoryCoordinator(
      this.connectionService, conversationStore, this.usageMeter, this.diagnostic
    );
    this.requestPlanCoordinator = new RequestPlanCoordinator(
      this.settingsService,
      {
        patchSession: (partial) => this.patchSession(partial),
        getModelProfile: () => deriveModelProfile(this.connectionService.getConnectedModel()?.profileSource),
        getProviderId: () => this.connectionService.getProviderId(),
        getPromptExtras: (context, plan, userPrompt) => ({
          conversationMemory: plan.kind === "always" || this.sessionStore.getState().screen === "main" ? undefined : this.conversationMemoryCoordinator.preview(
            this.settingsService.getSettings(), this.protectReferenceHistory(this.sessionStore.getState().conversationHistory), this.sessionStore.getState().activeConversationStreamId),
          knowledgeItems: this.findReusableKnowledge(context),
          feedbackTendency: plan.kind === "always" ? undefined : this.currentFeedbackTendency({
            kind: plan.kind, assistanceDepth: plan.assistanceDepth, slashCommand: plan.slashCommand
          }),
          learnerBackground: this.resolveComparison(plan.kind, plan.slashCommand, userPrompt, context.activeFileLanguage).background
        })
      }
    );
    this.connectionSettingsCoordinator = new ConnectionSettingsCoordinator(
      this.connectionService,
      this.settingsService,
      this.adviceScheduler,
      {
        getState: () => this.sessionStore.getState(),
        patchSession: (partial) => this.patchSession(partial),
        collectContextPreview: () => this.rememberSelectionContext(this.contextCollector.collectPreview()),
        notifyStateChanged: () => this.didChangeStateEmitter.fire()
      }
    );
    this.lmStudioCoordinator = new LmStudioCoordinator(
      this.connectionService,
      lmStudioServerService,
      this.settingsService,
      {
        getState: () => this.sessionStore.getState(),
        patchSession: (partial) => this.patchSession(partial),
        notifyStateChanged: () => this.didChangeStateEmitter.fire(),
        saveSettings: (settings) => this.connectionSettingsCoordinator.saveSettingsWithRevision(settings),
        buildConnectionStatus: (providerId, state) =>
          this.connectionSettingsCoordinator.buildConnectionStatusMessageForProvider(providerId, state)
      }
    );
    this.conversationCoordinator = new ConversationCoordinator(
      this.conversationStore,
      this.feedbackStore,
      {
        getState: () => this.sessionStore.getState(),
        patchSession: (partial) => this.patchSession(partial),
        resolveHomeScreen: () => resolveHomeScreen(this.sessionStore.getState().connectionState),
        resetAutomaticFingerprint: () => {
          this.lastAutomaticContextFingerprint = undefined;
          this.automaticFingerprints.clear();
          this.automaticFocusByFile.clear();
          this.automaticOverviewByFile.clear();
        },
        createGuidanceCard: (entry) => this.createGuidanceCard(entry),
        getGuidanceAdditionalContext: (state) => this.getGuidanceAdditionalContext(state),
        getContextSources: streamId => streamId && this.referenceContext?.conversationId !== streamId
          ? this.conversationStore.getContextSources(streamId) : this.referenceContext?.sources() ?? [],
        activateContextSources: (sources, streamId) => this.referenceContext?.activate(sources, streamId)
      }
    );
    this.navigationCoordinator = new NavigationCoordinator({
      getState: () => this.sessionStore.getState(),
      patchSession: (partial) => this.patchSession(partial),
      onSettingsOpened: () => { void this.lmStudioCoordinator.refreshServerStatus(false); }
    });
    this.feedbackCoordinator = new FeedbackCoordinator(
      this.feedbackStore,
      {
        getState: () => this.sessionStore.getState(),
        patchSession: (partial) => this.patchSession(partial),
        pushFeedbackForm: () => this.navigationCoordinator.pushScreen("feedback_form"),
        navigateBack: () => this.navigationCoordinator.navigateBack(),
        createGuidanceCard: (entry) => this.createGuidanceCard(entry),
        persistConversation: () => this.conversationCoordinator.persist(),
        onFeedbackSaved: async (entry, rating, reasons) => {
          if (this.getLearningProfile().learningHistoryEnabled) {
            await this.saveLearningHistory(() => this.feedbackStore.learningHistory?.rateAnswer(entry.id, rating, reasons.includes(rating === "good" ? "comparison_helpful" : "comparison_unhelpful")));
          }
          try { await this.providerRoutingCoordinator.recordFeedback(entry, rating); }
          catch (error) { this.diagnostic({ event: "provider_evaluation_persistence_failed", operation: "feedback",
            errorName: error instanceof Error ? error.name : "unknown" }); }
        }
      }
    );
    this.knowledgeCoordinator = new KnowledgeCoordinator(
      this.knowledgeStore,
      this.conversationStore,
      this.connectionService,
      this.adviceService,
      {
        getState: () => this.sessionStore.getState(),
        prepareHistory: (entries, streamId) => this.prepareReferenceHistory(entries, streamId),
        getConfirmedHistory: (entries, streamId) => this.protectReferenceHistory(entries, streamId, true),
        patchSession: (partial) => this.patchSession(partial),
        getCurrentModelLabel: () => this.connectionSettingsCoordinator.getCurrentModelLabel(),
        getGuidanceContext: (entryId) => this.conversationCoordinator.getGuidanceContext(entryId),
        getReferenceRestriction: record => this.getKnowledgeRestriction(record)
      }
    );

    this.disposables.push(
      this.sessionStore,
      this.adviceScheduler,
      this.conversationStore,
      this.knowledgeStore,
      this.feedbackStore,
      this.providerEvaluationStore,
      this.didChangeStateEmitter,
      this.sessionStore.onDidChangeState(() => {
        this.didChangeStateEmitter.fire();
      }),
      this.adviceScheduler.onDidChangeState(() => {
        this.learningSupport?.refresh();
        this.didChangeStateEmitter.fire();
      }),
      this.adviceScheduler.onDidDropReevaluation(key => this.learningSupport?.dropped(key)),
      this.adviceScheduler.onDidTriggerAdvice((event) => {
        void this.handleAutomaticGuidance(event);
      })
    );
  }

  public async initialize(): Promise<void> {
    await this.conversationStore.initialize();
    await this.knowledgeStore.initialize();
    this.offerKnowledgeBackupRestore();
    await this.feedbackStore.initialize();
    await this.providerEvaluationStore.initialize();
    await this.conversationCoordinator.restore();
    if (this.referenceContext) {
      // 旧ナレッジの出典の補完。失敗しても起動は止めず、次回の起動で補完する。
      // 補完できなかった間は、出典の分からない旧ナレッジを再利用しない（参照資料の送信制限を迂回しないため）。
      this.knowledgeBackfillPending = true;
      await this.knowledgeStore.backfillReferenceSources(adviceId => {
        const stream = this.conversationStore.findStreamByEntryId(adviceId);
        const entry = stream ? this.conversationStore.get(stream.id)?.entries.find(entry => entry.id === adviceId) : undefined;
        return { ids: entry?.requestPlan?.referenceSourceIds ?? entry?.requestPlan?.referenceDocuments?.map(doc => doc.sourceId) ?? [],
          access: stream ? this.resolveStreamReferenceAccess(stream.id) : "unknown" };
      }).then(() => { this.knowledgeBackfillPending = false; },
        error => this.writeDiagnostic({ event: "knowledge_backfill_failed", errorName: error instanceof Error ? error.name : "unknown" }));
    }

    const settings = this.settingsService.getSettings();
    this.contextCollector.primeDocuments(vscode.workspace.textDocuments);
    this.lastActiveDocumentKey = vscode.window.activeTextEditor?.document.uri.toString();

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
          this.contextCollector.primeDocument(editor.document);
          this.stuckDetection?.noteSelection(editor.document);
        }
        this.refreshContextPreview();
        if (!editor) return;
        // このイベントはフォーカスが戻っただけでも発火する。ウェブビューやターミナルから
        // エディタへ戻っただけで助言を動かさないよう、対象が実際に変わったときだけ扱う。
        const activeDocumentKey = editor.document.uri.toString();
        if (activeDocumentKey === this.lastActiveDocumentKey) return;
        this.lastActiveDocumentKey = activeDocumentKey;
        this.adviceScheduler.handleActivity("editor_change");
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        this.contextCollector.primeDocument(document);
        this.stuckDetection?.noteDiagnostics([document.uri]);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.stuckDetection?.releaseDocument(document.uri);
        this.automaticFocusByFile.delete(document.uri.fsPath);
        this.automaticOverviewByFile.delete(document.uri.fsPath);
        this.contextCollector.releaseDocument(document.uri);
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.stuckDetection?.noteSelection(event.textEditor.document);
        this.refreshContextPreview();
        if (event.selections.some((selection) => !selection.isEmpty)) {
          this.adviceScheduler.handleActivity("selection_change");
        } else {
          this.adviceScheduler.handleCursorActivity();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        // Saving/dirty-state notifications can have no actual content changes.
        if (event.contentChanges.length === 0) return;
        this.contextCollector.captureDocumentChange(event);
        this.stuckDetection?.noteTextChange(event);

        if (this.isActiveDocument(event.document.uri)) {
          if (!this.adviceScheduler.getTriggerSnapshot().signals.length) this.contextCollector.resetAutomaticDiagnosticsBaseline();
          this.refreshContextPreview();
          this.adviceScheduler.handleActivity("text_edit");
        }
      }),
      vscode.languages.onDidChangeDiagnostics((event) => {
        this.stuckDetection?.noteDiagnostics(event.uris);
        if (!this.hasActiveDocumentDiagnosticChange(event.uris)) return;
        this.refreshContextPreview();
        // 同じ内容の再発行では助言を動かさない。ユーザーが何も触らなくても起きるため。
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        if (activeUri && this.contextCollector.hasDiagnosticsContentChanged(activeUri)) {
          this.adviceScheduler.handleActivity("diagnostics_change");
        }
      }),
      vscode.workspace.onDidRenameFiles(() => this.stuckDetection?.noteBulkChange()),
      vscode.lm.onDidChangeChatModels(() => {
        void this.connectionSettingsCoordinator.refreshCopilotModelOptions();
      })
    );

    this.initialized = true;
    this.referenceContext?.initialize();
    this.patchSession({
      screen: resolveHomeScreen(this.connectionService.getState()),
      mode: settings.defaultMode,
      assistanceDepth: settings.defaultAssistanceDepth
    });
    this.referenceContext?.activate([]);
    this.refreshContextPreview();
    void this.connectionSettingsCoordinator.refreshCopilotModelOptions();
    if (vscode.window.activeTextEditor) this.stuckDetection?.noteSelection(vscode.window.activeTextEditor.document);
    this.stuckDetection?.noteDiagnostics(vscode.workspace.textDocuments.map(document => document.uri));
  }

  public getViewModel(): NavigatorViewModel {
    const state = this.sessionStore.getState();
    const settings = this.settingsService.getSettings();
    const testedProviderModels = this.connectionService.getTestedModels?.(settings) ?? [];

    return {
      screen: state.screen,
      connectionState: state.connectionState,
      requestState: state.requestState,
      mode: state.mode,
      assistanceDepth: state.assistanceDepth,
      canConnect: state.requestState === "idle",
      canAskForGuidance: state.requestState === "idle" && (state.connectionState === "connected" ||
        (settings.routing?.mode !== "manual" && Boolean(settings.routing) &&
          testedProviderModels.some(model => routingConnectionProviderIds(settings.routing!).includes(model.providerId)))),
      canSwitchMode: state.connectionState === "connected" && state.requestState === "idle",
      canSwitchAssistanceDepth: state.requestState === "idle",
      isBusy: state.requestState !== "idle",
      autoAdvice: this.adviceScheduler.getState(),
      usageToday: this.buildUsageToday(settings),
      providerId: this.connectionService.getProviderId(),
      modelLabel: this.connectionSettingsCoordinator.getCurrentModelLabel(),
      copilotModelOptions: this.connectionService.getModelOptions(),
      lmStudioModelOptions: this.connectionService.getLmStudioModelOptions(),
      ollamaModelOptions: this.connectionService.getOllamaModelOptions(),
      ollamaModelsBaseUrl: this.connectionService.getOllamaModelsBaseUrl(),
      ollamaStatus: this.connectionService.getOllamaStatus(),
      providerEndpoint: this.connectionService.getConnectedModel()?.endpoint,
      providerIsVerifiedLocal: isVerifiedReferenceLocalModel(this.connectionService.getConnectedModel()),
      orcaRouterModelOptions: this.connectionService.getOrcaRouterModelOptions(),
      orcaRouterApiKeyConfigured: this.connectionService.isOrcaRouterApiKeyConfigured(),
      lmStudioServer: this.lmStudioCoordinator.getViewData(state.requestState),
      settingsRevision: this.connectionSettingsCoordinator.revision,
      testedProviderIds: testedProviderModels.map(model => model.providerId),
      testedProviderModels: testedProviderModels.map(model => ({
        providerId: model.providerId,
        modelId: model.modelId,
        modelLabel: model.modelLabel
      })),
      routingProviderConnection: this.routingProviderConnection,
      conversationRoutingPreference: this.providerRoutingCoordinator.preference(state.activeConversationStreamId),
      routingLearning: this.providerRoutingCoordinator.learningView(settings),
      statusMessage: state.statusMessage,
      guidanceCompletionRevision: state.guidanceCompletionRevision,
      guidanceCompleted: state.guidanceCompleted,
      guidanceCompletedStreamId: state.guidanceCompletedStreamId,
      contextPreview: state.contextPreview,
      conversationStreams: state.conversationStreams,
      activeConversationStreamId: state.activeConversationStreamId,
      activeAdditionalContext: this.getVisibleAdditionalContext(state),
      referenceContext: this.referenceContext?.view(),
      conversationHistory: state.conversationHistory,
      pendingFeedbackEntryId: state.pendingFeedbackEntryId,
      pendingFeedbackRating: state.pendingFeedbackRating,
      pendingFeedbackHasComparison: Boolean(state.pendingFeedbackEntryId &&
        this.feedbackStore.learningHistory?.hasComparisonAnswer?.(state.pendingFeedbackEntryId)),
      settings,
      learningProfile: this.getLearningProfile(),
      learningHistory: this.feedbackStore.learningHistory
        ? { ...this.feedbackStore.learningHistory.summary(), weakAreas: this.feedbackStore.learningHistory.weakAreas() } : undefined,
      learningSuggestion: this.getVisibleLearningSuggestion(),
      hintDraft: this.hintDraft && { id: this.hintDraft.id, question: this.hintDraft.question, prediction: this.hintDraft.prediction },
      knowledgeItems: this.initialized ? this.knowledgeCoordinator.buildItems(state) : [],
      selectedKnowledge: this.initialized ? this.knowledgeCoordinator.buildSelected(state) : undefined,
      savedKnowledgeSourceIds: this.initialized ? this.knowledgeStore.listSourceAdviceIds() : [],
      knowledgeQuery: state.knowledgeQuery
    };
  }

  public async connectCopilot(providerId?: AiProviderId): Promise<void> {
    const initialState = this.sessionStore.getState();
    const initialSettings = this.settingsService.getSettings();
    const restoreAutomaticRouting = initialState.screen === "onboarding" || (
      initialState.screen === "settings" &&
      initialState.screenHistory.at(-1) === "onboarding" &&
      providerId !== undefined &&
      initialSettings.providerId === providerId
    );
    await this.connectionSettingsCoordinator.connect(providerId);
    const selectedProviderConnected = providerId !== undefined &&
      this.connectionService.getState() === "connected" &&
      this.connectionService.getProviderId() === providerId;
    if (!selectedProviderConnected) return;

    const state = this.sessionStore.getState();
    if (state.activeConversationStreamId) {
      this.providerRoutingCoordinator.applyExplicitSelection(state.activeConversationStreamId, providerId);
    }

    let settings = this.settingsService.getSettings();
    let routing = normalizeRoutingSettings(settings.routing);
    if (routing.mode === "automatic" && !routing.allowedProviderIds.includes(providerId)) {
      routing = { ...routing, allowedProviderIds: [...routing.allowedProviderIds, providerId] };
      settings = await this.connectionSettingsCoordinator.saveSettingsWithRevision({ ...settings, routing });
    }
    if (!restoreAutomaticRouting) return;
    if (routing.mode === "automatic" && routing.preferredProviderId !== providerId) {
      routing = { ...routing, preferredProviderId: providerId };
      settings = await this.connectionSettingsCoordinator.saveSettingsWithRevision({ ...settings, routing });
    }
    if (routing.mode === "automatic" && routing.allowedProviderIds.length > 0) {
      await this.synchronizeRoutingProviders();
    }
  }

  public async testRoutingProvider(providerId: AiProviderId): Promise<void> {
    if (this.sessionStore.getState().requestState !== "idle") return;
    const settings = this.settingsService.getSettings();
    const previous = this.connectionService.getProviderId();
    const revision = ++this.routingProviderConnectionRevision;
    this.routingProviderConnection = { providerId, state: "connecting", revision };
    this.patchSession({
      requestState: "connecting",
      statusMessage: { kind: "info", text: `${PROVIDER_LABELS[providerId]}への接続を開始します。` }
    });
    try {
      const result = await this.connectionService.connectAndActivate({ ...settings, providerId }, true);
      this.connectionService.activateTestedProvider(previous, settings);
      this.routingProviderConnection = { providerId, state: result.activated ? "connected" : "failed", revision };
      this.patchSession({ connectionState: this.connectionService.getState(), statusMessage: {
        kind: result.activated ? "info" : "warning",
        text: result.activated
          ? `${PROVIDER_LABELS[providerId]}に接続しました。自動切り替え候補に追加します。`
          : `${PROVIDER_LABELS[providerId]}への接続に失敗しました。接続設定を確認してください。`
      } });
    } catch (error) {
      this.routingProviderConnection = { providerId, state: "failed", revision };
      this.patchSession({ statusMessage: {
        kind: "error",
        text: `${PROVIDER_LABELS[providerId]}への接続に失敗しました。接続設定を確認してください。`
      } });
      throw error;
    } finally { this.patchSession({ requestState: "idle" }); }
  }

  public async setRoutingPin(providerId?: AiProviderId): Promise<void> {
    const state = this.sessionStore.getState();
    if (state.requestState !== "idle" || !state.activeConversationStreamId) return;
    await this.providerRoutingCoordinator.pin(state.activeConversationStreamId, providerId);
    this.patchSession({ statusMessage: { kind: "info", text: providerId ? `${PROVIDER_LABELS[providerId]}にこの相談を固定しました。` : "この相談の自動選択に戻しました。" } });
  }

  public async setConversationRouting(mode?: NonNullable<NavigatorSettings["routing"]>["mode"], providerId?: AiProviderId): Promise<void> {
    const state = this.sessionStore.getState();
    if (state.requestState !== "idle" || !state.activeConversationStreamId) return;
    if (providerId) this.providerRoutingCoordinator.selectOnce(state.activeConversationStreamId, providerId);
    else await this.providerRoutingCoordinator.setPreference(state.activeConversationStreamId, { mode });
    this.patchSession({ statusMessage: { kind: "info", text: providerId ? "次の送信だけ指定した接続先を使用します。" : "この相談の切り替え方式を更新しました。" } });
  }

  public async compactActiveConversation(
    target: MemoryCompactionTarget,
    cancellation?: vscode.CancellationToken
  ): Promise<CommandMemoryCompactionResult> {
    const state = this.sessionStore.getState();
    if (state.requestState !== "idle") {
      return { status: "unavailable", reason: "別の処理が完了してから、もう一度実行してください。" };
    }
    if (!state.activeConversationStreamId || state.conversationHistory.length === 0) {
      return { status: "unavailable", reason: "圧縮する会話をNaviComで開いてください。" };
    }

    const targetLabel = target === "local" ? "ローカルLLM" : "ローカルLLMなし";
    this.patchSession({
      requestState: "compacting_memory",
      statusMessage: { kind: "info", text: `${targetLabel}でコンテキスト圧縮を開始します。` }
    });
    const refreshAbort = new AbortController();
    const cancelListener = cancellation?.onCancellationRequested(() => refreshAbort.abort());
    try {
      const history = await this.prepareReferenceHistory(state.conversationHistory, state.activeConversationStreamId, refreshAbort.signal);
      if (cancellation?.isCancellationRequested) {
        const reason = "コンテキスト圧縮を中止しました。";
        this.patchSession({ statusMessage: { kind: "info", text: reason } });
        return { status: "skipped", reason };
      }
      const result = await this.conversationMemoryCoordinator.compactNow(
        this.settingsService.getSettings(),
        history,
        state.activeConversationStreamId,
        target,
        cancellation
      );
      const kind = result.status === "saved" ? "info" : result.status === "failed" || result.status === "blocked" ? "error" : "warning";
      this.patchSession({ statusMessage: { kind, text: result.reason } });
      return result;
    } finally {
      cancelListener?.dispose();
      if (this.sessionStore.getState().requestState === "compacting_memory") {
        this.patchSession({ requestState: "idle" });
      }
    }
  }

  public async openReferencedFile(displayPath: string, line?: number): Promise<void> {
    await this.requestPlanCoordinator.openReferencedFile(displayPath, line);
  }

  public async createConversationStream(): Promise<void> {
    this.learningSuggestion = undefined;
    this.closeHintDraft();
    await this.conversationCoordinator.createStream();
  }

  public async selectConversationStream(streamId: string): Promise<void> {
    this.learningSuggestion = undefined;
    this.closeHintDraft();
    await this.conversationCoordinator.selectStream(streamId);
  }

  public async deleteConversationStream(streamId: string): Promise<void> {
    this.learningSuggestion = undefined;
    this.closeHintDraft();
    await this.conversationCoordinator.deleteStream(streamId);
    this.providerRoutingCoordinator.forget(streamId);
  }

  public async deleteAllConversationStreams(): Promise<void> {
    this.learningSuggestion = undefined;
    this.closeHintDraft();
    await this.conversationCoordinator.deleteAllStreams();
    this.providerRoutingCoordinator.forget();
  }

  public async askForGuidance(userPrompt?: string, kind?: GuidanceKind, additionalContext?: string): Promise<void> {
    const providerCommand = parseProviderCommand(userPrompt);
    if (providerCommand) {
      await this.connectCopilot(providerCommand);
      return;
    }

    const parsed = parseSlashInput(userPrompt);
    if (this.beginHintDraft(parsed)) return;
    // 比較の要否は送信前に決める。案内（未登録の言語など）は LLM を呼ばずに表示して終える。
    const comparison = this.resolveComparison(kind ?? "manual", parsed.slashCommand, parsed.userPrompt,
      vscode.window?.activeTextEditor?.document.languageId, true);
    if (comparison.notice) {
      this.patchGuidanceSession({ statusMessage: { kind: "info", text: comparison.notice } });
      return;
    }
    const comparedPrompt = comparison.userPrompt;
    if (!parsed.slashCommand) this.stuckDetection?.noteQuestion(parsed.userPrompt);
    const guidanceKind = kind ?? (comparedPrompt ? "manual" : "context");
    if (guidanceKind === "context") {
      await this.executeGuidanceRequest(async () => {
        const options = await this.buildCurrentContextGuidanceOptions(
          comparedPrompt,
          true,
          additionalContext,
          parsed.slashCommand,
          parsed.slashCommandScope
        );
        return { ...options, learnerBackground: comparison.background, comparisonSuggestion: comparison.suggestion };
      });
      return;
    }

    await this.executeGuidanceRequest({
      kind: guidanceKind,
      learnerBackground: comparison.background,
      comparisonSuggestion: comparison.suggestion,
      userPrompt: comparedPrompt,
      additionalContext: additionalContext !== undefined
        ? additionalContext
        : resolveAdditionalContext(undefined, this.getStreamAdditionalContext(this.sessionStore.getState())),
      slashCommand: parsed.slashCommand,
      slashCommandScope: parsed.slashCommandScope
    });
  }

  public async askForGuidanceWithCurrentContext(userPrompt: string, additionalContext?: string): Promise<void> {
    const providerCommand = parseProviderCommand(userPrompt);
    if (providerCommand) {
      await this.connectCopilot(providerCommand);
      return;
    }

    const parsed = parseSlashInput(userPrompt);
    if (this.beginHintDraft(parsed)) return;
    const comparison = this.resolveComparison("manual", parsed.slashCommand, parsed.userPrompt,
      vscode.window?.activeTextEditor?.document.languageId, true);
    if (comparison.notice) {
      this.patchGuidanceSession({ statusMessage: { kind: "info", text: comparison.notice } });
      return;
    }
    if (!parsed.slashCommand) this.stuckDetection?.noteQuestion(parsed.userPrompt);
    await this.executeGuidanceRequest(async () => {
      const options = await this.buildCurrentContextGuidanceOptions(
        comparison.userPrompt,
        false,
        additionalContext,
        parsed.slashCommand,
        parsed.slashCommandScope
      );
      return { ...options, learnerBackground: comparison.background, comparisonSuggestion: comparison.suggestion };
    });
  }

  /** /hint は、AIを呼ぶ前に予想を書く欄を開く。ほかの相談を始めたら、開いていた欄は閉じる。 */
  private beginHintDraft(parsed: { slashCommand?: SlashCommand; userPrompt?: string }): boolean {
    if (parsed.slashCommand !== "hint") {
      this.closeHintDraft();
      return false;
    }
    if (this.sessionStore.getState().requestState !== "idle") {
      this.patchGuidanceSession({ statusMessage: { kind: "info", text: "別の助言を処理中です。完了してからもう一度送信してください。" } });
      return true;
    }
    this.openHintDraft({ question: parsed.userPrompt, documentUri: vscode.window?.activeTextEditor?.document.uri.toString() });
    return true;
  }

  private openHintDraft(draft: Omit<HintDraft, "id">): void {
    this.closeHintDraft();
    this.hintDraft = { id: randomUUID(), ...draft };
    this.syncComposerActivity();
    this.patchSession({ statusMessage: undefined });
  }

  /** 送信せずに閉じる。つまずきの相談から開いていれば、その論題の提案は却下として扱う。 */
  private closeHintDraft(): void {
    const draft = this.hintDraft;
    if (!draft) return;
    this.clearHintDraft();
    if (draft.topicKey) this.learningSupport?.dismiss(draft.topicKey);
  }

  private clearHintDraft(): void {
    this.hintDraft = undefined;
    this.syncComposerActivity();
    this.patchSession({});
  }

  public cancelHint(id: string): void {
    if (this.hintDraft?.id === id) this.closeHintDraft();
  }

  /** 段階1のヒントを生成する。失敗・中断したときは、書いた予想を残して欄を開いたままにする。 */
  public async startHint(id: string, prediction?: string): Promise<void> {
    const draft = this.hintDraft;
    if (!draft || draft.id !== id || this.sessionStore.getState().requestState !== "idle") return;
    draft.prediction = prediction?.trim() || undefined;
    const { topicKey } = draft;
    if (draft.documentUri && vscode.window?.activeTextEditor?.document.uri.toString() !== draft.documentUri) {
      try {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.parse(draft.documentUri)));
      } catch {
        this.patchGuidanceSession({ statusMessage: { kind: "warning", text: "ヒントの対象のファイルを開けませんでした。" } });
        return;
      }
      // 開いている間の二重クリックや、別の操作で閉じられた場合
      if (this.hintDraft !== draft || this.sessionStore.getState().requestState !== "idle") return;
    }
    if (topicKey) {
      // 予想を書いている間に自力で直していれば、AIを呼ばずに終える。スコアの減衰だけでは止めない。
      this.stuckDetection?.refreshAssessments();
      if (!this.activeLearningTopic(topicKey)) {
        this.closeHintDraft();
        this.patchGuidanceSession({ statusMessage: { kind: "info", text: "エラーが解消したか、相談の対象が見つからなくなったため、ヒントを生成しませんでした。" } });
        return;
      }
      this.learningSupport?.begin(topicKey);
    }
    let outcome: InterventionOutcome = "skipped";
    try {
      const result = await this.requestHint(
        { sessionId: randomUUID(), stage: 1, question: draft.question, prediction: draft.prediction },
        () => { if (this.hintDraft === draft) this.clearHintDraft(); }, topicKey
      );
      outcome = result.outcome ?? (result.ok ? "advice" : "skipped");
    } finally { if (topicKey) this.learningSupport?.finish(topicKey, outcome); }
  }

  /** 「もう少しヒント」。最初の質問と対象ファイルを引き継ぎ、現在のコードで次の段階を生成する。 */
  public async continueHint(entryId: string): Promise<void> {
    const state = this.sessionStore.getState();
    const entry = latestOpenHint(state.conversationHistory);
    if (state.requestState !== "idle" || !entry?.hint || entry.id !== entryId) return;
    const stage = nextHintStage(entry.hint.stage);
    if (!stage) return;
    const targetPath = entry.basedOn?.activeFilePath;
    if (targetPath && this.contextCollector.collectPreview().activeFilePath !== targetPath &&
      !await this.requestPlanCoordinator.openReferencedFile(targetPath)) return;
    this.closeHintDraft();
    const { sessionId, question, prediction } = entry.hint;
    await this.requestHint({ sessionId, stage, question, prediction });
  }

  /** 「自分で解けた」。どの段階で解けたかを会話に残す。 */
  public async solveHint(entryId: string): Promise<void> {
    const state = this.sessionStore.getState();
    const entry = latestOpenHint(state.conversationHistory);
    if (state.requestState !== "idle" || !entry?.hint || entry.id !== entryId) return;
    const hint = { ...entry.hint, solved: true };
    this.patchSession({ conversationHistory: state.conversationHistory.map(item => item.id === entryId ? { ...item, hint } : item) });
    try { await this.persistActiveConversationState(); }
    catch (error) {
      if (this.sessionStore.getState().activeConversationStreamId === state.activeConversationStreamId) {
        this.patchSession({ conversationHistory: state.conversationHistory });
      }
      throw error;
    }
  }

  private requestHint(hint: HintProgress, onSuccess?: () => void, topicKey?: string): Promise<{ ok: boolean; outcome?: InterventionOutcome }> {
    const snapshot = topicKey ? this.contextCollector.automaticDocumentSnapshot() : undefined;
    return this.executeGuidanceRequest(async () => ({
      ...await this.buildCurrentContextGuidanceOptions(hint.question, false, undefined, "hint", "standard"),
      hint,
      ...(topicKey ? { learningTopicKey: topicKey, automaticDocumentSnapshot: snapshot } : {})
    }), false, onSuccess);
  }

  private recordStuckHistoryEvent(event: StuckEvent): void {
    const key = JSON.stringify([event.documentKey, event.topicId]);
    for (const [oldKey, value] of this.learningResolutionIds) {
      if (Date.now() - value.at >= 3 * 60_000) this.learningResolutionIds.delete(oldKey);
    }
    if (event.type === "transition") {
      // 再発やスコアの減衰で Calm に戻ってから消えた場合も数えられるよう、つまずき判定に至った発生を覚える（メモリ上だけ）。
      if (event.to !== "Calm") {
        this.learningStuckTopics.add(key);
        if (this.learningStuckTopics.size > 1000) this.learningStuckTopics.delete(this.learningStuckTopics.values().next().value!);
      }
      return;
    }
    if (event.type === "resolved") {
      // 一度もつまずき判定（Watching 以上）に至らずに消えた診断は、つまずきの解決として数えない。
      const reached = event.lastState !== "Calm" || this.learningStuckTopics.has(key);
      if (!reached || !this.getLearningProfile().learningHistoryEnabled) return;
      const id = randomUUID();
      this.learningResolutionIds.set(key, { id, at: Date.now() });
      if (this.learningResolutionIds.size > 1000) this.learningResolutionIds.delete(this.learningResolutionIds.keys().next().value!);
      void this.saveLearningHistory(() => this.feedbackStore.learningHistory?.resolve(id, "diagnostic", event.code, event.durationMs));
    } else if (event.type === "reopened") {
      // 有効な間に保存した解決は、その後に履歴を無効にしても再発で取り消す（水増しを防ぐ）。
      const previous = this.learningResolutionIds.get(key);
      if (previous) void this.persistLearningHistory(() => this.feedbackStore.learningHistory?.reopen(previous.id));
      this.learningResolutionIds.delete(key);
    }
  }

  private async saveLearningHistory(task: () => Promise<void> | undefined): Promise<void> {
    if (!this.getLearningProfile().learningHistoryEnabled) return;
    await this.persistLearningHistory(task);
  }

  private async persistLearningHistory(task: () => Promise<void> | undefined): Promise<void> {
    try { await task(); this.didChangeStateEmitter.fire(); }
    catch { this.diagnostic({ event: "learning_history_persistence_failed" }); }
  }

  private recordComparisonReaction(id: string, candidate: { conceptId: string; languageId: string }, targetLanguage: string | undefined, reaction: "click" | "dismiss"): void {
    const target = toLanguageFamily(targetLanguage);
    if (!target) return;
    const key: LearningComparison = { target, concept: candidate.conceptId, language: candidate.languageId };
    void this.saveLearningHistory(() => this.feedbackStore.learningHistory?.recordReaction(`chip:${id}`, key, reaction));
  }

  public async clearLearningHistory(): Promise<void> {
    if (this.sessionStore.getState().requestState !== "idle") return;
    await this.feedbackStore.learningHistory?.clear();
    this.learningResolutionIds.clear();
    this.patchSession({ statusMessage: { kind: "info", text: "学習支援の履歴を削除しました。" } });
  }

  public getLearningProfile(): LearningProfile {
    return this.learningProfileService?.getProfile() ?? { ...DEFAULT_LEARNING_PROFILE, knownLanguages: [] };
  }

  public async saveLearningProfile(profile: unknown): Promise<void> {
    if (!this.learningProfileService) return;
    await this.learningProfileService.saveProfile(profile);
    this.stuckDetection?.refresh();
    this.learningSupport?.invalidateSuggestion();
    this.patchSession({ statusMessage: { kind: "info", text: "学習プロファイルを保存しました。" } });
  }

  /**
   * 比較の要否（ComparisonPolicy）を呼び出し元の形へまとめる。
   * notice があれば LLM を呼ばずに案内だけを出す。background があれば、そのリクエストでだけ学習プロファイルを送る。
   */
  private resolveComparison(
    kind: GuidanceKind,
    slashCommand: SlashCommand | undefined,
    userPrompt: string | undefined,
    activeLanguageId: string | undefined,
    record = false,
    topic?: StuckTopicSnapshot
  ): { background?: LearnerBackground; suggestion?: BoundSuggestionCandidate; notice?: string; userPrompt?: string } {
    const profile = this.getLearningProfile();
    // 未登録なら証拠も集めない（ほとんどのユーザーで余計な処理をしない）。
    const evidence = profile.knownLanguages.length ? this.collectComparisonEvidence(topic) : undefined;
    const resolution: ComparisonResolution = resolveComparisonRequest({
      profile, kind, slashCommand, userPrompt, activeLanguageId, evidence, recentlyShown: this.comparisonShownAt,
      comparisonIntervals: profile.learningHistoryEnabled && !this.unavailableSharedStores?.has("feedback") ? this.feedbackStore.learningHistory?.comparisonIntervals() : undefined
    });
    if (resolution.action === "notice") return { notice: resolution.message, userPrompt };
    if (resolution.action === "background") {
      if (record) this.diagnostic({ event: "learning_profile_comparison", source: resolution.background.source,
        language: resolution.background.compareLanguageId, target: resolution.background.targetLanguageId,
        concept: resolution.background.concept?.id });
      return { background: resolution.background, userPrompt: resolution.userPrompt };
    }
    if (resolution.action === "suggest") {
      // 回答が出るまでに別のファイルへ移っても、判定に使った文書へ結び付けておく。
      const document = vscode.window?.activeTextEditor?.document;
      return document
        ? { suggestion: { ...resolution.suggestion, documentUri: document.uri.toString(), documentVersion: document.version }, userPrompt: resolution.userPrompt }
        : { userPrompt: resolution.userPrompt };
    }
    return { userPrompt: resolution.userPrompt };
  }

  /** 比較の判定に使うローカルの証拠。送信対象から除外したファイルでは集めない。 */
  private collectComparisonEvidence(topic?: StuckTopicSnapshot): ComparisonEvidence {
    return this.contextCollector.collectComparisonEvidence?.((filePath) => this.isComparisonFileExcluded(filePath), topic?.lineStart)
      ?? EMPTY_COMPARISON_EVIDENCE;
  }

  /** 送信対象の判定と同じ除外規則（保護パターン・追加の除外パターン）。その時点の設定で判定する。 */
  private isComparisonFileExcluded(filePath: string): boolean {
    return this.requestPlanner.isFileExcluded?.(filePath, this.settingsService.getSettings()) ?? false;
  }

  /** 提案チップは、提案した文書を開いているときだけ表示する（別のファイルへ移ったら隠し、戻れば再表示する）。 */
  private getVisibleLearningSuggestion(): NavigatorViewModel["learningSuggestion"] {
    if (this.hintDraft) return undefined;
    const stuck = this.stuckSuggestion;
    const currentDocument = vscode.window?.activeTextEditor?.document;
    if (stuck && currentDocument?.uri.toString() === stuck.documentUri && !this.isComparisonFileExcluded(currentDocument.uri.fsPath)) {
      return { id: stuck.id, label: stuck.label, canDismissConcept: Boolean(stuck.comparison), kind: stuck.comparison ? "comparison" : "consultation" };
    }
    const suggestion = this.learningSuggestion;
    if (!suggestion) return undefined;
    const document = vscode.window?.activeTextEditor?.document;
    if (document?.uri.toString() !== suggestion.documentUri) return undefined;
    // 表示後に除外パターンへ追加されたファイルでは、チップを見せない（クリック時にも取り下げる）。
    return this.isComparisonFileExcluded(document.uri.fsPath) ? undefined : { id: suggestion.id, label: suggestion.label };
  }

  /**
   * 回答の後始末。比較を実際に提示した（回答が比較の言語名・別名に言及した。別の語の一部は除く）ときと、チップを出したときに、
   * 同じ比較を繰り返さないよう時刻を記録する。新しい回答が出たら、前のチップは消す。
   */
  private async completeComparison(options: GuidanceExecutionOptions, adviceText: string | undefined, entryId: string): Promise<void> {
    this.learningSuggestion = undefined;
    if (!adviceText) return;
    const now = Date.now();
    const background = options.learnerBackground;
    if (background?.concept && mentionsLanguage(adviceText, background.compareLanguageId)) {
      if (background.targetLanguageId) await this.saveLearningHistory(() => this.feedbackStore.learningHistory?.recordAnswer(entryId, {
        target: background.targetLanguageId!, concept: background.concept!.id, language: background.compareLanguageId
      }));
      this.comparisonShownAt.set(recentlyShownKey(background.targetLanguageId, background.concept.id, background.compareLanguageId), now);
    }
    const candidate = options.comparisonSuggestion;
    if (!candidate) return;
    const targetLanguageId = toLanguageFamily(vscode.workspace?.textDocuments?.find((item) => item.uri.toString() === candidate.documentUri)?.languageId)
      ?? options.learnerBackground?.targetLanguageId ?? toLanguageFamily(options.prepared?.context.activeFileLanguage);
    this.comparisonShownAt.set(recentlyShownKey(targetLanguageId, candidate.conceptId, candidate.languageId), now);
    this.learningSuggestion = {
      id: randomUUID(),
      label: candidate.label,
      documentUri: candidate.documentUri,
      documentVersion: candidate.documentVersion,
      languageId: candidate.languageId,
      conceptId: candidate.conceptId,
      targetLanguageId,
      sourceEntryId: entryId,
      ...(options.kind !== "always" && options.userPrompt ? { question: options.userPrompt } : {})
    };
    this.diagnostic({ event: "learning_profile_suggestion_shown", language: candidate.languageId, concept: candidate.conceptId, target: targetLanguageId });
  }

  /**
   * 提案チップのクリック（R8）。提案時の文書・言語・概念で、比較の説明を1回だけ生成する。
   * 別のファイルを開いていれば提案元を開き直し、開けなければ案内だけを出す。
   */
  private createStuckSuggestion(topic: StuckTopicSnapshot): StoredStuckSuggestion | undefined {
    const document = vscode.window.activeTextEditor?.document;
    if (!document || document.uri.toString() !== topic.documentKey || this.isComparisonFileExcluded(document.uri.fsPath)) return undefined;
    const comparison = this.resolveComparison("manual", undefined, undefined, document.languageId, false, topic).suggestion;
    return {
      id: randomUUID(), documentUri: topic.documentKey, topicKey: interventionKey(topic),
      label: comparison?.label ?? (topic.kind === "diagnostic" ? "このエラーについて相談する" : "この箇所について相談する"),
      comparison
    };
  }

  private currentLearningTopic(key: string): StuckTopicSnapshot | undefined {
    const topic = this.activeLearningTopic(key);
    return topic?.state === "Struggling" ? topic : undefined;
  }

  private activeLearningTopic(key: string): StuckTopicSnapshot | undefined {
    const document = vscode.window?.activeTextEditor?.document;
    if (!document || this.isComparisonFileExcluded(document.uri.fsPath)) return undefined;
    const topic = this.learningSupport?.getActiveTopic(key);
    return topic?.documentKey === document.uri.toString() ? topic : undefined;
  }

  private async acceptStuckSuggestion(suggestion: StoredStuckSuggestion): Promise<void> {
    if (this.sessionStore.getState().requestState !== "idle") return;
    let document = vscode.window.activeTextEditor?.document;
    if (document?.uri.toString() !== suggestion.documentUri) {
      try {
        document = await vscode.workspace.openTextDocument(vscode.Uri.parse(suggestion.documentUri));
        await vscode.window.showTextDocument(document);
      } catch { this.learningSupport?.dismiss(suggestion.topicKey); return; }
    }
    this.stuckDetection?.refreshAssessments();
    let topic = this.currentLearningTopic(suggestion.topicKey);
    if (!topic || !document) { this.learningSupport?.refresh(); return; }
    const line = Math.min(Math.max(0, topic.lineStart ?? 0), document.lineCount - 1);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(line, 0, line, 0) });
    this.stuckDetection?.refreshAssessments();
    topic = this.currentLearningTopic(suggestion.topicKey);
    if (!topic) return;
    if (suggestion.comparison && !suggestionStillApplies(document.languageId, this.collectComparisonEvidence(topic), suggestion.comparison.conceptId)) {
      this.learningSupport?.invalidateSuggestion();
      return;
    }
    const compare = suggestion.comparison && this.getLearningProfile().comparisonMode === "suggest"
      ? resolveSuggestionBackground(this.getLearningProfile(), suggestion.comparison, document.languageId) : undefined;
    if (compare?.action !== "background" || !suggestion.comparison) {
      // 比較の提案でなければ、/hint と同じ段階的ヒントにする。
      this.openHintDraft({
        question: topic.kind === "diagnostic" ? `L${line + 1}付近のエラーについて、解決に向けた着目点を教えてください` : `L${line + 1}付近のコードについて、次に確認する点を教えてください`,
        documentUri: suggestion.documentUri, topicKey: suggestion.topicKey
      });
      return;
    }
    if (!this.learningSupport?.begin(suggestion.topicKey)) return;
    const snapshot = this.contextCollector.automaticDocumentSnapshot();
    this.recordComparisonReaction(suggestion.id, suggestion.comparison, document.languageId, "click");
    const question = `${compare.background.compareLanguageLabel}と比べて、この箇所を説明してください`;
    let outcome: InterventionOutcome = "skipped";
    try {
      const result = await this.executeGuidanceRequest(async () => {
        const options = await this.buildCurrentContextGuidanceOptions(question, false, undefined, "compare", "standard");
        return { ...options, learnerBackground: compare.background, learningTopicKey: suggestion.topicKey, automaticDocumentSnapshot: snapshot };
      });
      // 処理中・接続の確認・送信前の停止は試行に数えない。通信エラーは result.outcome が "error" になる。
      outcome = result.outcome ?? (result.ok ? "advice" : "skipped");
    } finally { this.learningSupport?.finish(suggestion.topicKey, outcome); }
  }

  public async acceptLearningSuggestion(id: string): Promise<void> {
    if (this.stuckSuggestion?.id === id) { await this.acceptStuckSuggestion(this.stuckSuggestion); return; }
    const suggestion = this.learningSuggestion;
    if (!suggestion || suggestion.id !== id) return;
    if (this.sessionStore.getState().requestState !== "idle") return;
    let document = vscode.window.activeTextEditor?.document;
    if (document?.uri.toString() !== suggestion.documentUri) {
      try {
        document = await vscode.workspace.openTextDocument(vscode.Uri.parse(suggestion.documentUri));
        await vscode.window.showTextDocument(document, { preserveFocus: false });
      } catch {
        this.learningSuggestion = undefined;
        this.patchGuidanceSession({ statusMessage: { kind: "info", text: "提案元のファイルを開けないため、比較の説明を中止しました。" } });
        return;
      }
    }
    // 現在の除外設定は毎回確かめる（版数が同じでも、表示後に除外パターンへ追加された場合がある）。
    // 文書が変わっていれば、提案時の概念がまだ当てはまるかも確かめ直す。
    const check = checkSuggestionClick({
      fileExcluded: this.isComparisonFileExcluded(document.uri.fsPath),
      documentVersion: document.version,
      suggestedVersion: suggestion.documentVersion,
      activeLanguageId: document.languageId,
      evidence: this.collectComparisonEvidence(),
      conceptId: suggestion.conceptId,
      question: suggestion.question
    });
    if (!check.ok) {
      this.learningSuggestion = undefined;
      this.diagnostic({ event: "learning_profile_suggestion_withdrawn", concept: suggestion.conceptId, reason: check.reason });
      this.patchGuidanceSession({ statusMessage: { kind: "info", text: check.reason === "excluded"
        ? "提案元のファイルが送信対象から除外されているため、比較の提案を取り下げました。"
        : "コードが変わり、この比較の提案は当てはまらなくなったため取り下げました。" } });
      return;
    }
    const resolution = resolveSuggestionBackground(this.getLearningProfile(), suggestion, document.languageId);
    this.learningSuggestion = undefined;
    if (resolution.action !== "background") {
      if (resolution.action === "notice") this.patchGuidanceSession({ statusMessage: { kind: "info", text: resolution.message } });
      return;
    }
    this.recordComparisonReaction(suggestion.id, suggestion, document.languageId, "click");
    const concept = findConcept(suggestion.conceptId);
    const question = `${languageLabel(suggestion.languageId)}と比べて${concept ? `「${concept.label}」を` : ""}説明してください`;
    this.diagnostic({ event: "learning_profile_comparison", source: "chip", language: suggestion.languageId,
      target: resolution.background.targetLanguageId, concept: suggestion.conceptId });
    await this.executeGuidanceRequest(async () => {
      const options = await this.buildCurrentContextGuidanceOptions(question, false, undefined, "compare", "standard");
      return { ...options, learnerBackground: resolution.background };
    });
  }

  /** 提案チップの却下。concept は「この内容では今後出さない」（学習プロファイルに保存する）。 */
  public async dismissLearningSuggestion(id: string, scope: "once" | "concept"): Promise<void> {
    const stuck = this.stuckSuggestion;
    if (stuck?.id === id) {
      if (stuck.comparison) this.recordComparisonReaction(stuck.id, stuck.comparison,
        vscode.workspace.textDocuments.find(doc => doc.uri.toString() === stuck.documentUri)?.languageId, "dismiss");
      if (scope === "concept" && stuck.comparison && this.learningProfileService) {
        const target = toLanguageFamily(vscode.window.activeTextEditor?.document.languageId);
        await this.learningProfileService.dismissConcept(dismissedConceptKey(target, stuck.comparison.conceptId));
      }
      this.learningSupport?.dismiss(stuck.topicKey);
      return;
    }
    const suggestion = this.learningSuggestion;
    if (!suggestion || suggestion.id !== id) return;
    this.recordComparisonReaction(suggestion.id, suggestion, suggestion.targetLanguageId, "dismiss");
    this.learningSuggestion = undefined;
    if (scope === "concept" && this.learningProfileService) {
      await this.learningProfileService.dismissConcept(dismissedConceptKey(suggestion.targetLanguageId, suggestion.conceptId));
      this.patchSession({ statusMessage: { kind: "info", text: "この内容の比較は今後提案しません。設定の「学習プロファイル」から戻せます。" } });
      return;
    }
    this.didChangeStateEmitter.fire();
  }

  public cancelGuidanceRequest(): void {
    this.learningSupport?.cancelActive();
    this.adviceScheduler.cancelPending();
    const activeRequest = this.activeGuidanceRequest;
    if (!activeRequest && this.sessionStore.getState().requestState !== "preparing_guidance") {
      return;
    }

    activeRequest?.tokenSource.cancel();
    this.sharedRefreshAbort?.abort();
    this.activeGuidanceRequest = undefined;
    this.patchGuidanceSession({
      requestState: "idle",
      statusMessage: {
        kind: "info",
        text: "回答生成を中断しました。"
      }
    });
  }


  public navigate(screen: NavigatorScreen): void {
    const state = this.sessionStore.getState();
    if (state.requestState === "idle") {
      if (screen === "main") this.referenceContext?.activate([]);
      else if (screen === "conversation" && state.screen !== "conversation" && state.activeConversationStreamId) {
        const record = this.conversationStore.get(state.activeConversationStreamId);
        this.referenceContext?.activate(record?.contextSources ?? [], record?.id);
        this.patchSession({ activeAdditionalContext: record?.additionalContext });
      }
    }
    this.navigationCoordinator.navigate(screen);
  }

  public navigateBack(): void {
    this.navigationCoordinator.navigateBack();
  }

  public async saveSettings(input: SettingsInput): Promise<void> {
    const previousRevision = this.connectionSettingsCoordinator.revision;
    // 設定画面を開いたあとに LM Studio 側でサーバーを起動されても通知は来ないため、
    // 保存操作を「状態を読み直す」合図として扱い、接続処理の前に表示を実機へ合わせる。
    await this.syncLmStudioServerForSettingsSave(input);
    await this.connectionSettingsCoordinator.save(input);
    // 除外パターンの変更を、つまずきの追跡にもすぐ反映する。
    this.stuckDetection?.refresh();
    if (this.connectionSettingsCoordinator.revision !== previousRevision) {
      this.referenceContext?.invalidate();
      await this.synchronizeRoutingProviders();
    }
  }

  private async syncLmStudioServerForSettingsSave(input: SettingsInput): Promise<void> {
    if (this.sessionStore.getState().requestState !== "idle") return;

    const routing = normalizeRoutingSettings(input.routing ?? this.settingsService.getSettings().routing);
    const usesLmStudio = routing.mode === "automatic"
      ? routingConnectionProviderIds(routing).includes("lmStudio")
      : input.providerId === "lmStudio";
    if (!usesLmStudio) return;

    await this.lmStudioCoordinator.syncServerStatus();
  }

  private async synchronizeRoutingProviders(): Promise<void> {
    const settings = this.settingsService.getSettings();
    const routing = normalizeRoutingSettings(settings.routing);
    if (routing.mode !== "automatic") return;

    const selected = routingConnectionProviderIds(routing);
    const previousProviderId = this.connectionService.getProviderId();
    const connected: AiProviderId[] = [];
    const failed: AiProviderId[] = [];
    this.connectionService.deactivateTestedProviders(PROVIDER_IDS);
    this.patchSession({ requestState: "connecting", connectionState: this.connectionService.getState() });

    try {
      for (const [index, providerId] of selected.entries()) {
        const revision = ++this.routingProviderConnectionRevision;
        this.routingProviderConnection = { providerId, state: "connecting", revision };
        this.patchSession({ statusMessage: {
          kind: "info",
          text: `${PROVIDER_LABELS[providerId]}への接続を確認しています…（${index + 1}/${selected.length}）`
        } });

        let activated = false;
        try {
          const localReady = providerId !== "lmStudio" ||
            await this.lmStudioCoordinator.checkServerForRoutingConnection();
          if (localReady) {
            const result = await this.connectionService.connectAndActivate(
              { ...settings, providerId },
              true
            );
            activated = result.activated;
          }
        } catch {
          activated = false;
        }
        if (activated) connected.push(providerId); else failed.push(providerId);
        this.routingProviderConnection = { providerId, state: activated ? "connected" : "failed", revision };
        this.patchSession({ connectionState: this.connectionService.getState() });
      }

      const preferred = routing.preferredProviderId && connected.includes(routing.preferredProviderId)
        ? routing.preferredProviderId
        : connected.includes(previousProviderId)
          ? previousProviderId
          : connected[0];
      if (preferred) this.connectionService.activateTestedProvider(preferred, settings);

      const connectedLabels = connected.map(providerId => PROVIDER_LABELS[providerId]).join("、");
      const failedLabels = failed.map(providerId => PROVIDER_LABELS[providerId]).join("、");
      this.patchSession({
        connectionState: this.connectionService.getState(),
        statusMessage: failed.length
          ? {
            kind: "warning",
            text: `${failedLabels}に接続できませんでした。接続設定とアプリの起動状態を確認してください。${connectedLabels ? ` 接続確認済み: ${connectedLabels}` : ""}`
          }
          : { kind: "info", text: `設定を保存し、${connectedLabels}への接続を確認しました。` }
      });
    } finally {
      this.patchSession({ requestState: "idle" });
    }
  }

  public async resetSettings(): Promise<void> {
    await this.connectionSettingsCoordinator.reset();
    this.referenceContext?.invalidate();
    this.stuckDetection?.refresh();
  }

  public async setAssistanceDepth(assistanceDepth: AssistanceDepth): Promise<void> {
    await this.connectionSettingsCoordinator.setAssistanceDepth(assistanceDepth);
  }

  public async setMode(mode: AdviceMode, additionalContext?: string): Promise<void> {
    await this.connectionSettingsCoordinator.setMode(mode, additionalContext);
  }

  public setComposerActive(active: boolean): void {
    this.composerTextActive = active;
    this.syncComposerActivity();
  }

  /** 予想を書く欄を開いている間も、入力中として自動助言を待たせる。 */
  private syncComposerActivity(): void {
    this.adviceScheduler.setComposerActive(Boolean(this.composerTextActive || this.hintDraft));
  }

  public toggleAutoPause(): void {
    const state = this.sessionStore.getState();
    if (state.mode !== "always") {
      this.patchSession({
        statusMessage: {
          kind: "warning",
          text: "一時停止は常時モード中のみ利用できます。"
        }
      });
      return;
    }

    this.adviceScheduler.togglePaused();
    this.patchSession({
      statusMessage: undefined
    });
  }

  public async setAdditionalContext(additionalContext: string): Promise<void> {
    const state = this.sessionStore.getState();
    if (state.requestState !== "idle") {
      return;
    }

    const normalized = normalizeAdditionalContext(additionalContext);
    if (state.screen === "main") {
      this.patchSession({
        pendingAdditionalContext: normalized
      });
      return;
    }

    if (state.screen !== "conversation" && state.screen !== "advice_detail") {
      return;
    }

    if (normalized === state.activeAdditionalContext) {
      return;
    }

    this.patchSession({
      activeAdditionalContext: normalized
    });

    // 空の新規相談は、最初の質問が送られるまでメモリ上の下書きとして保持する。
    // 既存の相談では、画面を移動しても編集内容が残るよう会話単位で保存する。
    if (state.activeConversationStreamId && state.conversationHistory.length > 0) {
      await this.persistActiveConversationState();
    }
  }

  public onReferencesChanged(): void {
    const revision = this.referenceContext?.revision ?? -1;
    if (revision !== this.lastReferenceRevision) {
      this.lastReferenceRevision = revision;
      this.lastAutomaticStopNotice = undefined;
    }
    this.didChangeStateEmitter.fire();
  }

  public async manageReferenceContext(action: ReferenceAction): Promise<void> {
    if (!this.referenceContext || this.sessionStore.getState().requestState !== "idle") return;
    const release = this.guidanceRequestGate.tryAcquire();
    if (!release) return;
    this.patchSession({ requestState: "managing_context" });
    try {
      switch (action.type) {
        case "addContextSource": await this.referenceContext.add(action.kind, action.directory, action.scope); break;
        case "removeContextSource": await this.referenceContext.remove(action.id); break;
        case "setContextSourceEnabled": await this.referenceContext.setEnabled(action.id, action.enabled); break;
        case "configureContextSource":
          await this.configureContextSource(action.id);
          return;
        case "selectContextDocuments": await this.referenceContext.selectDocuments(action.id); break;
        case "openContextDocument": await this.referenceContext.openDocument(action.id); break;
        case "refreshContextSources": this.referenceContext.invalidate(); await this.referenceContext.refresh(); break;
        case "importContextSources": await this.referenceContext.importLegacy(); break;
        case "configureProjectReferences": await this.referenceContext.configureProject(); break;
      }
      await this.persistActiveContextSources();
    } finally {
      release();
      if (this.sessionStore.getState().requestState === "managing_context") this.patchSession({ requestState: "idle" });
    }
  }

  public searchKnowledge(query: string): void {
    this.knowledgeCoordinator.search(query);
  }

  /** A failed shared revocation can still have restricted the conversation locally. */
  private async configureContextSource(id: string): Promise<void> {
    let failure: unknown;
    try { await this.referenceContext!.configure(id); }
    catch (error) { failure = error; }
    try { await this.persistActiveContextSources(); }
    catch (error) {
      if (!failure) throw error;
      if (failure instanceof ReferenceContextError) {
        throw new ReferenceContextError(`${failure.message} この会話の設定も保存できなかったため、再読み込みすると元の設定に戻ることがあります。`, { cause: failure });
      }
    }
    if (failure) throw failure;
  }

  private async persistActiveContextSources(): Promise<void> {
    const streamId = this.sessionStore.getState().activeConversationStreamId;
    if (streamId && this.referenceContext?.conversationId === streamId) {
      await this.conversationStore.saveContextSources(streamId, this.referenceContext.sources());
      this.patchSession({ conversationStreams: this.conversationStore.list() });
    }
  }

  public selectKnowledge(id: string): void {
    this.knowledgeCoordinator.select(id);
  }

  public async saveKnowledge(conversationId?: string): Promise<void> {
    await this.knowledgeCoordinator.save(conversationId);
  }

  public async updateKnowledge(input: {
    id: string;
    title: string;
    summary: string;
    body: string;
  }): Promise<void> {
    await this.knowledgeCoordinator.update(input);
  }

  public async approveKnowledge(id: string): Promise<void> {
    await this.knowledgeCoordinator.approve(id);
  }

  public async deleteKnowledge(id: string): Promise<void> {
    await this.knowledgeCoordinator.delete(id);
  }

  public async rateAdvice(conversationEntryId: string, rating: FeedbackRating): Promise<void> {
    await this.feedbackCoordinator.rateAdvice(conversationEntryId, rating);
  }

  public async submitFeedback(reasons: FeedbackReason[], comment: string): Promise<void> {
    await this.feedbackCoordinator.submitFeedback(reasons, comment);
  }

  public cancelFeedback(): void {
    this.feedbackCoordinator.cancelFeedback();
  }

  public dispose(): void {
    this.learningSupport?.dispose();
    this.stuckDetection?.dispose();
    this.referenceContext?.dispose();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async handleAutomaticGuidance(event: AutoAdviceTriggerEvent = { signals: [], idleDurationMs: 0 }): Promise<void> {
    let fingerprint: string | undefined;
    const requestedKey = event.signals.find(signal => signal.reason === "stuck_reevaluation")?.topicKey;
    this.stuckDetection?.refreshAssessments();
    const topic = requestedKey ? this.currentLearningTopic(requestedKey) : undefined;
    if (requestedKey && !topic) {
      this.learningSupport?.finish(requestedKey, "skipped");
      event = { ...event, signals: event.signals.filter(signal => signal.reason !== "stuck_reevaluation") };
      if (!event.signals.length) return;
    }
    const learningKey = topic && requestedKey && this.learningSupport?.begin(requestedKey) ? requestedKey : undefined;
    if (requestedKey && !learningKey) {
      event = { ...event, signals: event.signals.filter(signal => signal.reason !== "stuck_reevaluation") };
      if (!event.signals.length) return;
    }
    let preparationStale = false;
    /** 準備の段階で送らないと決めた理由（送信前の停止は通信エラーとして数えない） */
    let preparationOutcome: InterventionOutcome | undefined;
    let executionOutcome: InterventionOutcome = "skipped";
    // 「触っていないのに自動助言が動いた」を後から追えるよう、何が引き金になったかを残す。
    this.writeDiagnostic({
      event: "automatic_guidance_triggered",
      reasons: event.signals.map((signal) => signal.reason),
      idleDurationMs: event.idleDurationMs
    });
    try {
      const execution = await this.executeGuidanceRequest(async () => {
        const state = this.sessionStore.getState();
        const settings = this.settingsService.getSettings();

        if (normalizeRoutingSettings(settings.routing).mode === "manual" && this.usageMeter.isTokenLimitExceeded(
          this.connectionSettingsCoordinator.getCurrentProviderId(),
          settings.dailyTokenLimit
        )) {
          this.pauseAutoAdviceForTokenLimit();
          preparationOutcome = "skipped";
          return undefined;
        }

        const preview = this.rememberSelectionContext(this.contextCollector.collectPreview());
        const additionalContext = this.getGuidanceAdditionalContext(state);
        const assistanceDepth = resolveEffectiveAssistanceDepth("always", state.assistanceDepth);
        const baseContext = this.contextCollector.collectGuidanceContext(settings.providerId);
        const automaticEditorSnapshot = this.contextCollector.automaticEditorSnapshot();
        const automaticDocumentSnapshot = this.contextCollector.automaticDocumentSnapshot();
        const automaticObservation = this.contextCollector.collectAutomaticObservation(event);
        this.contextCollector.resetAutomaticDiagnosticsBaseline();
        const guidanceContext = await this.collectGuidanceContextForDepth(settings, assistanceDepth, baseContext);
        if (this.contextCollector.automaticEditorSnapshot() !== automaticEditorSnapshot) {
          preparationStale = true;
          this.requeueStaleAutomaticTrigger(event, automaticDocumentSnapshot);
          return undefined;
        }
        if (automaticObservation && baseContext.activeFilePath) {
          automaticObservation.previousFocus = this.automaticFocusByFile.get(baseContext.activeFilePath);
          automaticObservation.overviewAlreadyShown = automaticDocumentSnapshot !== undefined && this.automaticOverviewByFile.get(baseContext.activeFilePath) === automaticDocumentSnapshot;
          if (learningKey && topic) automaticObservation.struggle = struggleObservation(topic);
        }
        let prepared = this.requestPlanCoordinator.externalize(this.requestPlanner.prepareGuidanceRequest(
          withAdditionalContext(guidanceContext, additionalContext),
          preview,
          settings,
          "always",
          assistanceDepth,
          undefined,
          undefined,
          automaticObservation
        ));

        prepared = await this.attachReferenceContext(prepared, "");
        if (this.contextCollector.automaticEditorSnapshot() !== automaticEditorSnapshot) {
          preparationStale = true;
          this.requeueStaleAutomaticTrigger(event, automaticDocumentSnapshot);
          return undefined;
        }

        if (!hasMeaningfulContext(prepared.context)) {
          this.patchGuidanceSession({ contextPreview: preview });
          preparationOutcome = "nothing_to_send";
          return undefined;
        }

        fingerprint = createAutomaticFingerprint(prepared.context, assistanceDepth, prepared.automaticObservation, automaticDocumentSnapshot);
        if (learningKey) fingerprint += `|struggle:${learningKey}:likely`;
        if (SUPPRESS_DUPLICATE_AUTO_ADVICE && (fingerprint === this.lastAutomaticContextFingerprint || this.automaticFingerprints.has(fingerprint))) {
          this.writeDiagnostic({ event: "automatic_guidance_suppressed", cause: "duplicate_context" });
          // 同じ論題・同じ文脈で一度相談済み。これ以上は再判定しない。
          preparationOutcome = "nothing_to_send";
          this.patchGuidanceSession({
            contextPreview: preview,
            statusMessage: {
              kind: "info",
              text: "類似した文脈のため、自動アドバイスを今回は控えました。"
            }
          }, true);
          return undefined;
        }

        // R5: suggest ならチップの候補、auto なら助言に短く含める背景。fingerprint には含めない（同じ文脈では再送しない）。
        const comparison = this.resolveComparison("always", undefined, undefined, baseContext.activeFileLanguage, false, learningKey ? topic : undefined);
        return {
          learningTopicKey: learningKey,
          automaticTriggerEvent: event,
          automaticDocumentSnapshot,
          automaticFilePath: baseContext.activeFilePath,
          learnerBackground: comparison.background,
          comparisonSuggestion: comparison.suggestion,
          kind: "always",
          automaticObservation: prepared.automaticObservation,
          prepared,
          preview,
          additionalContext,
          assistanceDepth
        };
      }, true, () => {
        if (!fingerprint) return;
        this.lastAutomaticContextFingerprint = fingerprint;
        this.automaticFingerprints.add(fingerprint);
        if (this.automaticFingerprints.size > 50) this.automaticFingerprints.delete(this.automaticFingerprints.values().next().value!);
      });
      executionOutcome = execution.outcome ?? (execution.ok ? "advice" : preparationStale ? "stale" : preparationOutcome ?? "skipped");
    } finally {
      if (learningKey && preparationStale) this.learningSupport?.deferPreparation(learningKey,
        this.adviceScheduler.getTriggerSnapshot().signals.some(signal => signal.topicKey === learningKey));
      else if (learningKey) this.learningSupport?.finish(learningKey, executionOutcome);
    }
  }

  private buildUsageToday(settings: NavigatorSettings): UsageTodayViewData {
    const providerId = this.connectionSettingsCoordinator.getCurrentProviderId();
    const usage = this.usageMeter.getToday(providerId);
    const cost = this.usageMeter.getRecordedCostUsd(providerId);

    return {
      date: usage.date,
      requestCount: usage.requestCount,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.inputTokens + usage.outputTokens,
      recordedCostText: cost === undefined
        ? undefined
        : cost > 0 && cost < 0.001
          ? "$0.001未満"
          : `$${cost.toFixed(3)}`,
      tokenLimitExceeded: this.usageMeter.isTokenLimitExceeded(providerId, settings.dailyTokenLimit)
    };
  }

  private pauseAutoAdviceForTokenLimit(): void {
    if (!this.adviceScheduler.getState().paused) {
      this.adviceScheduler.togglePaused();
    }

    this.patchGuidanceSession({
      statusMessage: {
        kind: "warning",
        text: "NaviCom内の本日の概算トークン数が上限に達したため、自動助言を一時停止しました。設定から上限を変更できます。"
      }
    }, true);
  }

  private async buildCurrentContextGuidanceOptions(
    userPrompt: string | undefined,
    requireContext: boolean,
    additionalContext?: string,
    slashCommand?: SlashCommand,
    slashCommandScope?: SlashCommandScope
  ): Promise<GuidanceExecutionOptions> {
    const state = this.sessionStore.getState();
    const settings = this.settingsService.getSettings();
    const receivedAdditionalContext = additionalContext !== undefined;
    const effectiveAdditionalContext = receivedAdditionalContext
      ? normalizeAdditionalContext(additionalContext)
      : resolveAdditionalContext(undefined, this.getStreamAdditionalContext(state));
    const livePreview = this.rememberSelectionContext(this.contextCollector.collectPreview());
    const liveContext = this.contextCollector.collectGuidanceContext(settings.providerId);
    const stickySelectionAvailable = Boolean(
      state.contextPreview.selectedTextPreview &&
        this.pendingSelectionContext?.selectedText &&
        this.pendingSelectionPreview?.selectedTextPreview
    );
    const hasSelection = Boolean(liveContext.selectedText) || stickySelectionAvailable;
    const kind: GuidanceKind = requireContext || hasSelection ? "context" : "manual";
    const assistanceDepth = resolveEffectiveAssistanceDepth(kind, state.assistanceDepth, slashCommand);
    const projectScope = slashCommand && getSkill(slashCommand).usesProjectScope
      ? resolveNextProjectScope(guidanceContentDepth(settings.providerId, assistanceDepth), slashCommandScope)
      : undefined;

    if (kind !== "context") {
      const prepared = projectScope
        ? this.requestPlanCoordinator.externalize(this.requestPlanner.prepareGuidanceRequest(
            withAdditionalContext(
              await this.contextCollector.collectNextActionContext(settings, projectScope, liveContext),
              effectiveAdditionalContext
            ),
            livePreview,
            settings,
            kind,
            assistanceDepth,
            slashCommand,
            slashCommandScope
          ), userPrompt)
        : undefined;

      return {
        kind,
        userPrompt,
        preview: livePreview,
        prepared,
        additionalContext: receivedAdditionalContext ? additionalContext : effectiveAdditionalContext,
        assistanceDepth,
        slashCommand,
        slashCommandScope
      };
    }

    const preview = liveContext.selectedText
      ? livePreview
      : stickySelectionAvailable
        ? this.pendingSelectionPreview!
        : livePreview;
    const rawContext = liveContext.selectedText
      ? liveContext
      : stickySelectionAvailable
        ? this.pendingSelectionContext!
        : liveContext;
    const requestContext = projectScope
      ? await this.contextCollector.collectNextActionContext(settings, projectScope, rawContext)
      : await this.collectGuidanceContextForDepth(settings, assistanceDepth, rawContext);
    const prepared = this.requestPlanCoordinator.externalize(this.requestPlanner.prepareGuidanceRequest(
      withAdditionalContext(requestContext, effectiveAdditionalContext),
      preview,
      settings,
      kind,
      assistanceDepth,
      slashCommand,
      slashCommandScope
    ), userPrompt);

    return {
      kind,
      userPrompt,
      preview,
      prepared,
      additionalContext: receivedAdditionalContext ? additionalContext : effectiveAdditionalContext,
      assistanceDepth,
      slashCommand,
      slashCommandScope
    };
  }

  /**
   * 文脈収集を含む助言処理全体の入口ガード。
   *
   * single-flight で二重送信を防ぎ、preparing_guidance で文脈収集中の履歴削除や
   * 設定変更など、別種の操作が割り込むことも防ぐ。
   */
  private async executeGuidanceRequest(
    optionsOrFactory: GuidanceExecutionOptions | GuidanceExecutionOptionsFactory,
    automatic = false,
    onSuccess?: () => void
  ): Promise<{ ok: boolean; outcome?: InterventionOutcome }> {
    const state = this.sessionStore.getState();
    if (state.requestState !== "idle") {
      if (!automatic) {
        this.patchGuidanceSession({
          statusMessage: {
            kind: "info",
            text: "別の助言を処理中です。完了してからもう一度送信してください。"
          }
        });
      }
      return { ok: false };
    }

    if (this.connectionService.getState() !== "connected" && normalizeRoutingSettings(this.settingsService.getSettings().routing).mode === "manual") {
      if (!automatic) {
        this.patchGuidanceSession({
          connectionState: this.connectionService.getState(),
          statusMessage: {
            kind: "warning",
            text: "先に AI へ接続してください。"
          }
        });
      }
      return { ok: false };
    }

    const release = this.guidanceRequestGate.tryAcquire();
    if (!release) {
      if (!automatic) {
        this.patchGuidanceSession({
          statusMessage: {
            kind: "info",
            text: "別の助言を処理中です。完了してからもう一度送信してください。"
          }
        });
      }
      return { ok: false };
    }

    this.patchGuidanceSession({ requestState: "preparing_guidance", guidanceCompleted: false, guidanceCompletedStreamId: undefined });
    const { signal } = this.sharedRefreshAbort = new AbortController();

    try {
      // 更新失敗でも相談は続けるが、削除・許可変更を確認できない補助データは送らない。
      const refreshed = await Promise.allSettled([this.feedbackStore?.refresh?.(signal), this.knowledgeStore?.refresh?.(signal), this.providerEvaluationStore?.refresh?.(signal)]);
      if (signal.aborted) return { ok: false };
      this.unavailableSharedStores = new Set(["feedback", "knowledge", "routing"].filter((_, index) => refreshed[index].status === "rejected"));
      if (this.unavailableSharedStores.size) this.writeDiagnostic({ event: "shared_storage_refresh_failed" });
      this.offerKnowledgeBackupRestore();
      const options = typeof optionsOrFactory === "function"
        ? await optionsOrFactory()
        : optionsOrFactory;
      if (!options) {
        return { ok: false };
      }

      const latestState = this.sessionStore.getState();
      if (latestState.requestState !== "preparing_guidance") {
        return { ok: false };
      }
      if (this.connectionService.getState() !== "connected" && normalizeRoutingSettings(this.settingsService.getSettings().routing).mode === "manual") {
        if (!automatic) {
          this.patchGuidanceSession({
            connectionState: this.connectionService.getState(),
            statusMessage: {
              kind: "warning",
              text: "文脈の準備中に AI との接続が切れました。再接続してからもう一度送信してください。"
            }
          });
        }
        return { ok: false };
      }

      const result = await this.runGuidanceRequest(options, latestState);
      // Commit duplicate suppression before finally returns to idle and dispatches
      // any events accumulated during a slow response.
      if (result.ok) {
        this.lastAutomaticStopNotice = undefined;
        onSuccess?.();
        this.patchSession({ guidanceCompleted: true, guidanceCompletionRevision: (this.sessionStore.getState().guidanceCompletionRevision ?? 0) + 1 });
      }
      return result;
    } catch (error) {
      // Only reference policy/consistency stops are reported here; anything else is a real failure.
      if (!(error instanceof ReferenceContextError)) throw error;
      this.notifyGuidanceStopped(error.message, automatic);
      return { ok: false };
    } finally {
      const activeRequest = this.activeGuidanceRequest;
      if (activeRequest) {
        activeRequest.tokenSource.cancel();
        activeRequest.tokenSource.dispose();
        this.activeGuidanceRequest = undefined;
      }
      this.sharedRefreshAbort = undefined;
      const requestState = this.sessionStore.getState().requestState;
      // 自動助言の間隔は「前の助言が終わってから」で数える。idle へ戻すと待機中の
      // 自動助言が同期的に発火しうるので、起点の更新はその前に済ませる。
      this.adviceScheduler.notifyAdviceCompleted();
      // Returning to idle can synchronously dispatch a pending automatic request.
      // Release the previous request's gate before allowing that dispatch.
      release();
      if (requestState === "preparing_guidance" || requestState === "requesting_guidance") {
        this.patchGuidanceSession({ requestState: "idle" });
      }
    }
  }

  private async runGuidanceRequest(
    options: GuidanceExecutionOptions,
    initialState: NavigatorSessionState
  ): Promise<{ ok: boolean; outcome?: InterventionOutcome }> {
    const preparationState = this.sessionStore.getState().requestState;
    const startsNewAutomaticConversation = options.kind === "always" && initialState.screen === "main";
    /** つまずきの相談を取りやめたときに戻す画面（質問を積む前の画面） */
    const screenBeforeRequest = initialState.screen;
    let state = await this.prepareConversationForGuidance(initialState, options.kind);

    const fallbackAdditionalContext = this.getGuidanceAdditionalContext(state);
    const receivedAdditionalContext = options.additionalContext !== undefined;
    const incomingAdditionalContext = normalizeAdditionalContext(options.additionalContext);
    const effectiveAdditionalContext = receivedAdditionalContext
      ? incomingAdditionalContext
      : resolveAdditionalContext(undefined, fallbackAdditionalContext);
    const nextActiveAdditionalContext = receivedAdditionalContext
      ? incomingAdditionalContext
      : state.screen === "main"
        ? effectiveAdditionalContext
        : state.activeAdditionalContext;
    if (nextActiveAdditionalContext !== state.activeAdditionalContext) {
      state = {
        ...state,
        activeAdditionalContext: nextActiveAdditionalContext
      };
    }

    const settings = this.settingsService.getSettings();
    const preview = options.preview ?? this.rememberSelectionContext(this.contextCollector.collectPreview());
    const assistanceDepth = resolveEffectiveAssistanceDepth(
      options.kind,
      options.assistanceDepth ?? state.assistanceDepth,
      options.slashCommand
    );
    const usesProjectScope = options.slashCommand
      ? getSkill(options.slashCommand).usesProjectScope
      : false;
    const fallbackContext = options.prepared
      ? undefined
      : usesProjectScope
        ? await this.contextCollector.collectNextActionContext(
            settings,
            resolveNextProjectScope(guidanceContentDepth(settings.providerId, assistanceDepth), options.slashCommandScope)
          )
        : await this.collectGuidanceContextForDepth(settings, assistanceDepth);
    let prepared =
      options.prepared ??
      this.requestPlanCoordinator.externalize(this.requestPlanner.prepareGuidanceRequest(
        withAdditionalContext(
          fallbackContext!,
          effectiveAdditionalContext
        ),
        preview,
        settings,
        options.kind,
        assistanceDepth,
        options.slashCommand,
        options.slashCommandScope
      ), options.userPrompt);
    if (prepared.context.referenceRevision !== this.referenceContext?.revision) {
      prepared = await this.attachReferenceContext(prepared, options.userPrompt ?? "");
    }
    if (this.sessionStore.getState().requestState !== preparationState) return { ok: false };
    this.clearSelectionAfterContextCapture(options.kind, prepared.context);
    const contextPreviewAfterCapture =
      options.kind === "context" && prepared.context.selectedText
        ? this.clearSelectionPreview(preview)
        : preview;

    const unprotectedHistory = this.sessionStore.getState().conversationHistory;
    const history = this.protectReferenceHistory(unprotectedHistory);
    // Only the conversation's own provenance constrains routing. Local-only excerpts for this turn
    // are withheld after routing when the destination is not a verified local model.
    const historyLocalOnly = history.some(entry => entry.requestPlan?.referenceLocalOnly);
    // 会話に残す区分。取り消しの記録を読めないだけの制限は、今回の送信だけに適用して残さない
    // （出所IDは残すので、読めるようになれば送信のたびに取り消しを照合できる）。
    let recordedLocalOnly = this.protectReferenceHistory(unprotectedHistory, undefined, true).some(entry => entry.requestPlan?.referenceLocalOnly);
    const requestId = this.nextGuidanceRequestId++;
    const tokenSource = new vscode.CancellationTokenSource();
    this.activeGuidanceRequest = { id: requestId, tokenSource };
    const editorSnapshotBeforeRoute = this.contextCollector.automaticEditorSnapshot();
    const route = await this.providerRoutingCoordinator.prepare(
      settings,
      history,
      state.activeConversationStreamId,
      options.userPrompt,
      () => tokenSource.token.isCancellationRequested,
      {
        assistanceDepth,
        slashCommand: options.slashCommand,
        targetFileCount: new Set([
          ...(prepared.context.activeFilePath ? [prepared.context.activeFilePath] : []),
          ...prepared.requestPlan.targetFiles.filter(file => file.included).map(file => file.path)
        ]).size,
        diagnostics: prepared.context.diagnosticsSummary,
        changeCount: prepared.context.recentEditsSummary.length
      },
      historyLocalOnly
    );
    if (!route.ok || JSON.stringify(settings) !== JSON.stringify(this.settingsService.getSettings())) {
      this.notifyGuidanceStopped(route.reason ?? "設定が変更されたため送信を中止しました。", options.kind === "always");
      return { ok: false };
    }
    // Routing can select a different provider after context collection. Apply
    // the selected provider's active-file policy before sending: bounded whole
    // files are local-only, while explicit selections remain unchanged.
    const routedProviderId = this.connectionService.getProviderId();
    if (routedProviderId !== settings.providerId && prepared.context.activeFileExcerpt && !prepared.context.selectedText) {
      if (!editorSnapshotBeforeRoute || editorSnapshotBeforeRoute !== this.contextCollector.automaticEditorSnapshot()) {
        if (options.kind === "always") this.requeueStaleAutomaticTrigger(options.automaticTriggerEvent, options.automaticDocumentSnapshot);
        this.patchGuidanceSession({ statusMessage: { kind: "warning", text: "接続先の切り替え中に編集対象が変わったため、送信を中止しました。" } }, options.kind === "always");
        return { ok: false };
      }
      const routedContext = this.contextCollector.collectGuidanceContext(routedProviderId);
      const refreshed = this.requestPlanCoordinator.externalize({
        ...prepared,
        context: { ...prepared.context, activeFilePath: routedContext.activeFilePath, activeFileExcerpt: routedContext.activeFileExcerpt }
      }, options.userPrompt);
      if (refreshed.context.activeFilePath !== prepared.context.activeFilePath) {
        this.patchGuidanceSession({ statusMessage: { kind: "warning", text: "編集対象が変わったため、送信を中止しました。" } }, options.kind === "always");
        return { ok: false };
      }
      prepared = refreshed;
    }
    prepared = await this.applyReferenceDestination(prepared, options.userPrompt ?? "");
    // A bounded, provider-independent planning turn lets the model choose search terms.
    // Automatic guidance stays on the local search path and creates no extra model request.
    let catalogLocalOnly = false;
    let retrieval: ReferenceSearchPlanningResult | undefined;
    const catalogSourceIds: string[] = [];
    if (options.kind !== "always" && this.referenceContext && !tokenSource.token.isCancellationRequested) {
      const model = this.connectionService.getConnectedModel();
      const catalog = await this.referenceContext.catalog(prepared.context, options.userPrompt ?? "",
        isVerifiedReferenceLocalModel(model), Math.min(REFERENCE_SEARCH_LIMITS.catalogChars, Math.floor(deriveModelProfile(model?.profileSource).contextBudget * 0.75)),
        prepared.referenceActiveFilePath, () => this.refreshRequestPermissions());
      if (tokenSource.token.isCancellationRequested) return { ok: false };
      if (!vscode.workspace.isTrusted) throw new ReferenceContextError("ワークスペースの信頼が変更されたため、資料の送信を中止しました。");
      if (catalog.length) {
        catalogLocalOnly = catalog.some(item => item.localOnly);
        recordedLocalOnly ||= catalog.some(item => item.localOnly && !this.isRestrictedOnlyByUnreadablePermission(item.sourceId));
        catalogSourceIds.push(...catalog.flatMap(item => item.sourceId ? [item.sourceId] : []));
        retrieval = await this.adviceService.planReferenceSearch(options.userPrompt ?? prepared.context.selectedText ?? "現在のコードについて相談",
          prepared.context.additionalContext, catalog, tokenSource.token, prepared.context);
        const search = retrieval?.search;
        if (tokenSource.token.isCancellationRequested) return { ok: false };
        if (search && (search.queries.length || search.documentIds.length)) {
          prepared = await this.attachReferenceContext(prepared, options.userPrompt ?? "", search);
        }
      }
    }
    if (this.usageMeter.isTokenLimitExceeded(this.connectionService.getProviderId(), settings.dailyTokenLimit)) {
      this.notifyGuidanceStopped("本日のトークン上限に達したため、回答の生成を見送りました。", options.kind === "always");
      return { ok: false };
    }
    if (tokenSource.token.isCancellationRequested || this.sessionStore.getState().requestState !== preparationState) {
      tokenSource.dispose();
      return { ok: false };
    }
    let referenceLocalOnly = historyLocalOnly || catalogLocalOnly;
    const inheritedSourceIds = [
      ...history.filter(entry => entry.transmissionClass !== "excluded")
        .flatMap(entry => entry.requestPlan?.referenceSourceIds ?? entry.requestPlan?.referenceDocuments?.map(doc => doc.sourceId) ?? []),
      ...catalogSourceIds
    ];
    let conversationMemory: string;
    try {
      // Automatic observations concern the current code and explicit current task.
      // Old answers and summaries can retain requirements removed from the editor.
      if (options.kind === "always") conversationMemory = "";
      else {
        const memoryHistory = await this.prepareRequestHistory(history, state.activeConversationStreamId);
        if (tokenSource.token.isCancellationRequested) return { ok: false };
        conversationMemory = await this.conversationMemoryCoordinator.assemble(settings, memoryHistory, state.activeConversationStreamId, tokenSource.token);
      }
    } catch (error) {
      this.patchGuidanceSession({ statusMessage: { kind: "warning", text: error instanceof Error ? error.message : "会話を引き継げません。" } });
      return { ok: false };
    }
    if (tokenSource.token.isCancellationRequested) { tokenSource.dispose(); return { ok: false }; }
    if (referenceLocalOnly && !isVerifiedReferenceLocalModel(this.connectionService.getConnectedModel())) {
      throw new ReferenceContextError(this.explainReferenceStop("ローカル限定の参照資料・会話を含むため、確認済みのローカルLLMで続けてください。", inheritedSourceIds));
    }
    const modelProfile = deriveModelProfile(this.connectionService.getConnectedModel()?.profileSource);
    const providerId = this.connectionService.getProviderId();
    prepared.requestPlan.categories = prepared.requestPlan.categories.map(c => c.key === "conversationHistory"
      ? { ...c, enabled: true, included: Boolean(conversationMemory), note: conversationMemory ? "要件の原文と入力予算内の会話メモリを引き継ぎます" : "過去の会話はありません" } : c);
    const reconcileForSend = (knowledgeItems: KnowledgeRecord[]) => reconcileRequestPlan(prepared.requestPlan, {
      ...prepared.requestPlan, context: prepared.context, conversationMemory, userPrompt: options.userPrompt,
      automaticObservation: prepared.automaticObservation,
      assistanceDepth: guidanceContentDepth(providerId, assistanceDepth),
      modelProfile,
      knowledgeItems,
      feedbackTendency: options.kind === "always" ? undefined : this.currentFeedbackTendency({ kind: options.kind, assistanceDepth, slashCommand: options.slashCommand }),
      learnerBackground: options.learnerBackground,
      hint: options.hint
    });
    let knowledgeItems = this.findReusableKnowledge(prepared.context);
    let sendPlan = reconcileForSend(knowledgeItems);
    const includedIds = new Set(sendPlan.referenceDocuments?.filter(doc => doc.included).map(doc => doc.id));
    const includedReferences = (prepared.context.referenceDocuments ?? []).filter(doc => includedIds.has(doc.id));
    await this.referenceContext?.validate(includedReferences, prepared.context.referenceRevision ?? -1);
    // Planning, compression and file verification can outlast a permission change in another window.
    const sourceIds = [...new Set([...inheritedSourceIds, ...includedReferences.map(doc => doc.sourceId)])];
    if (this.referenceContext && (sourceIds.length || knowledgeItems.some(record => record.referenceSourceIds?.length))) {
      await this.refreshRequestPermissions();
      const refreshedKnowledge = this.findReusableKnowledge(prepared.context);
      if (refreshedKnowledge.length !== knowledgeItems.length || refreshedKnowledge.some((item, index) => item !== knowledgeItems[index])) {
        knowledgeItems = refreshedKnowledge;
        // Knowledge comes after references in the prompt and cannot change the excerpt budget.
        sendPlan = reconcileForSend(knowledgeItems);
      }
    }
    if (tokenSource.token.isCancellationRequested || this.activeGuidanceRequest?.id !== requestId) {
      tokenSource.dispose();
      return { ok: false };
    }
    referenceLocalOnly ||= this.protectReferenceHistory(history).some(entry => entry.requestPlan?.referenceLocalOnly);
    referenceLocalOnly ||= includedReferences.some(doc => doc.localOnly);
    referenceLocalOnly ||= sourceIds.some(id => this.knowledgeStore.isReferenceSourceRevoked(id) !== false);
    recordedLocalOnly ||= this.protectReferenceHistory(unprotectedHistory, undefined, true).some(entry => entry.requestPlan?.referenceLocalOnly);
    recordedLocalOnly ||= includedReferences.some(doc => doc.localOnly && !this.isRestrictedOnlyByUnreadablePermission(doc.sourceId));
    recordedLocalOnly ||= sourceIds.some(id => this.knowledgeStore.isReferenceSourceRevoked(id) === true);
    if (referenceLocalOnly && !isVerifiedReferenceLocalModel(this.connectionService.getConnectedModel())) {
      throw new ReferenceContextError(this.explainReferenceStop("参照先の送信許可が変更されたため、外部送信を中止しました。", sourceIds));
    }
    // 利用範囲をこのPC上に限ったナレッジを使った回答も、同じ範囲に限る。
    const sentKnowledge = sendPlan.categories.some(category => category.key === "knowledge" && category.included) ? knowledgeItems : [];
    const knowledgeLocalOnly = sentKnowledge.some(item => this.getKnowledgeRestriction(item) !== undefined);
    referenceLocalOnly ||= knowledgeLocalOnly;
    prepared.requestPlan = {
      ...sendPlan,
      referenceLocalOnly: recordedLocalOnly || knowledgeLocalOnly,
      referenceSourceIds: [...new Set([...sourceIds, ...sentKnowledge.flatMap(item => item.referenceSourceIds ?? [])])]
    };

    // つまずきの相談は、質問を会話に積む前に送ってよいかを確かめる（送らない場合に、回答のない質問を残さない）。
    if (options.learningTopicKey) {
      this.stuckDetection?.refreshAssessments();
      if (options.kind === "always" && (this.sessionStore.getState().mode !== "always" || this.adviceScheduler.isComposerActive() || this.adviceScheduler.getState().paused || vscode.window.state?.focused === false)) {
        return { ok: false, outcome: "skipped" };
      }
      // ヒントは予想を書く時間があるので、その間のスコアの減衰では止めない。
      if (!(options.hint ? this.activeLearningTopic(options.learningTopicKey) : this.currentLearningTopic(options.learningTopicKey)) ||
        options.automaticDocumentSnapshot !== this.contextCollector.automaticDocumentSnapshot()) {
        await this.discardLearningConsultation(options, screenBeforeRequest, undefined, preview, "相談の準備中にコードが変わったため、送信しませんでした。");
        return { ok: false, outcome: "stale" };
      }
    }

    // 文脈収集の await をまたいでいるので、履歴は積む直前の最新状態から組み直す。
    // 古い state から組むと、その間に入った更新を巻き戻してしまう。
    const nextHistory = [...this.sessionStore.getState().conversationHistory];
    let pushedUserEntry: NavigatorSessionState["conversationHistory"][number] | undefined;
    const userEntryText = options.hint ? hintEntryText(options.hint) : resolveUserEntryText(
      options.kind,
      options.userPrompt,
      options.slashCommand,
      options.slashCommandScope
    );
    if (userEntryText) {
      nextHistory.push(this.createConversationEntry(
        "user",
        userEntryText,
        options.kind,
        preview,
        undefined,
        undefined,
        assistanceDepth,
        options.slashCommand,
        options.slashCommandScope
      ));
      const userEntry = nextHistory.at(-1)!;
      pushedUserEntry = userEntry;
      if (options.hint) userEntry.hint = { sessionId: options.hint.sessionId, stage: options.hint.stage };
      userEntry.providerId = this.connectionService.getProviderId();
      userEntry.transmissionClass = newEntryTransmissionClass(conversationDestination(this.connectionService.getConnectedModel()), referenceLocalOnly);
      if (prepared.context.referenceDocuments?.length || referenceLocalOnly || prepared.requestPlan.referenceSourceIds?.length) userEntry.requestPlan = prepared.requestPlan;
    }

    this.patchGuidanceSession({
      requestState: "requesting_guidance",
      connectionState: this.connectionService.getState(),
      screen:
        options.kind === "always"
          ? state.screen
          : "conversation",
      contextPreview: contextPreviewAfterCapture,
      conversationHistory: nextHistory,
      activeAdditionalContext: nextActiveAdditionalContext
    });

    const responseModel = this.connectionService.getConnectedModel();
    const responseModelLabel = this.connectionSettingsCoordinator.getCurrentModelLabel();
    const providerRequestStartedAt = Date.now();
    const result = await this.adviceService.requestGuidance(
      {
        conversationMemory,
        context: prepared.context,
        includedReferenceIds: includedIds,
        automaticObservation: prepared.automaticObservation,
        referencedFilePaths: prepared.requestPlan.targetFiles
          .filter((file) => file.included)
          .map((file) => file.path),
        kind: options.kind,
        userPrompt: options.userPrompt?.trim(),
        assistanceDepth,
        slashCommand: options.slashCommand,
        slashCommandScope: options.slashCommandScope,
        knowledgeItems: sentKnowledge,
        feedbackTendency: options.kind === "always"
          ? undefined
          : this.currentFeedbackTendency({
              kind: options.kind,
              assistanceDepth,
              slashCommand: options.slashCommand
            }),
        learnerBackground: options.learnerBackground,
        ...(options.hint ? { hint: { stage: options.hint.stage, prediction: options.hint.prediction } } : {})
      },
      tokenSource.token
    );
    const activeRequestAfterResponse = this.activeGuidanceRequest;
    if (result.ok && retrieval) {
      if (result.usage && retrieval.usage) {
        result.usage = { inputTokens: result.usage.inputTokens + retrieval.usage.inputTokens,
          outputTokens: result.usage.outputTokens + retrieval.usage.outputTokens,
          costUsd: result.usage.costUsd !== undefined && retrieval.usage.costUsd !== undefined ? result.usage.costUsd + retrieval.usage.costUsd : undefined };
      }
      if (result.responseMetadata && retrieval.responseMetadata) {
        const previous = retrieval.responseMetadata, current = result.responseMetadata;
        result.responseMetadata = { ...current, referenceSearchCount: previous.attemptCount,
          providerRequestCount: previous.providerRequestCount + current.providerRequestCount,
          requestIds: [...(previous.requestIds ?? []), ...(current.requestIds ?? [])],
          resolvedModelIds: [...new Set([...(previous.resolvedModelIds ?? []), ...(current.resolvedModelIds ?? [])])],
          finishReasons: [...(previous.finishReasons ?? []), ...(current.finishReasons ?? [])] };
      }
    }
    const requestIsCurrent = activeRequestAfterResponse?.id === requestId;
    const wasCancelled = tokenSource.token.isCancellationRequested || (!result.ok && result.cancelled);
    if (activeRequestAfterResponse?.id === requestId) {
      this.activeGuidanceRequest = undefined;
    }
    tokenSource.dispose();

    if (wasCancelled || !requestIsCurrent) {
      if (requestIsCurrent) {
        this.patchGuidanceSession({
          statusMessage: {
            kind: "info",
            text: "回答生成を中断しました。"
          }
        });
      }
      return { ok: false, ...(options.learningTopicKey ? { outcome: "cancelled" as const } : {}) };
    }

    const rawRefreshedPreview = this.contextCollector.collectPreview();
    const refreshedPreview =
      options.kind === "context" && prepared.context.selectedText
        ? this.clearSelectionPreview(rawRefreshedPreview)
        : this.rememberSelectionContext(rawRefreshedPreview);
    let latestState = this.sessionStore.getState();

    // Only successful content can become stale. Failures must still update the
    // connection state and stop automatic guidance through the normal error path.
    //
    // 生成済みの回答は、対象のコードが変わったときに破棄する。カーソル移動や
    // 選択の変化まで陳腐化に含めると、回答を読むために操作しただけで答えを捨てて
    // 再送してしまい、コード未変更のまま生成が続く。検知スコアの減衰も回答を無効化
    // しないが、つまずきの論題の消失・除外・支援の無効化は確認する。対象が本当に変わった場合は
    // text_edit / editor_change が新しいトリガーを立てるので、ここでの再キューは不要。
    if (result.ok && (options.kind === "always" || options.learningTopicKey) &&
      (options.automaticDocumentSnapshot !== this.contextCollector.automaticDocumentSnapshot() ||
        (options.learningTopicKey && !this.activeLearningTopic(options.learningTopicKey)))) {
      if (options.learningTopicKey) {
        await this.discardLearningConsultation(options, screenBeforeRequest, pushedUserEntry, refreshedPreview,
          "回答の生成中にコードが変わったか、エラーが解消したため、回答を表示しませんでした。");
        return { ok: false, outcome: "stale" };
      }
      this.patchGuidanceSession({ contextPreview: refreshedPreview });
      return { ok: false };
    }

    const noAdviceText = "今回の確認では、追加すべき内容はありませんでした。";
    const isNoAdvice = result.ok && result.outcome === "no_advice";
    const lastEntry = latestState.conversationHistory.at(-1);
    const recordNoAdvice = isNoAdvice && latestState.screen !== "main"
      && Boolean(latestState.activeConversationStreamId) && latestState.conversationHistory.length > 0
      && !(lastEntry?.kind === "always" && lastEntry.focus === "none");
    if (isNoAdvice && !recordNoAdvice) {
      this.rememberAutomaticFocus(options, result.focus);
      this.patchGuidanceSession({
        connectionState: this.connectionService.getState(),
        contextPreview: refreshedPreview,
        ...(state.screen === "main"
          ? {
              activeAdditionalContext: initialState.activeAdditionalContext,
              pendingAdditionalContext: initialState.pendingAdditionalContext
            }
          : { activeAdditionalContext: nextActiveAdditionalContext }),
        statusMessage: { kind: "info", text: noAdviceText }
      });
      return { ok: true, ...(options.learningTopicKey ? { outcome: "no_advice" as const } : {}) };
    }

    if (result.ok) {
      if (options.kind === "always") {
        latestState = await this.conversationCoordinator.ensureStreamForAutomaticResult(latestState, startsNewAutomaticConversation);
      }
      const resolvedModelId = result.responseMetadata?.resolvedModelIds?.at(-1);
      const persistedModelLabel = resolvedModelId
        && responseModel?.providerId === "orcaRouter"
        && resolvedModelId !== responseModel.modelId
        ? `${responseModelLabel} → ${resolvedModelId}`
        : responseModelLabel;
      const assistantEntry = this.createConversationEntry(
        "assistant",
        isNoAdvice ? noAdviceText : result.text,
        options.kind,
        preview,
        state.mode,
        prepared.requestPlan,
        assistanceDepth,
        options.slashCommand,
        options.slashCommandScope,
        persistedModelLabel,
        responseModel?.providerId,
        responseModel?.modelId,
        result.responseMetadata,
        result.focus
      );
      if (options.hint) assistantEntry.hint = options.hint;
      if (result.usage) {
        const reportedCostUsd = result.usage.costUsd;
        assistantEntry.tokenUsage = {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          ...(reportedCostUsd !== undefined
            ? { costUsd: reportedCostUsd }
            : {})
        };
      }
      this.conversationCoordinator.setGuidanceContext(assistantEntry.id, prepared.context);
      assistantEntry.routeReason = route.reason;
      assistantEntry.routingTaskPurpose = route.taskProfile.purpose;
      assistantEntry.transmissionClass = newEntryTransmissionClass(conversationDestination(responseModel), referenceLocalOnly, history);
      const updatedHistory = [...latestState.conversationHistory, assistantEntry];

      this.patchGuidanceSession({
        connectionState: this.connectionService.getState(),
        screen: resolveScreenAfterSuccess(options.kind, latestState.screen),
        contextPreview: refreshedPreview,
        latestGuidance: this.createGuidanceCard(assistantEntry),
        conversationHistory: updatedHistory,
        activeAdditionalContext: nextActiveAdditionalContext,
        pendingAdditionalContext: undefined,
        selectedConversationId: resolveSelectedConversationIdAfterSuccess(options.kind, latestState, assistantEntry.id),
        statusMessage: this.usageMeter.isTokenLimitExceeded(
          this.connectionSettingsCoordinator.getCurrentProviderId(),
          settings.dailyTokenLimit
        )
          ? {
              kind: "warning",
              text: "NaviCom内の本日の概算トークン数が設定上限を超えています。設定から上限を確認できます。"
            }
          : isNoAdvice ? { kind: "info", text: noAdviceText } : route.reason ? { kind: "info", text: route.reason } : undefined
      });
      await this.persistActiveConversationState();
      this.patchSession({ guidanceCompletedStreamId: this.sessionStore.getState().activeConversationStreamId });
      if (responseModel) {
        try {
          const learningUpdated = await this.providerRoutingCoordinator.recordSuccess({
            stream: latestState.activeConversationStreamId,
            providerId: responseModel.providerId,
            modelId: responseModel.modelId,
            resolvedModelId,
            taskProfile: route.taskProfile,
            latencyMs: Date.now() - providerRequestStartedAt,
            responseMetadata: result.responseMetadata
          });
          if (learningUpdated) this.didChangeStateEmitter.fire();
        } catch (error) {
          this.writeDiagnostic({ event: "provider_evaluation_persistence_failed", operation: "success",
            errorName: error instanceof Error ? error.name : "unknown" });
        }
      }
      await this.completeComparison(options, isNoAdvice ? undefined : result.text, assistantEntry.id);
      // Stream creation resets these caches, so record the displayed focus only
      // after the stream has been created and its answer persisted.
      this.rememberAutomaticFocus(options, result.focus);
      return { ok: true, ...(options.learningTopicKey ? { outcome: isNoAdvice ? "no_advice" as const : "advice" as const } : {}) };
    }

    const nextConnectionState = result.connectionState;
    const nextMode = options.kind === "always" ? "manual" : latestState.mode;
    const lmStudioConnectionFailed = responseModel?.providerId === "lmStudio" &&
      (nextConnectionState === "unavailable" || nextConnectionState === "disconnected");

    this.patchGuidanceSession({
      connectionState: nextConnectionState,
      screen: lmStudioConnectionFailed ? latestState.screen : resolveScreenAfterFailure(
        options.kind,
        latestState.screen,
        nextConnectionState,
        Boolean(latestState.latestGuidance)
      ),
      mode: nextMode,
      contextPreview: refreshedPreview,
      conversationHistory: latestState.conversationHistory,
      activeAdditionalContext: nextActiveAdditionalContext,
      statusMessage: {
        kind: "error",
        ...(lmStudioConnectionFailed ? { action: "openConnectionSettings" as const } : {}),
        text:
          options.kind === "always"
            ? `${result.message} 自動助言は停止し、必要時モードに戻しました。${lmStudioConnectionFailed ? " 接続先を確認してください。" : ""}`
            : `${result.message}${lmStudioConnectionFailed ? " 接続先を確認してください。" : ""}`
      }
    });
    await this.persistActiveConversationState();
    if (responseModel) {
      try {
        await this.providerRoutingCoordinator.recordFailure({
          providerId: responseModel.providerId,
          modelId: responseModel.modelId,
          taskProfile: route.taskProfile,
          timedOut: /timeout|time out|タイムアウト/i.test(result.message),
          formatFailed: /形式契約/.test(result.message)
        });
      } catch (error) {
        this.writeDiagnostic({ event: "provider_evaluation_persistence_failed", operation: "failure",
          errorName: error instanceof Error ? error.name : "unknown" });
      }
    }
    // 試行回数に数える「通信エラー」は、AIへの要求が失敗したここだけ。
    return { ok: false, ...(options.learningTopicKey ? { outcome: "error" as const } : {}) };
  }

  private requeueStaleAutomaticTrigger(event?: AutoAdviceTriggerEvent, documentSnapshot?: string): void {
    // A new edit/editor switch owns its own signals. Never replay the old file's
    // editing intent into a different document or document version.
    if (event?.signals.length && documentSnapshot !== undefined &&
        this.contextCollector.automaticDocumentSnapshot() === documentSnapshot) {
      this.adviceScheduler.requeueStaleTrigger(event);
    }
  }

  private rememberAutomaticFocus(options: GuidanceExecutionOptions, focus?: AutomaticGuidanceFocus): void {
    const file = options.automaticFilePath;
    if (options.kind !== "always" || !file || !focus) return;
    this.automaticFocusByFile.set(file, focus);
    if (focus === "overview" && options.automaticDocumentSnapshot) {
      this.automaticOverviewByFile.set(file, options.automaticDocumentSnapshot);
    }
    for (const cache of [this.automaticFocusByFile, this.automaticOverviewByFile]) {
      if (cache.size > 50) cache.delete(cache.keys().next().value!);
    }
  }

  private refreshContextPreview(): void {
    this.patchSession({
      contextPreview: this.rememberSelectionContext(this.contextCollector.collectPreview())
    });
  }

  /**
   * つまずきの相談を送らない・表示しないと決めたときの後始末。自分で積んだ質問を取り除き、
   * 提案から始めた相談（必要時モード）なら理由を表示する。空になった新しい会話は残さない。
   */
  private async discardLearningConsultation(
    options: GuidanceExecutionOptions,
    screenBeforeRequest: NavigatorSessionState["screen"],
    userEntry: NavigatorSessionState["conversationHistory"][number] | undefined,
    contextPreview: NavigatorSessionState["contextPreview"],
    message: string
  ): Promise<void> {
    const history = this.sessionStore.getState().conversationHistory.filter((entry) => entry !== userEntry);
    const manual = options.kind !== "always";
    this.patchGuidanceSession({
      contextPreview,
      conversationHistory: history,
      ...(manual && history.length === 0 ? { screen: screenBeforeRequest } : {}),
      ...(manual ? { statusMessage: { kind: "info" as const, text: message } } : {})
    });
    if (history.length === 0) await this.persistActiveConversationState();
  }

  private async prepareConversationForGuidance(
    state: NavigatorSessionState,
    kind: GuidanceKind
  ): Promise<NavigatorSessionState> {
    return this.conversationCoordinator.prepareForGuidance(state, kind);
  }

  private async persistActiveConversationState(): Promise<void> {
    await this.conversationCoordinator.persist();
  }

  /**
   * 画面側は通知の番号で「新しく起きた通知か」を判断する（文面が同じでも、番号が変われば表示し直す）。
   * 自動助言を見送った・中止したときに繰り返し出る同じ文面の通知は、番号を変えずに再表示を避ける。
   */
  private patchGuidanceSession(partial: Partial<NavigatorSessionState>, automatic = false): void {
    const { statusMessage } = partial;
    if (statusMessage && !(automatic && statusMessage.text === this.lastGuidanceNotice?.text)) {
      this.lastGuidanceNotice = { revision: (this.lastGuidanceNotice?.revision ?? 0) + 1, text: statusMessage.text };
    }
    this.patchSession({
      ...partial,
      ...(statusMessage ? { statusMessage: { ...statusMessage, scope: "guidance" as const, revision: this.lastGuidanceNotice?.revision } } : {})
    });
  }

  private patchSession(partial: Partial<NavigatorSessionState>): void {
    this.sessionStore.patch(partial);
    this.configureScheduler();
  }

  private writeDiagnostic(entry: Record<string, unknown>): void {
    if (typeof this.diagnostic === "function") this.diagnostic(entry);
  }

  private configureScheduler(): void {
    const state = this.sessionStore.getState();
    const settings = this.settingsService.getSettings();
    const configurationKey = [
      settings.requestIntervalMs,
      settings.idleDelayMs,
      state.mode,
      state.connectionState,
      state.requestState
    ].join(":");
    if (configurationKey === this.schedulerConfigurationKey) {
      return;
    }
    this.schedulerConfigurationKey = configurationKey;
    this.adviceScheduler.configure(
      {
        requestIntervalMs: settings.requestIntervalMs,
        idleDelayMs: settings.idleDelayMs
      },
      {
        mode: state.mode,
        connectionState: state.connectionState,
        requestState: state.requestState
      }
    );
  }

  public async refreshOllamaModels(baseUrl: string): Promise<void> {
    if (this.sessionStore.getState().requestState !== "idle") return;
    await this.connectionService.refreshAvailableOllamaModels(baseUrl);
    this.didChangeStateEmitter.fire();
  }

  public async refreshLmStudioModels(announce = true): Promise<void> {
    await this.lmStudioCoordinator.refreshModels(announce);
  }

  public async setOrcaRouterApiKey(apiKey: string): Promise<void> {
    await this.connectionService.storeOrcaRouterApiKey(apiKey);
    const options = await this.connectionService.refreshAvailableOrcaRouterModels();
    const issue = this.connectionService.getLastOrcaRouterIssue();
    const refreshStatus = issue
      ? this.connectionSettingsCoordinator.buildConnectionStatusMessageForProvider("orcaRouter", "unavailable")
      : undefined;
    this.patchSession({
      statusMessage: refreshStatus
        ? {
            kind: refreshStatus.kind,
            text: `APIキーは保存しましたが、モデル一覧を取得できませんでした。${refreshStatus.text}`
          }
        : {
            kind: "info",
            text: `OrcaRouter APIキーを安全なストレージに保存し、テキストモデルを ${Math.max(0, options.length - 2)} 件取得しました。`
          }
    });
  }

  public async deleteOrcaRouterApiKey(): Promise<void> {
    await this.connectionService.deleteOrcaRouterApiKey();
    this.patchSession({
      connectionState: this.connectionService.getState(),
      statusMessage: { kind: "info", text: "OrcaRouter APIキーを削除しました。" }
    });
  }

  public async refreshOrcaRouterModels(): Promise<void> {
    const options = await this.connectionService.refreshAvailableOrcaRouterModels();
    const issue = this.connectionService.getLastOrcaRouterIssue();
    this.patchSession({
      statusMessage: issue
        ? this.connectionSettingsCoordinator.buildConnectionStatusMessageForProvider("orcaRouter", "unavailable")
        : { kind: "info", text: `OrcaRouter のテキストモデルを ${Math.max(0, options.length - 2)} 件取得しました。` }
    });
  }

  public async refreshLmStudioServerStatus(announce = true): Promise<void> {
    await this.lmStudioCoordinator.refreshServerStatus(announce);
  }

  public async startLmStudioServer(): Promise<void> {
    await this.lmStudioCoordinator.startServer();
  }

  public async stopLmStudioServer(): Promise<void> {
    await this.lmStudioCoordinator.stopServer();
  }

  public async useLmStudioRunningPort(): Promise<void> {
    await this.lmStudioCoordinator.useRunningPort();
  }

  public async restartLmStudioOnConfiguredPort(): Promise<void> {
    await this.lmStudioCoordinator.restartOnConfiguredPort();
  }

  private async collectGuidanceContextForDepth(
    settings: NavigatorSettings,
    assistanceDepth: AssistanceDepth,
    baseContext?: GuidanceContext
  ): Promise<GuidanceContext> {
    if (guidanceContentDepth(settings.providerId, assistanceDepth) !== "high") {
      return baseContext ?? this.contextCollector.collectGuidanceContext(settings.providerId);
    }

    return this.contextCollector.collectGuidanceContextWithWorkspace(settings, baseContext);
  }

  private async attachReferenceContext(prepared: PreparedGuidanceRequest, question: string, search?: ReferenceSearchRequest): Promise<PreparedGuidanceRequest> {
    if (!this.referenceContext) return prepared;
    const resolved = await this.referenceContext.resolve(prepared.context, question, {
      activePath: prepared.referenceActiveFilePath, fresh: true, search, verifiedLocal: this.isConnectedModelVerifiedLocal()
    });
    const { sent, withheld } = splitReferencesForDestination(resolved, this.isConnectedModelVerifiedLocal());
    return this.requestPlanCoordinator.externalize({ ...prepared,
      context: { ...prepared.context, referenceDocuments: sent, withheldReferenceDocuments: withheld, referenceRevision: this.referenceContext.revision }
    }, question);
  }

  /**
   * Re-rank against the new destination's eligible sources after a local/cloud routing change.
   */
  private async applyReferenceDestination(prepared: PreparedGuidanceRequest, question: string): Promise<PreparedGuidanceRequest> {
    if (!this.referenceContext) return prepared;
    const local = this.isConnectedModelVerifiedLocal();
    const needsRanking = local ? prepared.context.withheldReferenceDocuments?.length : prepared.context.referenceDocuments?.some(doc => doc.localOnly);
    return needsRanking ? this.attachReferenceContext(prepared, question) : prepared;
  }

  private isConnectedModelVerifiedLocal(): boolean {
    return isVerifiedReferenceLocalModel(this.connectionService.getConnectedModel());
  }

  /** Manual requests always explain a stop. Automatic triggers announce the same reason once. */
  private notifyGuidanceStopped(text: string, automatic: boolean): void {
    if (automatic && this.lastAutomaticStopNotice === text) {
      this.writeDiagnostic({ event: "automatic_guidance_stop_repeated", reason: text });
      return;
    }
    this.lastAutomaticStopNotice = automatic ? text : undefined;
    this.patchGuidanceSession({ statusMessage: { kind: "warning", text } });
  }

  private async prepareReferenceHistory(entries: ConversationEntry[], streamId?: string, signal?: AbortSignal): Promise<ConversationEntry[]> {
    if (hasReferenceProvenance(entries)) await this.refreshKnowledgePermissions(signal);
    return this.protectReferenceHistory(entries, streamId);
  }

  private async prepareRequestHistory(entries: ConversationEntry[], streamId?: string): Promise<ConversationEntry[]> {
    if (hasReferenceProvenance(entries)) await this.refreshRequestPermissions();
    return this.protectReferenceHistory(entries, streamId);
  }

  /**
   * 1回の相談の中での読み直し。一度読み直せなければ、その相談では待ち直さずローカル限定のまま扱う
   * （排他の待ちは1回で最大10秒かかる）。その後に別の操作で読めるようになっていれば、読み直す。
   */
  private async refreshRequestPermissions(): Promise<void> {
    if (this.unavailableSharedStores?.has("knowledge") && !this.knowledgeStore.permissionsReadable) return;
    await this.refreshKnowledgePermissions(this.sharedRefreshAbort?.signal);
  }

  private async refreshKnowledgePermissions(signal?: AbortSignal): Promise<void> {
    try {
      await this.knowledgeStore.refresh(signal);
      this.unavailableSharedStores?.delete("knowledge");
    }
    catch {
      if (signal?.aborted) return;
      (this.unavailableSharedStores ??= new Set()).add("knowledge");
      this.writeDiagnostic({ event: "shared_storage_refresh_failed" });
    }
    finally { this.offerKnowledgeBackupRestore(); }
  }

  /** 送信を止めた理由に、送信許可を確認できない原因（ナレッジDBのバックアップ表示・復元）を添える。 */
  private explainReferenceStop(message: string, sourceIds: readonly string[]): string {
    if (this.knowledgeStore.usingBackup) {
      return `${message} ナレッジDBの正本を読み込めないため、添付の送信許可を確認できません。コマンド「NaviCom: ナレッジDBをバックアップから復元」で復元できます。`;
    }
    if (this.knowledgeStore.permissionsReadable && sourceIds.some(id => this.knowledgeStore.isReferenceSourceRevoked(id) === undefined)) {
      return `${message} ナレッジDBをバックアップから復元したため、添付の外部送信の許可を確認し直す必要があります。添付（またはプロジェクトの規約）の利用設定で「外部AIへの送信を許可」を選び直してください。`;
    }
    return message;
  }

  /** 正本を読めずバックアップを表示している間、復元を一度だけ案内する。 */
  private offerKnowledgeBackupRestore(): void {
    if (!this.knowledgeStore.usingBackup) {
      this.knowledgeRestoreOffered = false;
      return;
    }
    if (this.knowledgeRestoreOffered) return;
    this.knowledgeRestoreOffered = true;
    this.writeDiagnostic({ event: "knowledge_backup_in_use" });
    const action = "バックアップから復元";
    void Promise.resolve(vscode.window.showWarningMessage(
      "ナレッジDBの正本を読み込めないため、バックアップを表示しています。復元するまで、ナレッジの更新と、添付の外部送信許可の確認を止めています。", action
    )).then(choice => choice === action ? vscode.commands.executeCommand(RESTORE_KNOWLEDGE_BACKUP_COMMAND) : undefined);
  }

  /**
   * ナレッジDBをバックアップから復元する。バックアップには最後の取り消しが欠けている可能性があるため、
   * 添付の外部送信の許可は、利用設定で許可し直すまで未確認として扱う。
   */
  public async restoreKnowledgeBackup(): Promise<void> {
    // 正本が読めるようになっていれば復元しない（表示中の状態が古い場合に備えて読み直す）。
    // 読み直しの失敗で、確認画面と重ねて案内を出さない。
    this.knowledgeRestoreOffered = true;
    await this.refreshKnowledgePermissions();
    if (!this.knowledgeStore.usingBackup) {
      await vscode.window.showInformationMessage("ナレッジDBの正本を読み込めています。復元の必要はありません。");
      return;
    }
    const action = "復元";
    const choice = await vscode.window.showWarningMessage("ナレッジDBをバックアップから復元しますか？", {
      modal: true,
      detail: "バックアップには、最後の保存（ナレッジの編集や、添付の外部送信許可の取り消し）が含まれていない可能性があります。" +
        "そのため復元後は、取り消していない添付の外部送信の許可もすべて未確認になります。外部AIに送る添付は、利用設定で「外部AIへの送信を許可」を選び直してください。"
    }, action);
    if (choice !== action) return;
    let restored: boolean;
    try {
      restored = await this.knowledgeStore.restoreFromBackup();
    } catch (error) {
      this.writeDiagnostic({ event: "knowledge_restore_failed", errorName: error instanceof Error ? error.name : "unknown" });
      await vscode.window.showErrorMessage("ナレッジDBを復元できませんでした。しばらくしてから、もう一度コマンドを実行してください。");
      return;
    }
    this.unavailableSharedStores?.delete("knowledge");
    this.knowledgeRestoreOffered = false;
    this.didChangeStateEmitter.fire();
    await vscode.window.showInformationMessage(restored
      ? "ナレッジDBを復元しました。外部AIに送る添付は、利用設定で「外部AIへの送信を許可」を選び直してください。"
      : "ナレッジDBの正本を読み込めたため、復元しませんでした。");
  }

  /** ローカル限定の理由が、取り消しの記録を読めないことだけの添付か（添付自身の設定は外部送信可） */
  private isRestrictedOnlyByUnreadablePermission(sourceId?: string): boolean {
    return Boolean(sourceId) && this.knowledgeStore.isReferenceSourceRevoked(sourceId!) === undefined &&
      this.referenceContext?.isDeclaredExternal(sourceId!) === true;
  }

  private protectReferenceHistory(entries: ConversationEntry[], streamId = this.sessionStore.getState().activeConversationStreamId,
    confirmedOnly = false): ConversationEntry[] {
    const context = this.referenceContext;
    if (!context) return [...entries];
    // ホームの下書きなど、会話と違う添付を表示している間も、会話自身の送信許可で判定する。
    return context.protectHistory(entries, streamId && context.conversationId !== streamId
      ? this.conversationStore.getContextSources(streamId) : undefined, confirmedOnly);
  }

  /** 旧ナレッジの元の会話で、添付の送信許可を確認できるか。添付が外されていて取り消しの有無が分からない場合は unknown。 */
  private resolveStreamReferenceAccess(streamId: string): ReferenceAccess {
    const plans = (this.conversationStore.get(streamId)?.entries ?? []).flatMap(entry => entry.requestPlan ?? []);
    if (plans.some(plan => plan.referenceLocalOnly)) return "localOnly";
    const sources = this.conversationStore.getContextSources(streamId);
    const ids = plans.flatMap(plan => plan.referenceSourceIds ?? plan.referenceDocuments?.map(doc => doc.sourceId) ?? []);
    return ids.length && ids.every(id => sources.some(source => source.id === id && !source.localOnly)) ? "permitted" : "unknown";
  }

  /** 添付資料の送信許可による、ナレッジの利用範囲の制限。 */
  private getKnowledgeRestriction(record: KnowledgeRecord): "verifiedLocal" | "unknown" | undefined {
    const ids = record.referenceSourceIds ?? [];
    if (record.referenceAccess === "localOnly" || (ids.length && this.referenceContext?.hasRestrictedSource(ids))) return "verifiedLocal";
    if (!ids.length || record.referenceAccess === "permitted") return undefined;
    return this.referenceContext?.canReuseReferenceSources(ids) ? undefined : "unknown";
  }

  private currentFeedbackTendency(scope: FeedbackTendencyScope) {
    if (this.unavailableSharedStores?.has("feedback")) return undefined;
    return this.feedbackStore.getTendencySummary(scope);
  }

  private findReusableKnowledge(context: GuidanceContext): KnowledgeRecord[] {
    if (this.unavailableSharedStores?.has("knowledge")) return [];
    return this.knowledgeStore.findReusable(context, 3, record =>
      !(this.knowledgeBackfillPending && record.sourceAdviceId && !record.referenceSourceIds?.length) &&
      (!record.localOnly || conversationDestination(this.connectionService.getConnectedModel()).local) &&
      (this.getKnowledgeRestriction(record) === undefined || this.isConnectedModelVerifiedLocal()));
  }

  private clearSelectionAfterContextCapture(kind: GuidanceKind, context: GuidanceContext): void {
    if (kind !== "context" || !context.selectedText) {
      return;
    }

    this.pendingSelectionContext = undefined;
    this.pendingSelectionPreview = undefined;

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      return;
    }

    const position = editor.selection.active;
    editor.selection = new vscode.Selection(position, position);
  }

  private rememberSelectionContext(
    preview: NavigatorSessionState["contextPreview"]
  ): NavigatorSessionState["contextPreview"] {
    if (!preview.selectedTextPreview) {
      return preview;
    }

    const context = this.contextCollector.collectGuidanceContext(this.settingsService.getSettings().providerId);
    if (context.selectedText) {
      this.pendingSelectionContext = context;
      this.pendingSelectionPreview = preview;
    }

    return preview;
  }

  private clearSelectionPreview(
    preview: NavigatorSessionState["contextPreview"]
  ): NavigatorSessionState["contextPreview"] {
    return {
      ...preview,
      selectedTextPreview: undefined
    };
  }

  private createConversationEntry(
    role: "user" | "assistant",
    text: string,
    kind: GuidanceKind,
    basedOn?: NavigatorSessionState["contextPreview"],
    mode?: AdviceMode,
    requestPlan?: GuidanceCard["requestPlan"],
    assistanceDepth?: AssistanceDepth,
    slashCommand?: SlashCommand,
    slashCommandScope?: SlashCommandScope,
    modelLabel?: string,
    providerId?: AiProviderId,
    modelId?: string,
    responseMetadata?: ProviderResponseMetadata,
    focus?: AutomaticGuidanceFocus
  ): ConversationEntry {
    return {
      id: this.createId(),
      role,
      text,
      createdAt: new Date().toISOString(),
      kind,
      basedOn,
      mode,
      assistanceDepth,
      slashCommand,
      slashCommandScope,
      providerId,
      modelId,
      modelLabel,
      requestPlan,
      responseMetadata,
      focus
    };
  }

  private createGuidanceCard(entry: ConversationEntry): GuidanceCard {
    return {
      focus: entry.focus,
      id: entry.id,
      requestedAt: entry.createdAt,
      mode: entry.mode ?? "manual",
      assistanceDepth: entry.assistanceDepth ?? entry.requestPlan?.assistanceDepth ?? "low",
      slashCommand: entry.slashCommand ?? entry.requestPlan?.slashCommand,
      slashCommandScope: entry.slashCommandScope ?? entry.requestPlan?.slashCommandScope,
      providerId: entry.providerId,
      modelId: entry.modelId,
      modelLabel: entry.modelLabel,
      text: entry.text,
      basedOn: entry.basedOn ?? { diagnosticsSummary: [] },
      requestPlan: entry.requestPlan ?? {
        kind: entry.kind,
        assistanceDepth: entry.assistanceDepth,
        slashCommand: entry.slashCommand,
        slashCommandScope: entry.slashCommandScope,
        categories: [],
        targetFiles: [],
        excludedGlobs: [],
        estimatedSizeText: "0 B / 0カテゴリ"
      }
    };
  }

  private getStreamAdditionalContext(state: NavigatorSessionState): string | undefined {
    return state.screen === "main" ? undefined : state.activeAdditionalContext;
  }

  private getVisibleAdditionalContext(state: NavigatorSessionState): string | undefined {
    return state.screen === "main"
      ? state.pendingAdditionalContext ?? state.activeAdditionalContext
      : state.activeAdditionalContext ?? state.pendingAdditionalContext;
  }

  private getGuidanceAdditionalContext(state: NavigatorSessionState): string | undefined {
    return state.screen === "main"
      ? state.pendingAdditionalContext ?? state.activeAdditionalContext
      : state.activeAdditionalContext;
  }

  private isActiveDocument(uri: vscode.Uri): boolean {
    const activeDocument = vscode.window.activeTextEditor?.document;
    return Boolean(activeDocument && activeDocument.uri.toString() === uri.toString());
  }

  private hasActiveDocumentDiagnosticChange(uris: readonly vscode.Uri[]): boolean {
    const activeDocument = vscode.window.activeTextEditor?.document;
    if (!activeDocument) {
      return false;
    }

    return uris.some((uri) => uri.toString() === activeDocument.uri.toString());
  }

  private createInitialState(): NavigatorSessionState {
    const connectionState = this.connectionService.getState();

    return {
      screen: resolveHomeScreen(connectionState),
      screenHistory: [],
      connectionState,
      requestState: "idle",
      mode: "manual",
      assistanceDepth: "low",
      autoAdvice: {
        enabled: false,
        paused: false,
        waitingForIdle: false,
        idleRemainingMs: 0,
        cooldownRemainingMs: 0
      },
      contextPreview: {
        diagnosticsSummary: []
      },
      conversationStreams: [],
      conversationHistory: [],
      knowledgeQuery: "",
      activeAdditionalContext: undefined,
      pendingAdditionalContext: undefined
    };
  }

  private createId(): string {
    return randomUUID();
  }
}
