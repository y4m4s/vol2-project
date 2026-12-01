import { ConfirmDeleteButton } from "../webview/components/ConfirmDeleteButton";
import { useEffect, useState } from "react";
import { PageHeader, PageTitleWithIcon } from "../webview/components/BackHeader";
import { ProviderLogo } from "../webview/components/ProviderLogo";
import { RoutingSettings } from "../webview/components/RoutingSettings";
import { AutoModeIcon } from "../webview/components/AutoModeIcon";
import { LearningProfileSettings, type LearningProfileDraft } from "../webview/components/LearningProfileSettings";
import { SettingTitle } from "../webview/components/SettingTitle";
import { DEFAULT_LEARNING_PROFILE } from "../../shared/learningProfile";
import { applyRoutingModeSelection, normalizeRoutingSettings, PROVIDER_LABELS, routingConnectionProviderIds } from "../../shared/providerRouting";
import { useApp } from "../webview/state/AppContext";
import { useAutoResizeTextarea } from "../webview/hooks/useAutoResizeTextarea";
import { formatTokenCount } from "../webview/utils/formatUsage";
import type {
  AdviceMode,
  AiProviderId,
  AssistanceDepth,
  CopilotModelOption,
  LmStudioModelOption,
  LmStudioServerViewData,
  OrcaRouterModelOption
} from "../../shared/types";

const IDLE_DELAY_OPTIONS = [5, 10, 15];
const REQUEST_INTERVAL_OPTIONS = [20, 60, 180];
const DAILY_TOKEN_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 50_000, label: "節約 5万" },
  { value: 100_000, label: "標準 10万" },
  { value: 200_000, label: "多め 20万" },
  { value: 0, label: "無制限" }
];
const MODE_OPTIONS: Array<{ value: AdviceMode; label: string }> = [
  { value: "manual", label: "必要時" },
  { value: "always", label: "常時" }
];
const DEPTH_OPTIONS: Array<{ value: AssistanceDepth; label: string }> = [
  { value: "low", label: "低" },
  { value: "high", label: "高" }
];

export function S06Settings() {
  const { viewModel, send } = useApp();
  const settings = viewModel?.settings;
  const savedRouting = JSON.stringify(normalizeRoutingSettings(settings?.routing));
  const [routing, setRouting] = useState(() => normalizeRoutingSettings(settings?.routing));
  useEffect(() => { setRouting(normalizeRoutingSettings(JSON.parse(savedRouting))); }, [savedRouting, viewModel?.settingsRevision]);

  const savedProviderId = settings?.providerId ?? "copilot";
  const savedDefaultMode = settings?.defaultMode ?? "manual";
  const savedDefaultAssistanceDepth = settings?.defaultAssistanceDepth ?? "low";
  const savedCopilotModelId = settings?.copilotModelId ?? "auto";
  const savedOllamaBaseUrl = settings?.ollamaBaseUrl ?? "http://localhost:11434";
  const savedOllamaModelKey = settings?.ollamaModelKey ?? "";
  const savedLmStudioModelKey = settings?.lmStudioModelKey ?? "";
  const savedOrcaRouterModelId = settings?.orcaRouterModelId ?? "orcarouter/free";
  const savedIdleDelaySec = settings ? normalizeIdleDelaySec(settings.idleDelayMs / 1000) : 10;
  const savedRequestIntervalSec = settings ? normalizeRequestIntervalSec(settings.requestIntervalMs / 1000) : 60;
  const savedDailyTokenLimit = settings ? normalizeDailyTokenLimit(settings.dailyTokenLimit) : 100_000;
  const savedExcludeGlobs = settings?.excludedGlobs.join("\n") ?? "";

  const [providerId, setProviderId] = useState<AiProviderId>(savedProviderId);
  const [defaultMode, setDefaultMode] = useState<AdviceMode>(savedDefaultMode);
  const [defaultAssistanceDepth, setDefaultAssistanceDepth] = useState<AssistanceDepth>(savedDefaultAssistanceDepth);
  const [copilotModelId, setCopilotModelId] = useState(savedCopilotModelId);
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState(savedOllamaBaseUrl);
  const [ollamaModelKey, setOllamaModelKey] = useState(savedOllamaModelKey);
  const [ollamaRefreshKey, setOllamaRefreshKey] = useState(0);
  const [lmStudioModelKey, setLmStudioModelKey] = useState(savedLmStudioModelKey);
  const [orcaRouterModelId, setOrcaRouterModelId] = useState(savedOrcaRouterModelId);
  const [orcaRouterApiKey, setOrcaRouterApiKey] = useState("");
  const [orcaRouterModelQuery, setOrcaRouterModelQuery] = useState("");
  const [idleDelaySec, setIdleDelaySec] = useState(savedIdleDelaySec);
  const [requestIntervalSec, setRequestIntervalSec] = useState(savedRequestIntervalSec);
  const [dailyTokenLimit, setDailyTokenLimit] = useState(savedDailyTokenLimit);
  const [excludeGlobs, setExcludeGlobs] = useState(savedExcludeGlobs);
  const excludeTextareaRef = useAutoResizeTextarea(excludeGlobs);
  // 学習プロファイルは別の保存先（globalState）なので、設定とは別に変更を追跡して保存する。
  const savedLearningProfile = JSON.stringify(toLearningProfileDraft(viewModel?.learningProfile));
  const [learningProfile, setLearningProfile] = useState<LearningProfileDraft>(() => JSON.parse(savedLearningProfile));
  useEffect(() => { setLearningProfile(JSON.parse(savedLearningProfile)); }, [savedLearningProfile]);
  const hasLearningProfileChanges = JSON.stringify(learningProfile) !== savedLearningProfile;
  const providerSettingsIds = routing.mode === "automatic"
    ? routingConnectionProviderIds(routing)
    : [providerId];
  const showCopilotSettings = providerSettingsIds.includes("copilot");
  const showOllamaSettings = providerSettingsIds.includes("ollama");
  const showLmStudioSettings = providerSettingsIds.includes("lmStudio");
  const showOrcaRouterSettings = providerSettingsIds.includes("orcaRouter");
  const lmStudioModelOptions = viewModel?.lmStudioModelOptions ?? [];
  const testedProviderModels = viewModel?.testedProviderModels ?? [];
  const ollamaConnectedModel = testedProviderModels.find(model => model.providerId === "ollama");
  const lmStudioConnectedModel = testedProviderModels.find(model => model.providerId === "lmStudio");
  const orcaRouterModelOptions = viewModel?.orcaRouterModelOptions ?? [];
  const orcaRouterApiKeyConfigured = viewModel?.orcaRouterApiKeyConfigured ?? false;
  const lmStudioServer = viewModel?.lmStudioServer ?? {
    state: "checking" as const,
    canStart: false,
    canStop: false,
    message: "LM Studio サーバーの状態を確認しています…"
  };

  useEffect(() => {
    setProviderId(savedProviderId);
    setDefaultMode(savedDefaultMode);
    setDefaultAssistanceDepth(savedDefaultAssistanceDepth);
    setCopilotModelId(savedCopilotModelId);
    setLmStudioModelKey(savedLmStudioModelKey);
    setOllamaBaseUrl(savedOllamaBaseUrl);
    setOllamaModelKey(savedOllamaModelKey);
    setOrcaRouterModelId(savedOrcaRouterModelId);
    setIdleDelaySec(savedIdleDelaySec);
    setRequestIntervalSec(savedRequestIntervalSec);
    setDailyTokenLimit(savedDailyTokenLimit);
    setExcludeGlobs(savedExcludeGlobs);
  }, [savedOllamaBaseUrl, savedOllamaModelKey, savedProviderId, savedDefaultMode, savedDefaultAssistanceDepth, savedCopilotModelId, savedLmStudioModelKey, savedOrcaRouterModelId, savedIdleDelaySec, savedRequestIntervalSec, savedDailyTokenLimit, savedExcludeGlobs, viewModel?.settingsRevision]);

  useEffect(() => {
    if (
      showLmStudioSettings &&
      lmStudioModelOptions.length > 0 &&
      !lmStudioModelOptions.some((option) => option.key === lmStudioModelKey)
    ) {
      setLmStudioModelKey(lmStudioModelOptions[0].key);
    }
  }, [showLmStudioSettings, lmStudioModelKey, lmStudioModelOptions]);

  useEffect(() => {
    if (!showOllamaSettings) return;
    const timer = setTimeout(() => send({ type: "refreshOllamaModels", baseUrl: ollamaBaseUrl }), 400);
    return () => clearTimeout(timer);
  }, [showOllamaSettings, ollamaBaseUrl, ollamaRefreshKey, send]);

  let ollamaOrigin: string | undefined;
  try { ollamaOrigin = new URL(ollamaBaseUrl).origin; } catch { /* The host reports invalid URLs. */ }
  const ollamaModelOptions = ollamaOrigin && viewModel?.ollamaModelsBaseUrl === ollamaOrigin
    ? viewModel?.ollamaModelOptions ?? [] : [];
  const localProvidersWithModels: AiProviderId[] = [
    ...(lmStudioModelOptions.length > 0 ? ["lmStudio" as const] : []),
    ...(ollamaModelOptions.length > 0 ? ["ollama" as const] : [])
  ];
  const hasSettingsChanges =
    JSON.stringify(routing) !== savedRouting ||
    ollamaBaseUrl !== savedOllamaBaseUrl || ollamaModelKey !== savedOllamaModelKey ||
    providerId !== savedProviderId ||
    defaultMode !== savedDefaultMode ||
    defaultAssistanceDepth !== savedDefaultAssistanceDepth ||
    copilotModelId !== savedCopilotModelId ||
    lmStudioModelKey !== savedLmStudioModelKey ||
    orcaRouterModelId !== savedOrcaRouterModelId ||
    idleDelaySec !== savedIdleDelaySec ||
    requestIntervalSec !== savedRequestIntervalSec ||
    dailyTokenLimit !== savedDailyTokenLimit ||
    normalizeExcludeGlobs(excludeGlobs) !== normalizeExcludeGlobs(savedExcludeGlobs);
  const hasPendingChanges = hasSettingsChanges || hasLearningProfileChanges;
  const stopBlockedByPendingChanges =
    hasSettingsChanges && savedProviderId === "lmStudio" && lmStudioServer.canStop;
  const lmStudioServerRunning = lmStudioServer.state === "running";

  function handleSave() {
    if (hasLearningProfileChanges) {
      send({ type: "saveLearningProfile", profile: learningProfile });
    }
    // 学習プロファイルだけを変えたときは、接続の再確認を伴う設定保存を送らない。
    if (!hasSettingsChanges) return;
    send({
      type: "saveSettings",
      payload: {
        routing,
        providerId,
        defaultMode,
        defaultAssistanceDepth,
        copilotModelId: copilotModelId === "auto" ? undefined : copilotModelId,
        lmStudioModelKey: lmStudioModelKey || undefined,
        ollamaBaseUrl,
        ollamaModelKey: ollamaModelKey || undefined,
        orcaRouterModelId,
        idleDelaySec,
        requestIntervalSec,
        dailyTokenLimit,
        excludeGlobs
      }
    });
  }

  function handleRevertDraft() {
    setLearningProfile(JSON.parse(savedLearningProfile));
    setRouting(normalizeRoutingSettings(JSON.parse(savedRouting)));
    setProviderId(savedProviderId);
    setDefaultMode(savedDefaultMode);
    setDefaultAssistanceDepth(savedDefaultAssistanceDepth);
    setCopilotModelId(savedCopilotModelId);
    setLmStudioModelKey(savedLmStudioModelKey);
    setOllamaBaseUrl(savedOllamaBaseUrl);
    setOllamaModelKey(savedOllamaModelKey);
    setOrcaRouterModelId(savedOrcaRouterModelId);
    setIdleDelaySec(savedIdleDelaySec);
    setRequestIntervalSec(savedRequestIntervalSec);
    setDailyTokenLimit(savedDailyTokenLimit);
    setExcludeGlobs(savedExcludeGlobs);
  }

  function handleProviderChange(nextProviderId: AiProviderId) {
    setProviderId(nextProviderId);
    if (
      nextProviderId === "lmStudio" &&
      lmStudioModelOptions.length > 0 &&
      !lmStudioModelOptions.some((option) => option.key === lmStudioModelKey)
    ) {
      setLmStudioModelKey(lmStudioModelOptions[0].key);
    }
  }

  return (
    <div className={`s06-root ${hasPendingChanges ? "with-savebar" : ""}`}>
      <div className="s06-sticky-top">
        <PageHeader
          title={<PageTitleWithIcon icon="settings">設定</PageTitleWithIcon>}
          navIcons={[
            { icon: "history", title: "会話履歴", onClick: () => send({ type: "navigate", screen: "history" }) },
            { icon: "book", title: "ナレッジ", onClick: () => send({ type: "navigate", screen: "knowledge" }) },
            { icon: "add_comment", title: "新しい相談", onClick: () => send({ type: "navigate", screen: "main" }) },
          ]}
        />
      </div>

      <div className="settings-section">
        <span className="material-symbols-outlined">hub</span> AI 接続
      </div>

      <div className="setting-item routing-setting-item">
        <SettingTitle
          iconNode={<AutoModeIcon className="setting-title-icon setting-title-svg-icon" />}
          endControl={<RoutingToggle
            checked={routing.mode === "automatic"}
            disabled={viewModel?.isBusy ?? false}
            onChange={() => setRouting(applyRoutingModeSelection(
              routing,
              routing.mode === "automatic" ? "manual" : "automatic",
              providerId,
              viewModel?.testedProviderIds ?? []
            ))}
          />}
          help="オンにすると、接続確認済みの候補からNaviComが接続先を選びます。オフでは手動で接続先を選びます。変更は画面下部の保存ボタンを押したあとに反映されます。"
        >
          プロバイダーの自動切り替え
        </SettingTitle>
        <div className="setting-desc">初期設定はオフです。必要な場合だけオンにできます。</div>
        <RoutingSettings value={routing} onChange={setRouting} tested={viewModel?.testedProviderIds ?? []}
          connection={viewModel?.routingProviderConnection}
          localProvidersWithModels={localProvidersWithModels}
          disabled={viewModel?.isBusy ?? false} />
      </div>

      {routing.mode === "manual" && (
      <div className="setting-item">
        <SettingTitle
          icon="cable"
          help="回答生成に使うAIプロバイダーを選びます。変更は画面下部の保存ボタンを押したあとに反映されます。"
        >
          接続先
        </SettingTitle>
        <div className="setting-desc">助言を生成する AI を選択します。</div>
        <ProviderButtonGroup value={providerId} onChange={handleProviderChange} />
      </div>
      )}

      {showCopilotSettings && (
        <>
          <ProviderSettingsHeading providerId="copilot" />
          <div className="setting-item">
          <SettingTitle
            iconNode={<ProviderLogo providerId="copilot" className="setting-title-provider-logo" />}
            help="GitHub Copilotで使用するモデルを選びます。「自動」ではCopilotの自動モデルルーティングに選択を任せます。"
          >
            使用モデル
          </SettingTitle>
          <div className="setting-desc">
            自動では GitHub Copilot の自動モデルルーティングを使用します
            <br />
            文脈上限は、一度に参照できる入力文脈量の目安です
          </div>
          <ModelButtonGroup
            value={copilotModelId}
            onChange={setCopilotModelId}
            options={viewModel?.copilotModelOptions ?? []}
          />
          </div>
        </>
      )}

      {showOllamaSettings && (
        <>
          <ProviderSettingsHeading providerId="ollama" />
          <div className="setting-item">
            <label className="setting-title" htmlFor="ollama-endpoint">接続先URL</label>
            <input id="ollama-endpoint" className="ollama-endpoint-input" type="url" value={ollamaBaseUrl} maxLength={2000}
              onChange={event => { setOllamaBaseUrl(event.target.value); setOllamaModelKey(""); }} />
            <div className="setting-desc">Ollamaはご自身でインストール・起動し、モデルを事前にインストールしてください。NaviComは自動起動しません。</div>
          </div>
          <div className="setting-item">
            <SettingTitle iconNode={<ProviderLogo providerId="ollama" className="setting-title-provider-logo" />} help="Ollamaにインストール済みのモデルから選択します。">使用モデル</SettingTitle>
            <div className="setting-desc" role="status">
              {ollamaConnectedModel
                ? `接続確認済みモデル: ${ollamaConnectedModel.modelLabel}`
                : viewModel?.ollamaStatus}
            </div>
            {ollamaModelKey && !ollamaModelOptions.some(option => option.key === ollamaModelKey) && (
              <div className="setting-desc">選択したモデルが一覧にありません。接続先を確認し、モデルを選び直してください。</div>
            )}
            <LmStudioModelButtonGroup value={ollamaModelKey} options={ollamaModelOptions}
              disabled={viewModel?.isBusy ?? false} onChange={setOllamaModelKey} />
            <button type="button" className="btn-gray lmstudio-refresh-models"
              disabled={viewModel?.isBusy} onClick={() => setOllamaRefreshKey(key => key + 1)}>
              <span className="material-symbols-outlined" aria-hidden="true">refresh</span>モデル一覧を更新
            </button>
          </div>
        </>
      )}

      {showLmStudioSettings && (
        <>
          <ProviderSettingsHeading providerId="lmStudio" />
          <LmStudioServerControl
            server={lmStudioServer}
            stopBlockedByPendingChanges={stopBlockedByPendingChanges}
            onRefresh={() => send({ type: "refreshLmStudioServerStatus" })}
            onStart={() => send({ type: "startLmStudioServer" })}
            onStop={() => send({ type: "stopLmStudioServer" })}
            onUseRunningPort={() => send({ type: "useLmStudioRunningPort" })}
            onRestartConfiguredPort={() => send({ type: "restartLmStudioOnConfiguredPort" })}
          />

          <div className="setting-item">
            <SettingTitle
              iconNode={<ProviderLogo providerId="lmStudio" className="setting-title-provider-logo" />}
              help="LM Studioでロード済みのモデルから、NaviComが使用するモデルを1つ選びます。一覧にない場合はLM Studioでモデルをロードしてから更新してください。"
            >
              使用モデル
            </SettingTitle>
            <div className="setting-desc lmstudio-model-note">
              {lmStudioConnectedModel
                ? `接続確認済みモデル: ${lmStudioConnectedModel.modelLabel}`
                : "LM Studio で現在ロード中のモデルをすべて表示し、使用する1つを選択します。"}
            </div>
            <LmStudioModelButtonGroup
              value={lmStudioModelKey}
              options={lmStudioModelOptions}
              disabled={!lmStudioServerRunning}
              onChange={setLmStudioModelKey}
            />
            {lmStudioModelOptions.length === 0 && (
              <div className="setting-desc lmstudio-model-empty">
                {lmStudioServerRunning
                  ? "使用できるモデルを取得できませんでした。LM Studioでモデルをロードしてから一覧を更新してください。"
                  : "LM Studio サーバーを起動すると、ロード中のモデルを取得できます。"}
              </div>
            )}
            <button
              type="button"
              className="btn-gray lmstudio-refresh-models"
              disabled={!lmStudioServerRunning}
              onClick={() => send({ type: "refreshLmStudioModels" })}
            >
              <span className="material-symbols-outlined" aria-hidden="true">refresh</span>
              モデル一覧を更新
            </button>
          </div>
        </>
      )}

      {showOrcaRouterSettings && (
        <>
          <ProviderSettingsHeading providerId="orcaRouter" />
          <div className="setting-item">
            <SettingTitle
              icon="key"
              help="OrcaRouterのAPIキーをVS Codeの暗号化ストレージへ保存します。保存済みのキーそのものは、この画面にも再表示されません。"
            >
              APIキー
            </SettingTitle>
            <div className="setting-desc">
              APIキーをVS Codeの暗号化ストレージに保存し、モデル一覧を自動取得します。<br />
              保存した値は画面へ再表示しません。
            </div>
            <div className={`orcarouter-key-status ${orcaRouterApiKeyConfigured ? "configured" : "missing"}`}>
              <span className="material-symbols-outlined" aria-hidden="true">
                {orcaRouterApiKeyConfigured ? "check_circle" : "warning"}
              </span>
              {orcaRouterApiKeyConfigured ? "APIキー設定済み" : "APIキー未設定"}
            </div>
            <input
              className="orcarouter-key-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={orcaRouterApiKeyConfigured ? "新しいキーで置き換える" : "sk-orca-..."}
              value={orcaRouterApiKey}
              onChange={(event) => setOrcaRouterApiKey(event.target.value)}
            />
            <div className="orcarouter-key-actions">
              <button
                type="button"
                className="btn-gray"
                disabled={!orcaRouterApiKey.trim().startsWith("sk-orca-") || orcaRouterApiKey.trim().length <= "sk-orca-".length}
                onClick={() => {
                  send({ type: "setOrcaRouterApiKey", apiKey: orcaRouterApiKey.trim() });
                  setOrcaRouterApiKey("");
                }}
              >
                <span className="material-symbols-outlined" aria-hidden="true">save</span>
                キーを保存
              </button>
              {orcaRouterApiKeyConfigured && (
                <button type="button" className="btn-gray" onClick={() => send({ type: "deleteOrcaRouterApiKey" })}>
                  <span className="material-symbols-outlined" aria-hidden="true">delete</span>
                  キーを削除
                </button>
              )}
            </div>
          </div>

          <div className="setting-item">
            <SettingTitle
              iconNode={<ProviderLogo providerId="orcaRouter" className="setting-title-provider-logo" />}
              help="OrcaRouter経由で回答生成に使うモデルまたはルーターを選びます。Free Routerは無料枠内のモデルだけを選択します。"
            >
              使用モデル
            </SettingTitle>
            <div className="setting-desc">
              {orcaRouterApiKeyConfigured
                ? "Free Routerは無料容量だけを使い、有料モデルへ自動移行しません。"
                : "APIキーを保存すると、Free Router・Auto Routerと利用可能なモデルを選択できます。"}
            </div>
            {orcaRouterApiKeyConfigured ? (
              <>
                <input
                  className="orcarouter-model-search"
                  type="search"
                  placeholder="モデルID・プロバイダで検索"
                  value={orcaRouterModelQuery}
                  onChange={(event) => setOrcaRouterModelQuery(event.target.value)}
                />
                <OrcaRouterModelButtonGroup
                  value={orcaRouterModelId}
                  options={orcaRouterModelOptions}
                  query={orcaRouterModelQuery}
                  onChange={setOrcaRouterModelId}
                />
                <button
                  type="button"
                  className="btn-gray orcarouter-refresh-models"
                  onClick={() => send({ type: "refreshOrcaRouterModels" })}
                >
                  <span className="material-symbols-outlined" aria-hidden="true">refresh</span>
                  モデル一覧を更新
                </button>
                {(viewModel?.providerId !== "orcaRouter" || viewModel.connectionState !== "connected") && !hasPendingChanges && (
                  <button
                    type="button"
                    className="btn-gray orcarouter-connect"
                    onClick={() => send({ type: "connect", providerId: "orcaRouter" })}
                  >
                    <span className="material-symbols-outlined" aria-hidden="true">power</span>
                    OrcaRouterに接続
                  </button>
                )}
              </>
            ) : (
              <div className="setting-desc orcarouter-model-empty">
                APIキー未設定のため、モデル候補はまだ表示されません。
              </div>
            )}
          </div>

          {viewModel?.providerId === "orcaRouter" && (
            <div className="setting-item">
              <SettingTitle
                icon="payments"
                help="本日NaviComからOrcaRouterへ送ったリクエストとトークンの概算です。表示料金は応答時点の記録であり、確定請求額ではありません。"
              >
                OrcaRouterの本日利用量
              </SettingTitle>
              <dl className="orcarouter-usage-summary">
                <div>
                  <dt>リクエスト数</dt>
                  <dd>{viewModel.usageToday.requestCount.toLocaleString()}<span>回</span></dd>
                </div>
                <div>
                  <dt>使用トークン</dt>
                  <dd>{formatTokenCount(viewModel.usageToday.totalTokens)}<span>トークン</span></dd>
                </div>
                <div className="orcarouter-usage-cost">
                  <dt>応答時点の記録料金</dt>
                  <dd>{viewModel.usageToday.recordedCostText ?? "未取得"}</dd>
                </div>
              </dl>
              <div className="setting-desc">
                {viewModel.usageToday.recordedCostText
                  ? "記録料金は確定請求額ではありません。"
                  : "料金情報はプロバイダー応答に含まれていません。"}
              </div>
              <div className="setting-desc">
                サブスクリプションとモデル利用料金は別です。請求額とキーの予算上限はOrcaRouter管理画面で確認・設定してください。
              </div>
            </div>
          )}

          <div className="setting-item orcarouter-data-note">
            <SettingTitle
              icon="cloud_upload"
              help="OrcaRouter利用時に外部へ送られる情報と、Guardrail／Firewallの適用範囲を説明しています。機密情報を扱う前に確認してください。"
            >
              外部送信
            </SettingTitle>
            <div className="setting-desc">
              回答生成などに使う現在の質問、ワークスペース内のコード断片、診断情報、ファイル名・ディレクトリ構造、追加コンテキスト、再利用ナレッジのタイトル・要約、評価理由からローカル生成した定型フィードバック傾向は、OrcaRouterと選択された上流モデル事業者へ送信されます。過去の会話履歴とフィードバックの補足コメントは回答生成へ送信せず、除外設定に一致するファイル本文も送信しません。ナレッジ作成時だけ、保存対象回答の周辺メッセージを整理用に送信します。
            </div>
            <div className="setting-desc">
              NaviComはOrcaRouterのGuardrail／Firewallを自動設定しません。GuardrailはOrcaRouter側で有効なポリシーを設定・適用した場合に機能します。現在の連携はツール呼び出しを送らないため、Firewallのツール実行制御は利用しません。
            </div>
          </div>
        </>
      )}

      <div className="settings-scope-heading">共通設定</div>
      <div className="setting-desc">以下は、どのプロバイダーでも共通で使用する設定です。</div>
      <div className="settings-section">
        <span className="material-symbols-outlined" aria-hidden="true">tune</span> モード設定
      </div>

      <div className="setting-item">
        <SettingTitle
          icon="toggle_on"
          help="新しい相談を始めたときの動作を選びます。「必要時」は手動相談のみ、「常時」は操作状況に応じた自動助言も有効にします。"
        >
          初期モード
        </SettingTitle>
        <div className="setting-desc">相談開始時に使用するモードです</div>
        <ModeButtonGroup value={defaultMode} onChange={setDefaultMode} />
      </div>

      <div className="setting-item">
        <SettingTitle
          icon="travel_explore"
          help="手動相談でAIへ渡す調査範囲と、回答の詳しさを選びます。「高」では関連ファイルやディレクトリ構造も参照するため、処理時間と使用量が増える場合があります。"
        >
          推論強度
        </SettingTitle>
        <div className="setting-desc">手動相談で使う調査範囲と助言の詳しさです。<br />高では関連ファイルとディレクトリ構造も参照します</div>
        <DepthButtonGroup value={defaultAssistanceDepth} onChange={setDefaultAssistanceDepth} />
      </div>

      <div className="settings-section">
        <span className="material-symbols-outlined" aria-hidden="true">account_circle</span> 学習プロファイル
      </div>

      {viewModel?.learningHistory && <div className="setting-item">
        <div className="setting-desc">学習支援の履歴: 比較への反応 {viewModel.learningHistory.reactions}件・解決したつまずき {viewModel.learningHistory.resolved}件（発生から解消までの経過時間: 合計 {Math.round(viewModel.learningHistory.totalDurationSec / 60)}分）</div>
        {viewModel.learningHistory.weakAreas.length > 0 && <div className="setting-desc">
          繰り返し発生した診断（2回以上解消）: {viewModel.learningHistory.weakAreas
            .map(area => `${area.code} ${area.count}回・平均${formatLearningDuration(area.averageDurationSec)}`).join(" / ")}
        </div>}
        <div className="setting-desc">経過時間には放置・中断を含みます。診断コードは発生元が異なっても合算され、習熟度や支援の効果を示すものではありません。</div>
        <ConfirmDeleteButton className="learning-dismissed-reset" ariaLabel="学習支援の履歴を削除" disabled={viewModel.requestState !== "idle"} onConfirm={() => send({ type: "clearLearningHistory" })} label="学習支援の履歴を削除" />
      </div>}
      <LearningProfileSettings
        value={learningProfile}
        onChange={setLearningProfile}
        dismissedCount={viewModel?.learningProfile?.dismissedConcepts.length ?? 0}
        onResetDismissed={() => {
          // 下書きではなく保存済みの値に対して、却下の一覧だけを空にする。
          const saved = toLearningProfileDraft(viewModel?.learningProfile);
          send({ type: "saveLearningProfile", profile: { ...saved, dismissedConcepts: [] } });
        }}
      />

      <div className="settings-section">
        <span className="material-symbols-outlined">speed</span> 助言の頻度
      </div>

      <ScheduleButtonGroup
        id="idleDelay"
        icon="timer"
        label="待ち時間"
        description="操作停止後、自動助言を出すまでの待ち時間です"
        options={IDLE_DELAY_OPTIONS}
        value={idleDelaySec}
        onChange={setIdleDelaySec}
      />

      <ScheduleButtonGroup
        id="requestInterval"
        icon="schedule"
        label="インターバル"
        description="自動助言を出してから次の自動助言までの最短間隔です。長くするほどトークン消費を抑えられます"
        options={REQUEST_INTERVAL_OPTIONS}
        value={requestIntervalSec}
        onChange={setRequestIntervalSec}
      />

      <div className="settings-section">
        <span className="material-symbols-outlined">data_usage</span> 利用量
      </div>

      {/* 上限は接続先を問わず適用する。実費が出る OrcaRouter にこそガードが要るため。 */}
      <div className="setting-item">
        <SettingTitle
          icon="data_usage"
          help="NaviComが記録した1日分の入出力トークンに上限を設けます。上限到達後は自動助言を停止しますが、プロバイダー側の請求上限を設定する機能ではありません。"
        >
          NaviCom内の概算使用量ガード
        </SettingTitle>
        <div className="setting-desc">
          NaviComが数えた入出力トークンの合計です。接続先を問わず、上限に達すると自動助言を一時停止します（手動相談は警告のみ）。実際の請求額やAI Creditsとは一致しません
          {viewModel?.providerId === providerId && viewModel.usageToday && (
            <>
              <br />
              今日の利用: {viewModel.usageToday.requestCount}回 / 約{formatTokenCount(viewModel.usageToday.totalTokens)}トークン
              {viewModel.usageToday.recordedCostText && (
                <>（応答時点の記録料金 {viewModel.usageToday.recordedCostText}、確定請求額ではありません）</>
              )}
            </>
          )}
        </div>
        <TokenLimitButtonGroup
          value={dailyTokenLimit}
          onChange={setDailyTokenLimit}
        />
      </div>

      <div className="settings-section">
        <span className="material-symbols-outlined">block</span> 除外設定
      </div>

      <div className="setting-item">
        <SettingTitle
          icon="shield_lock"
          help="認証情報や巨大ファイルなどをAIの参照対象から守るため、NaviComが常に適用する除外パターンです。この一覧は編集できません。"
        >
          保護済みパターン
        </SettingTitle>
        <div className="setting-desc">機密性やサイズの観点から常に除外されるパターンです</div>
        <div className="protected-exclude-list">
          {settings?.protectedExcludedGlobs.join("\n") ?? ""}
        </div>
      </div>

      <div className="setting-item">
        <SettingTitle
          icon="playlist_remove"
          htmlFor="excludeGlobs"
          help="AIへ渡したくないファイルやフォルダーをglobパターンで1行ずつ指定します。例: **/tmp/** や **/*.secret"
        >
          追加除外パターン (glob)
        </SettingTitle>
        <div className="setting-desc">ワークスペースで追加除外したいパターンを1行ずつ入力します</div>
        <div className="exclude-textarea">
          <textarea
            ref={excludeTextareaRef}
            id="excludeGlobs"
            placeholder="例: **/tmp/**"
            rows={3}
            value={excludeGlobs}
            onChange={(event) => setExcludeGlobs(event.target.value)}
          />
        </div>
      </div>

      <div className="s06-actions">
        <SettingTitle
          icon="restart_alt"
          help="保存済みのNaviCom設定を初期値へ戻します。除外パターンなど、この画面で変更した設定もリセットされます。"
        >
          初期化
        </SettingTitle>
        <div className="setting-desc">保存済みの設定を初期値に戻します</div>
        <button className="btn-gray" onClick={() => send({ type: "resetSettings" })}>
          <span className="material-symbols-outlined">restart_alt</span>
          初期値に戻す
        </button>
      </div>

      <div className="s06-attribution">
        Orca icon by{" "}
        <a
          href="https://icons8.com/icon/iAYdQa49uN11/orca"
          target="_blank"
          rel="noreferrer"
        >
          Icons8
        </a>
      </div>

      {hasPendingChanges && (
        <div className="s06-savebar">
          <div className="s06-savebar-copy">
            <span className="material-symbols-outlined">edit</span>
            <div>
              <div className="s06-savebar-title">変更があります</div>
              <div className="s06-savebar-desc">保存するとこの画面の設定に反映されます</div>
            </div>
          </div>

          <div className="s06-savebar-actions">
            <button className="btn-gray s06-revert-btn" onClick={handleRevertDraft}>
              元に戻す
            </button>
            <button className="s06-save-btn" onClick={handleSave}>
              <span className="material-symbols-outlined">save</span>
              保存
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ProviderSettingsHeading({ providerId }: { providerId: AiProviderId }) {
  return (
    <div className="settings-section">
      {providerId === "lmStudio" ? (
        <ProviderLogo providerId="lmStudio" className="settings-section-provider-logo" />
      ) : (
        <span className="material-symbols-outlined" aria-hidden="true">tune</span>
      )}
      {PROVIDER_LABELS[providerId]} の設定
    </div>
  );
}

function formatLearningDuration(seconds: number): string {
  return seconds < 60 ? `${seconds}秒` : `${Math.round(seconds / 60)}分`;
}

function toLearningProfileDraft(profile?: LearningProfileDraft): LearningProfileDraft {
  const source = profile ?? DEFAULT_LEARNING_PROFILE;
  return {
    knownLanguages: source.knownLanguages.map((item) => item.level ? { languageId: item.languageId, level: item.level } : { languageId: item.languageId }),
    comparisonMode: source.comparisonMode,
    stuckDetectionEnabled: source.stuckDetectionEnabled ?? false,
    stuckInterventionEnabled: source.stuckInterventionEnabled ?? false,
    learningHistoryEnabled: source.learningHistoryEnabled ?? false
  };
}

function normalizeExcludeGlobs(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function normalizeIdleDelaySec(value: number): number {
  return IDLE_DELAY_OPTIONS.reduce((nearest, option) =>
    Math.abs(option - value) < Math.abs(nearest - value) ? option : nearest
  );
}

function normalizeRequestIntervalSec(value: number): number {
  return REQUEST_INTERVAL_OPTIONS.reduce((nearest, option) =>
    Math.abs(option - value) < Math.abs(nearest - value) ? option : nearest
  );
}

function normalizeDailyTokenLimit(value: number): number {
  return DAILY_TOKEN_LIMIT_OPTIONS.reduce((nearest, option) =>
    Math.abs(option.value - value) < Math.abs(nearest.value - value) ? option : nearest
  , DAILY_TOKEN_LIMIT_OPTIONS[0]).value;
}

function ProviderButtonGroup({
  value,
  onChange
}: {
  value: AiProviderId;
  onChange: (value: AiProviderId) => void;
}) {
  const providers: Array<{ id: AiProviderId; label: string }> = [
    { id: "copilot", label: "GitHub Copilot" },
    { id: "lmStudio", label: "LM Studio" },
    { id: "ollama", label: "Ollama" },
    { id: "orcaRouter", label: "OrcaRouter" }
  ];
  return (
    <div className="settings-provider-picker">
      <div className="provider-options" role="group" aria-label="接続先">
        {providers.map((provider) => (
          <button
            key={provider.id}
            type="button"
            className={`settings-provider-option ${provider.id} ${value === provider.id ? "selected" : ""}`}
            title={provider.label}
            aria-label={provider.label}
            aria-pressed={value === provider.id}
            onClick={() => onChange(provider.id)}
          >
            <ProviderLogo providerId={provider.id} className="settings-provider-logo" />
          </button>
        ))}
      </div>
      <div className="settings-provider-selection" aria-live="polite">
        選択中：{providers.find((provider) => provider.id === value)?.label}
      </div>
    </div>
  );
}

function ModeButtonGroup({
  value,
  onChange
}: {
  value: AdviceMode;
  onChange: (value: AdviceMode) => void;
}) {
  return (
    <div className="choice-options mode-options" role="group" aria-label="初期モード">
      {MODE_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function DepthButtonGroup({
  value,
  onChange
}: {
  value: AssistanceDepth;
  onChange: (value: AssistanceDepth) => void;
}) {
  return (
    <div className="choice-options mode-options" role="group" aria-label="推論強度">
      {DEPTH_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function ScheduleButtonGroup({
  id,
  icon,
  label,
  description,
  options,
  value,
  onChange
}: {
  id: string;
  icon: string;
  label: string;
  description: string;
  options: number[];
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="schedule-group" role="group" aria-labelledby={`${id}-label`}>
      <div className="schedule-header">
        <div>
          <SettingTitle id={`${id}-label`} icon={icon} help={description}>{label}</SettingTitle>
          <div className="setting-desc">{description}</div>
        </div>
      </div>

      <div className="choice-options schedule-options">
        {options.map((option) => {
          const selected = option === value;
          return (
            <button
              key={option}
              type="button"
              className={`choice-option ${selected ? "selected" : ""}`}
              aria-pressed={selected}
              onClick={() => onChange(option)}
            >
              {option}秒
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ModelButtonGroup({
  value,
  onChange,
  options
}: {
  value: string;
  onChange: (value: string) => void;
  options: CopilotModelOption[];
}) {
  const selectedModelIsMissing = value !== "auto" && !options.some((option) => option.id === value);
  const modelOptions = selectedModelIsMissing
    ? [...options, { id: value, label: "指定モデル", tokenLimitText: "現在のモデル一覧にありません" }]
    : options;

  return (
    <div className="choice-options model-options" role="group" aria-label="使用モデル">
      <button
        type="button"
        className={`choice-option ${value === "auto" ? "selected" : ""}`}
        aria-pressed={value === "auto"}
        onClick={() => onChange("auto")}
      >
        <span className="model-option-name">自動</span>
        <span className="model-option-meta">Copilot 自動</span>
      </button>

      {modelOptions.map((option) => {
        const selected = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-pressed={selected}
            onClick={() => onChange(option.id)}
          >
            <span className="model-option-name">{option.label}</span>
            <span className="model-option-meta">{option.tokenLimitText}</span>
          </button>
        );
      })}
    </div>
  );
}

function LmStudioModelButtonGroup({
  value,
  options,
  disabled,
  onChange
}: {
  value: string;
  options: LmStudioModelOption[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  if (options.length === 0) {
    return null;
  }

  return (
    <div className="choice-options model-options lmstudio-model-options" role="radiogroup" aria-label="使用モデルを1つ選択">
      {options.map((option) => {
        const selected = option.key === value;
        return (
          <button
            key={option.key}
            type="button"
            role="radio"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(option.key)}
          >
            <span className="model-option-name">{option.label}</span>
            <span className="model-option-meta">{option.key}</span>
          </button>
        );
      })}
    </div>
  );
}

function OrcaRouterModelButtonGroup({
  value,
  options,
  query,
  onChange
}: {
  value: string;
  options: OrcaRouterModelOption[];
  query: string;
  onChange: (value: string) => void;
}) {
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = options.filter((option) =>
    !normalizedQuery || `${option.id} ${option.label} ${option.provider}`.toLowerCase().includes(normalizedQuery)
  );
  const selectedMissing = !options.some((option) => option.id === value);
  const visibleOptions: OrcaRouterModelOption[] = selectedMissing && (!normalizedQuery || value.toLowerCase().includes(normalizedQuery))
    ? [{ id: value, label: value, provider: "保存済み", isRouter: false }, ...filtered]
    : filtered;

  if (visibleOptions.length === 0) {
    return <div className="setting-desc orcarouter-model-empty">一致するモデルがありません。</div>;
  }

  return (
    <div className="choice-options model-options orcarouter-model-options" role="radiogroup" aria-label="OrcaRouterの使用モデルを1つ選択">
      {visibleOptions.map((option) => {
        const selected = option.id === value;
        const contextText = option.contextLength ? `${option.contextLength.toLocaleString()} tokens` : option.provider;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-checked={selected}
            onClick={() => onChange(option.id)}
          >
            <span className="model-option-name">{option.label}</span>
            <span className="model-option-meta">
              {option.id}<br />{contextText}
              <br />{option.billingCategory === "free"
                ? "無料枠（容量・回数制限あり）"
                : option.billingCategory === "metered"
                  ? "従量課金対象（選択先モデルにより料金が変わります）"
                  : "料金未取得（課金される可能性があります）"}
              {option.availabilityWarning && <><br /><span className="orcarouter-model-warning">注意: {option.availabilityWarning}</span></>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function RoutingToggle({ checked, disabled, onChange }: {
  checked: boolean;
  disabled: boolean;
  onChange(): void;
}) {
  return <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={`プロバイダーの自動切り替えを${checked ? "オフ" : "オン"}にする`}
    className={`routing-automatic-toggle ${checked ? "enabled" : ""}`}
    disabled={disabled}
    onClick={onChange}
  >
    <span className="routing-switch-track" aria-hidden="true">
      <span className="routing-switch-thumb" />
    </span>
  </button>;
}

function LmStudioServerControl({
  server,
  stopBlockedByPendingChanges,
  onRefresh,
  onStart,
  onStop,
  onUseRunningPort,
  onRestartConfiguredPort
}: {
  server: LmStudioServerViewData;
  stopBlockedByPendingChanges: boolean;
  onRefresh: () => void;
  onStart: () => void;
  onStop: () => void;
  onUseRunningPort: () => void;
  onRestartConfiguredPort: () => void;
}) {
  const isTransitioning = server.state === "checking" || server.state === "starting" || server.state === "stopping";
  const showStop = server.state === "running" ||
    server.state === "statusMismatch" ||
    server.state === "portMismatch" ||
    server.state === "authRequired" ||
    (server.state === "error" && server.canStop);
  const actionDisabled = showStop
    ? !server.canStop || stopBlockedByPendingChanges
    : !server.canStart;
  const statusIcon = LM_STUDIO_SERVER_ICONS[server.state].icon;
  const statusText = server.message ?? getLmStudioServerStatusText(server);
  const actionText = server.state === "starting"
    ? "起動しています…"
    : server.state === "stopping"
      ? "停止しています…"
      : server.state === "checking"
        ? "確認しています…"
        : showStop
          ? "サーバーを停止"
          : "サーバーを起動";
  const showRefresh = server.state === "cliUnavailable" || server.state === "portConflict" || server.state === "error";

  return (
    <div className="setting-item lmstudio-server-card" aria-busy={isTransitioning}>
      <SettingTitle
        icon="dns"
        help="NaviComからLM StudioのLocal Server APIを起動・停止します。GUIアプリとLocal Serverは別の状態です。停止すると、同じサーバーを使っているほかのアプリの接続にも影響します。"
      >
        LM Studio Local Server
      </SettingTitle>
      <div className={`lmstudio-server-status state-${server.state}`} aria-live="polite">
        <span
          className={`material-symbols-outlined lmstudio-server-status-icon${isTransitioning ? " is-spinning" : ""}`}
          aria-hidden="true"
        >
          {statusIcon}
        </span>
        <div className="lmstudio-server-status-copy">{statusText}</div>
      </div>
      <button
        type="button"
        className="btn-gray lmstudio-server-action"
        disabled={actionDisabled || isTransitioning}
        aria-disabled={actionDisabled || isTransitioning}
        onClick={showStop ? onStop : onStart}
      >
        <span
          className={`material-symbols-outlined${isTransitioning ? " is-spinning" : ""}`}
          aria-hidden="true"
        >
          {isTransitioning ? "progress_activity" : showStop ? "stop" : "power"}
        </span>
        {actionText}
      </button>
      {showStop && (
        <div className="setting-desc lmstudio-server-help">
          停止すると、ほかのアプリからの LM Studio 接続も切断されます。
        </div>
      )}
      {server.state === "portMismatch" && (
        <div className="lmstudio-server-mismatch-actions">
          <button type="button" className="lmstudio-server-refresh" onClick={onUseRunningPort}>
            実行中ポートへ切替
          </button>
          <button type="button" className="lmstudio-server-refresh" onClick={onRestartConfiguredPort}>
            設定ポートで再起動
          </button>
        </div>
      )}
      {showRefresh && (
        <button type="button" className="lmstudio-server-refresh" onClick={onRefresh}>
          <span className="material-symbols-outlined" aria-hidden="true">refresh</span>
          状態を再確認
        </button>
      )}
    </div>
  );
}

// Keep literal icon properties visible to check-icon-subset.mjs.
const LM_STUDIO_SERVER_ICONS: Record<LmStudioServerViewData["state"], { icon: string }> = {
  running: { icon: "check_circle" },
  statusMismatch: { icon: "warning" },
  stopped: { icon: "stop" },
  checking: { icon: "progress_activity" },
  starting: { icon: "progress_activity" },
  stopping: { icon: "progress_activity" },
  cliUnavailable: { icon: "key_off" },
  authRequired: { icon: "lock" },
  portConflict: { icon: "warning" },
  portMismatch: { icon: "sync" },
  error: { icon: "warning" }
};

function getLmStudioServerStatusText(server: LmStudioServerViewData): string {
  switch (server.state) {
    case "running":
      return `Local Server API 応答あり${server.port ? ` · localhost:${server.port}` : ""}`;
    case "statusMismatch":
      return "Local Server API と CLI の状態が一致していません。";
    case "stopped":
      return "停止中";
    case "starting":
      return "LM Studio サーバーを起動しています…";
    case "stopping":
      return "LM Studio サーバーを停止しています…";
    case "checking":
      return "LM Studio サーバーの状態を確認しています…";
    case "cliUnavailable":
      return "LM Studio CLI が見つかりません。";
    case "authRequired":
      return "LM Studio 側で API 認証が有効です。";
    case "portConflict":
      return "接続ポートが別のアプリで使用されています。";
    case "portMismatch":
      return "設定ポートと実行中ポートが一致していません。";
    case "error":
    default:
      return "LM Studio サーバーを操作できませんでした。";
  }
}

function TokenLimitButtonGroup({
  value,
  onChange
}: {
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="choice-options mode-options" role="group" aria-label="NaviCom内の1日の概算トークン上限">
      {DAILY_TOKEN_LIMIT_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            className={`choice-option ${selected ? "selected" : ""}`}
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
          >
            <span>{option.label}</span>
            {option.value > 0 && <span className="choice-option-sub">トークン</span>}
          </button>
        );
      })}
    </div>
  );
}
