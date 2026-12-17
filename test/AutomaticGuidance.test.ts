import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import type * as vscode from "vscode";
import { SingleFlightGate } from "../src/services/SingleFlightGate";
import type { AutoAdviceTriggerEvent } from "../src/services/AdviceScheduler";
import type { GuidanceRequestResult } from "../src/services/AdviceService";
import { RequestPlanner, type PreparedGuidanceRequest } from "../src/services/RequestPlanner";
import type { GuidanceRequestInput } from "../src/services/AdviceService";
import { buildGuidancePromptMessages } from "../src/services/PromptBuilder";
import type { AiProviderId, AssistanceDepth, GuidanceContext, NavigatorSessionState, NavigatorSettings } from "../src/shared/types";
import { classifyRoutingTask } from "../src/shared/adaptiveProviderRouting";
import { ReferenceContextError, type ReferenceAction, type ReferenceExcerpt, type ContextSource } from "../src/shared/referenceContext";
import { LearningSupportCoordinator, interventionKey } from "../src/application/coordinators/LearningSupportCoordinator";
import { normalizeLearningProfile } from "../src/shared/learningProfile";
import type { StuckTopicSnapshot } from "../src/services/StuckSignalTracker";

const loader = Module as unknown as { _load(id: string, parent: unknown, isMain: boolean): unknown };
const originalLoad = loader._load;
let workspaceTrusted = true;
let learningEditor: vscode.TextEditor | undefined;
class Emitter<T> {
  private listeners: ((value: T) => void)[] = [];
  public event = (listener: (value: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter((item) => item !== listener); } };
  };
  public fire(value: T): void { for (const listener of this.listeners) listener(value); }
  public dispose(): void { this.listeners = []; }
}
loader._load = (id, parent, isMain) => id === "vscode" ? {
  EventEmitter: Emitter,
  workspace: { get isTrusted() { return workspaceTrusted; } },
  window: { get activeTextEditor() { return learningEditor; }, showTextDocument: async () => learningEditor },
  Range: class { public constructor(_a: number, _b: number, _c: number, _d: number) {} },
  CancellationTokenSource: class {
    public token = { isCancellationRequested: false };
    public cancel(): void { this.token.isCancellationRequested = true; }
    public dispose(): void {}
  }
} : originalLoad(id, parent, isMain);
const { NavigatorController } = require("../src/application/NavigatorController") as typeof import("../src/application/NavigatorController");
const { AdviceScheduler } = require("../src/services/AdviceScheduler") as typeof import("../src/services/AdviceScheduler");
const { ConversationCoordinator } = require("../src/application/coordinators/ConversationCoordinator") as typeof import("../src/application/coordinators/ConversationCoordinator");
const { ConversationStore } = require("../src/services/ConversationStore") as typeof import("../src/services/ConversationStore");
const { ProviderRoutingCoordinator } = require("../src/application/coordinators/ProviderRoutingCoordinator") as typeof import("../src/application/coordinators/ProviderRoutingCoordinator");
const { ConversationMemoryCoordinator } = require("../src/application/coordinators/ConversationMemoryCoordinator") as typeof import("../src/application/coordinators/ConversationMemoryCoordinator");
const { LmStudioCoordinator } = require("../src/application/coordinators/LmStudioCoordinator") as typeof import("../src/application/coordinators/LmStudioCoordinator");
const { ConnectionSettingsCoordinator } = require("../src/application/coordinators/ConnectionSettingsCoordinator") as typeof import("../src/application/coordinators/ConnectionSettingsCoordinator");
const { LmStudioServerService } = require("../src/services/LmStudioServerService") as typeof import("../src/services/LmStudioServerService");
const { AdditionalContextCoordinator } = require("../src/application/coordinators/AdditionalContextCoordinator") as typeof import("../src/application/coordinators/AdditionalContextCoordinator");
loader._load = originalLoad;

interface Options { kind: "always"; prepared: PreparedGuidanceRequest; assistanceDepth: AssistanceDepth }
const readablePermissions = { refresh: async () => {}, isReferenceSourceRevoked: () => false };
interface Driver {
  acceptLearningSuggestion(id: string): Promise<void>;
  startHint(id: string, prediction?: string): Promise<void>;
  cancelHint(id: string): void;
  continueHint(entryId: string): Promise<void>;
  solveHint(entryId: string): Promise<void>;
  cancelGuidanceRequest(): void;
  manageReferenceContext(action: ReferenceAction): Promise<void>;
  askForGuidanceWithCurrentContext(userPrompt: string, additionalContext?: string): Promise<void>;
  connectCopilot(providerId?: AiProviderId): Promise<void>;
  handleAutomaticGuidance(event?: AutoAdviceTriggerEvent): Promise<void>;
  runGuidanceRequest(options: Options, state: NavigatorSessionState): Promise<{ ok: boolean }>;
  setAdditionalContext(additionalContext: string): Promise<void>;
}

test("cancellation during reference validation sends nothing and releases the request gate", async t => {
  let requests = 0, entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [], validate: async () => { entered(); await blocked; } } });
  const pending = h.driver.handleAutomaticGuidance();
  await waiting;
  h.driver.cancelGuidanceRequest(); release(); await pending;
  assert.equal(requests, 0); assert.equal(h.state.requestState, "idle"); assert.equal(h.state.conversationHistory.length, 0);
  await h.driver.handleAutomaticGuidance();
  assert.equal(requests, 1, "a later request can use the released gate");
});

test("reference collection can be cancelled before a provider token is created", async t => {
  let requests = 0, entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => { entered(); await blocked; return []; }, validate: async () => {} } });
  const pending = h.driver.handleAutomaticGuidance();
  await waiting;
  h.driver.cancelGuidanceRequest(); release(); await pending;
  assert.equal(requests, 0); assert.equal(h.state.requestState, "idle");
});

test("reused knowledge carries its reference IDs into subsequent answer provenance", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let allowed = true;
  const knowledge = { id: "knowledge", referenceSourceIds: ["source"], title: "TypeScript", summary: "lesson", body: "lesson", status: "active", createdAt: "", updatedAt: "" };
  Object.assign(h.driver, { knowledgeStore: { ...readablePermissions, findReusable: (_context: unknown, _limit: number, filter: (item: typeof knowledge) => boolean) => [knowledge].filter(filter) },
    referenceContext: { revision: 1, canReuseReferenceSources: () => allowed, hasRestrictedSource: () => false, protectHistory: (entries: unknown) => entries,
      resolve: async () => [], validate: async () => {} } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent[0].knowledgeItems?.length, 1);
  assert.deepEqual(h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1)?.requestPlan?.referenceSourceIds, ["source"]);
  allowed = false;
  h.editCode("changed"); await h.driver.handleAutomaticGuidance();
  assert.deepEqual(sent[1].knowledgeItems, []);
});

test("knowledge from permitted references is reused in any conversation until the permission is revoked", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let revoked = false;
  const permitted = { id: "permitted", referenceSourceIds: ["source"], referenceAccess: "permitted", title: "TypeScript", summary: "lesson", body: "lesson", status: "active", createdAt: "", updatedAt: "" };
  const items = [permitted, { ...permitted, id: "private", localOnly: true, referenceAccess: "localOnly" }, { ...permitted, id: "legacy", referenceAccess: "unknown" }];
  Object.assign(h.driver, { knowledgeStore: { ...readablePermissions, findReusable: (_context: unknown, _limit: number, filter: (item: typeof permitted) => boolean) => items.filter(filter) },
    // 元の添付が付いていない会話
    referenceContext: { revision: 1, canReuseReferenceSources: () => false, hasRestrictedSource: () => revoked, protectHistory: (entries: unknown) => entries,
      resolve: async () => [], validate: async () => {} } });
  const reused = () => sent.at(-1)!.knowledgeItems?.map(item => item.id);
  const last = () => h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1);
  await h.driver.handleAutomaticGuidance();
  assert.deepEqual(reused(), ["permitted"]);
  assert.equal(last()?.transmissionClass, "cloudAllowed");
  assert.deepEqual(last()?.requestPlan?.referenceSourceIds, ["source"]);
  revoked = true; h.editCode("revoked"); await h.driver.handleAutomaticGuidance();
  assert.deepEqual(reused(), []);
});

test("knowledge limited to this PC is reused only there, and keeps the answer local", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  const items = [{ id: "private", localOnly: true, referenceSourceIds: ["source"], referenceAccess: "localOnly", title: "TypeScript", summary: "lesson", body: "lesson", status: "active", createdAt: "", updatedAt: "" }];
  Object.assign(h.driver, { knowledgeStore: { ...readablePermissions, findReusable: (_context: unknown, _limit: number, filter: (item: typeof items[0]) => boolean) => items.filter(filter) },
    referenceContext: { revision: 1, canReuseReferenceSources: () => false, hasRestrictedSource: () => false, protectHistory: (entries: unknown) => entries,
      resolve: async () => [], validate: async () => {} } });
  const connect = (endpoint: string) => Object.assign((h.driver as unknown as { connectionService: Record<string, unknown> }).connectionService,
    { getProviderId: () => "ollama", getConnectedModel: () => ({ providerId: "ollama", modelId: "qwen", endpoint }) });
  connect("http://192.168.0.10:11434");
  await h.driver.handleAutomaticGuidance();
  assert.deepEqual(sent[0].knowledgeItems, [], "a LAN server is not this PC");
  connect("http://127.0.0.1:11434"); h.editCode("local");
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent[1].knowledgeItems?.length, 1);
  const entry = h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1);
  assert.equal(entry?.requestPlan?.referenceLocalOnly, true);
  assert.equal(entry?.transmissionClass, "localOnly");
});

test("a reference picker holds the operation gate until its changes finish", async t => {
  let requests = 0, entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [], validate: async () => {}, configure: async () => { entered(); await blocked; } } });
  const editing = h.driver.manageReferenceContext({ type: "configureContextSource", id: "source" });
  await waiting;
  assert.equal(h.state.requestState, "managing_context");
  await h.driver.handleAutomaticGuidance(); assert.equal(requests, 0);
  release(); await editing;
  assert.equal(h.state.requestState, "idle");
  await h.driver.handleAutomaticGuidance(); assert.equal(requests, 1);
});

test("a failed shared revocation saves the conversation's restriction before releasing the picker", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "助言" }));
  t.after(h.dispose);
  const stream = await h.store.createStream();
  const source: ContextSource = { id: "attachment", uri: "file:///docs", label: "docs", directory: true, kind: "document",
    scope: "workspace", enabled: true, localOnly: false, languages: [], appliesTo: [], selectedPaths: [], skillMode: "reference" };
  await h.store.saveContextSources(stream.id, [source]);
  await h.driver.selectConversationStream(stream.id);
  Object.assign(h.driver, { referenceContext: { conversationId: stream.id, sources: () => [source],
    configure: async () => { source.localOnly = true; throw new Error("shared DB busy"); } } });
  await assert.rejects(h.driver.manageReferenceContext({ type: "configureContextSource", id: source.id }), /shared DB busy/);
  assert.equal(h.state.requestState, "idle");
  assert.equal(h.store.getContextSources(stream.id)[0].localOnly, true);
  await h.driver.selectConversationStream((await h.store.createStream()).id);
  await h.driver.selectConversationStream(stream.id);
  assert.equal(h.attachments()[0].localOnly, true);
});

test("when the conversation cannot be saved either, the revocation guidance is kept", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "助言" }));
  t.after(h.dispose);
  const { ReferenceContextError } = require("../src/shared/referenceContext") as typeof import("../src/shared/referenceContext");
  const stream = await h.store.createStream();
  await h.driver.selectConversationStream(stream.id);
  let failure: Error | undefined = new ReferenceContextError("もう一度「ローカル限定」を選んでください。");
  Object.assign(h.driver, { referenceContext: { conversationId: stream.id, sources: () => [], configure: async () => { if (failure) throw failure; } } });
  h.store.saveContextSources = async () => { throw new Error("SQLITE_FULL"); };
  const configure = () => h.driver.manageReferenceContext({ type: "configureContextSource", id: "source" });
  await assert.rejects(configure(), (error: Error) => error instanceof ReferenceContextError &&
    /もう一度「ローカル限定」/.test(error.message) && /この会話の設定も保存できなかった/.test(error.message));
  assert.equal(h.state.requestState, "idle");
  failure = new Error("permission store failed");
  await assert.rejects(configure(), /permission store failed/);
  failure = undefined;
  await assert.rejects(configure(), /SQLITE_FULL/);
});

test("cancelling while shared data is locked stops waiting, sends nothing and releases the request gate", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let blocked = true, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const refresh = (signal?: AbortSignal) => blocked ? new Promise<void>((_, reject) => {
    entered();
    const timer = setTimeout(() => reject(new Error("the wait was not cancelled")), 3_000);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
  }) : Promise.resolve();
  Object.assign(h.driver, { knowledgeStore: { ...readablePermissions, refresh, findReusable: () => [] } });
  const started = Date.now(), pending = h.driver.handleAutomaticGuidance();
  await waiting;
  h.driver.cancelGuidanceRequest(); await pending;
  assert.ok(Date.now() - started < 1_000);
  assert.equal(requests, 0); assert.equal(h.state.requestState, "idle");
  assert.equal(h.state.conversationHistory.length, 0);
  blocked = false;
  await h.driver.handleAutomaticGuidance();
  assert.equal(requests, 1);
});

test("one request waits for locked permissions once, and an unreadable record is not saved as a restriction", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let readable: boolean, revoked: boolean, sourceLocalOnly: boolean, refreshes: number;
  const reset = (next: { readable: boolean; revoked?: boolean; sourceLocalOnly?: boolean }) => {
    readable = next.readable; revoked = Boolean(next.revoked); sourceLocalOnly = Boolean(next.sourceLocalOnly); refreshes = 0;
  };
  const isRevoked = () => readable ? revoked : undefined;
  const source = () => ({ id: "source", localOnly: sourceLocalOnly });
  const protect = new AdditionalContextCoordinator({ list: () => [source()] } as never, () => {}, () => [], { isRevoked, set: async () => {} });
  Object.assign(h.driver, {
    feedbackStore: { refresh: async () => {}, getTendencySummary: () => undefined },
    knowledgeStore: { get permissionsReadable() { return readable; }, isReferenceSourceRevoked: isRevoked, findReusable: () => [],
      refresh: async () => { refreshes++; if (!readable) throw new Error("busy"); } },
    referenceContext: { revision: 1, conversationId: undefined, sources: () => [source()], isDeclaredExternal: (id: string) => protect.isDeclaredExternal(id), catalog: async (...args: unknown[]) => { await (args[5] as () => Promise<void>)(); return []; },
      protectHistory: (entries: never, _sources: unknown, confirmedOnly: boolean) => protect.protectHistory(entries, [source() as never], confirmedOnly),
      resolve: async () => [{ ...localOnlyReference(), sourceId: "source", localOnly: isRevoked() !== false || sourceLocalOnly }], validate: async () => {} }
  });
  const connection = (h.driver as unknown as { connectionService: Record<string, unknown> }).connectionService;
  const connect = (model: object) => Object.assign(connection, { getProviderId: () => (model as { providerId: string }).providerId, getConnectedModel: () => model });
  const last = () => h.store.get(h.state.activeConversationStreamId!)!.entries.at(-1)!;
  const local = { providerId: "ollama", modelId: "qwen", endpoint: "http://127.0.0.1:11434" };
  connect(local);

  reset({ readable: false });
  await h.driver.askForGuidanceWithCurrentContext("最初の質問");
  assert.equal(sent.length, 1);
  assert.equal(refreshes!, 1, "the failed wait is not repeated in the same request");
  assert.deepEqual(last().requestPlan?.referenceSourceIds, ["source"]);
  assert.equal(last().requestPlan?.referenceLocalOnly, false, "the source itself is permitted");
  assert.equal(last().transmissionClass, "localOnly");
  await h.driver.askForGuidanceWithCurrentContext("続きの質問");
  assert.equal(sent.length, 2); assert.equal(refreshes!, 2);
  assert.equal(last().requestPlan?.referenceLocalOnly, false, "an inherited unreadable permission is not saved either");

  // 読めない間は、外部はもちろんLAN上のローカルLLMへも送らない
  const lan = { ...local, endpoint: "http://192.168.0.10:11434" };
  connect(lan);
  await h.driver.askForGuidanceWithCurrentContext("LANへの質問");
  assert.equal(sent.length, 2);
  // 読めるようになれば、通常のローカル会話として続けられる。取り消しがあれば、残した出所IDで照合して止める
  reset({ readable: true });
  await h.driver.askForGuidanceWithCurrentContext("復旧後の質問");
  assert.equal(sent.length, 3);
  reset({ readable: true, revoked: true });
  await h.driver.askForGuidanceWithCurrentContext("取り消し後の質問");
  assert.equal(sent.length, 3);

  // 添付自身のローカル限定と、確認できた取り消しは残す
  connect(local);
  await h.driver.askForGuidanceWithCurrentContext("取り消し後のローカルの質問");
  assert.equal(last().requestPlan?.referenceLocalOnly, true);
  await h.driver.selectConversationStream((await h.store.createStream()).id);
  reset({ readable: false, sourceLocalOnly: true });
  await h.driver.askForGuidanceWithCurrentContext("ローカル限定の質問");
  assert.equal(last().requestPlan?.referenceLocalOnly, true);
});

test("revoking an attachment in another window during validation stops the outgoing answer request", async t => {
  let sent = 0, sharedRevoked = false, cachedRevoked = false;
  const h = await lifecycleHarness(async () => { sent++; return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  Object.assign(h.driver, {
    knowledgeStore: { refresh: async () => { cachedRevoked = sharedRevoked; }, isReferenceSourceRevoked: () => cachedRevoked, findReusable: () => [] },
    referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
      resolve: async () => [{ ...localOnlyReference(), localOnly: false }],
      validate: async () => { sharedRevoked = true; } }
  });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent, 0);
  assert.match(h.state.statusMessage?.text ?? "", /許可が変更/);
});

test("registered references enter real requests, persist provenance, and invalidate automatic fingerprints", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let revision = 1, validations = 0;
  const reference: ReferenceExcerpt = { id: "doc:1", sourceId: "source", path: "docs/rules.md", title: "規約", kind: "rules", hash: "v1", text: "RULE_BODY",
    startLine: 1, endLine: 1, reason: "適用範囲", localOnly: false, mode: "reference" };
  Object.assign(h.driver, { referenceContext: { get revision() { return revision; },
    protectHistory: (entries: unknown) => entries, resolve: async () => [{ ...reference }], validate: async () => { validations++; } } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1); assert.equal(sent[0].context.referenceDocuments?.[0].text, "RULE_BODY");
  const stream = h.store.get(h.state.activeConversationStreamId!);
  assert.equal(stream?.entries.at(-1)?.requestPlan?.referenceDocuments?.[0].path, "docs/rules.md");
  assert.deepEqual(stream?.entries.at(-1)?.requestPlan?.referenceSourceIds, ["source"]);
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1, "identical source versions remain suppressed");
  reference.hash = "v2"; revision++;
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 2); assert.equal(validations, 2);
  assert.equal(sent[1].context.referenceDocuments?.[0].hash, "v2");
});

const localOnlyReference = (): ReferenceExcerpt => ({ id: "doc:1", sourceId: "source", path: "docs/rules.md", title: "規約", kind: "rules", hash: "v1", text: "PRIVATE",
  startLine: 1, endLine: 1, reason: "適用範囲", localOnly: true, mode: "reference" });

test("local-only references are withheld from cloud providers instead of stopping the request", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  const shared: ReferenceExcerpt = { ...localOnlyReference(), id: "doc2:1", sourceId: "shared", path: "docs/shared.md", text: "SHARED_BODY", hash: "s1", localOnly: false };
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [localOnlyReference(), shared], validate: async () => {} } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1, h.state.statusMessage?.text);
  assert.doesNotMatch(JSON.stringify(sent[0]), /PRIVATE/);
  assert.deepEqual(sent[0].context.referenceDocuments?.map(doc => doc.text), ["SHARED_BODY"]);
  const entry = h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1);
  assert.equal(entry?.transmissionClass, "cloudAllowed", "withheld excerpts do not make the conversation local-only");
  assert.equal(entry?.requestPlan?.referenceLocalOnly, false);
  assert.deepEqual(entry?.requestPlan?.referenceSourceIds, ["shared"]);
  const withheld = entry?.requestPlan?.referenceDocuments?.find(doc => doc.sourceId === "source");
  assert.equal(withheld?.included, false); assert.match(withheld?.note ?? "", /ローカル限定/);
  assert.equal("text" in (withheld ?? {}), false);
});

test("only local-only references are not meaningful context for cloud automatic guidance", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  h.context.activeFileExcerpt = undefined;
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [localOnlyReference()], validate: async () => {} } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(requests, 0);
});

test("a verified local destination receives local-only references and keeps the conversation local", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  const internals = h.driver as unknown as { connectionService: Record<string, unknown> };
  Object.assign(internals.connectionService, { getProviderId: () => "ollama",
    getConnectedModel: () => ({ providerId: "ollama", modelId: "qwen", endpoint: "http://127.0.0.1:11434" }) });
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [localOnlyReference()], validate: async () => {} } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1, h.state.statusMessage?.text);
  assert.equal(sent[0].context.referenceDocuments?.[0].text, "PRIVATE");
  const entry = h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1);
  assert.equal(entry?.transmissionClass, "localOnly");
  assert.equal(entry?.requestPlan?.referenceLocalOnly, true);
});

test("a local excerpt omitted by the input budget adds no persistent attachment restriction", async t => {
  const prompts: string[] = [];
  const h = await lifecycleHarness(async input => {
    prompts.push(buildGuidancePromptMessages({
      ...input, modelProfile: { delimiter: "xml", contextBudget: 200000, terse: false }
    }).userPrompt);
    return { ok: true, text: "助言", focus: "review" };
  });
  t.after(h.dispose);
  const internals = h.driver as unknown as { connectionService: Record<string, unknown> };
  Object.assign(internals.connectionService, { getProviderId: () => "ollama",
    getConnectedModel: () => ({ providerId: "ollama", modelId: "test", endpoint: "http://127.0.0.1:11434" }) });
  const omitted = { ...localOnlyReference(), text: "OMITTED_EXCERPT " + "example ".repeat(4000) };
  const sent = { ...localOnlyReference(), id: "doc:2", sourceId: "included", localOnly: false };
  const validated: string[] = [];
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [omitted, sent],
    validate: async (excerpts: ReferenceExcerpt[]) => { validated.push(...excerpts.map(doc => doc.id)); } } });
  await h.driver.handleAutomaticGuidance();
  const saved = h.store.get(h.state.activeConversationStreamId!)?.entries.at(-1);
  assert.equal(saved?.transmissionClass, "localOnly", "the reply still came from a local model");
  assert.equal(saved?.requestPlan?.referenceLocalOnly, false);
  assert.deepEqual(saved?.requestPlan?.referenceSourceIds, [sent.sourceId]);
  assert.deepEqual(saved?.requestPlan?.referenceDocuments?.map(doc => [doc.id, doc.included]), [[omitted.id, false], [sent.id, true]]);
  assert.deepEqual(validated, [sent.id]);
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /OMITTED_EXCERPT/);
});

test("automatic reference stops are announced once, while unexpected errors still propagate", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let failure: Error = new ReferenceContextError("参照資料または許可設定が更新されました。");
  const shared: ReferenceExcerpt = { ...localOnlyReference(), localOnly: false };
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    resolve: async () => [{ ...shared }], validate: async () => { throw failure; } } });
  await h.driver.handleAutomaticGuidance();
  assert.match(h.state.statusMessage?.text ?? "", /更新/);
  h.driver.patchSession({ statusMessage: undefined });
  h.editCode("const x = 2;"); await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.statusMessage, undefined, "the same automatic stop is not re-announced");
  assert.equal(requests, 0); assert.equal(h.state.requestState, "idle");
  failure = new Error("UNEXPECTED_BUG");
  h.editCode("const x = 3;");
  await assert.rejects(h.driver.handleAutomaticGuidance(), /UNEXPECTED_BUG/);
  assert.equal(h.state.requestState, "idle");
});

test("the same manual stop is numbered as a new notice each time, and unrelated updates keep the number", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined }, referenceContext: { revision: 1, catalog: async () => [],
    protectHistory: (entries: unknown) => entries, resolve: async () => { throw new ReferenceContextError("参照資料を送信できません。"); }, validate: async () => {} } });
  await h.driver.askForGuidanceWithCurrentContext("質問", "");
  const first = { ...h.state.statusMessage };
  assert.match(first.text ?? "", /送信できません/);
  h.driver.patchSession({ screen: "history" });
  assert.equal(h.state.statusMessage?.revision, first.revision);
  await h.driver.askForGuidanceWithCurrentContext("質問", "");
  assert.equal(h.state.statusMessage?.text, first.text);
  assert.notEqual(h.state.statusMessage?.revision, first.revision);
  assert.equal(requests, 0);
});

test("each automatic result is a new notice, while a repeated automatic skip keeps its number", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, outcome: "no_advice", text: "", focus: "none" }) as never);
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance();
  const first = { ...h.state.statusMessage };
  assert.match(first.text ?? "", /追加すべき内容はありませんでした/);
  h.editCode("const x = 2;"); await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.statusMessage?.text, first.text);
  assert.notEqual(h.state.statusMessage?.revision, first.revision, "each check reports its own result");
  await h.driver.handleAutomaticGuidance();
  const similar = { ...h.state.statusMessage };
  assert.match(similar.text ?? "", /類似した文脈/);
  assert.notEqual(similar.revision, first.revision, "a different reason is a new notice");
  await h.driver.handleAutomaticGuidance();
  assert.deepEqual(h.state.statusMessage, similar);
});

test("manual reference selection receives the current question and hand-entered context", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  const queries: { question: string; additional?: string }[] = [];
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined }, referenceContext: { revision: 1, catalog: async () => [], protectHistory: (entries: unknown) => entries, resolve: async (context: GuidanceContext, question: string) => {
    queries.push({ question, additional: context.additionalContext }); return [];
  }, validate: async () => {} } });
  await h.driver.askForGuidanceWithCurrentContext("TypeScriptの命名規約を説明して", "手入力の現在要件");
  assert.ok(queries.some(query => query.question === "TypeScriptの命名規約を説明して" && query.additional === "手入力の現在要件"));
  assert.equal(sent.length, 1, h.state.statusMessage?.text);
  assert.equal(sent[0].context.additionalContext, "手入力の現在要件");
});

test("manual retrieval uses model-selected references and records catalog provenance", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  let plans = 0;
  const selected: ReferenceExcerpt = { id: "guide:1", sourceId: "source", path: "docs/guide.md", title: "Guide", kind: "document", hash: "v1",
    text: "MODEL_REQUESTED_REFERENCE", startLine: 1, endLine: 1, reason: "AIが参照を要求", localOnly: false, mode: "reference" };
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined },
    referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
      catalog: async (_context: GuidanceContext, _question: string, _local: boolean, _budget: number, activePath?: string) => {
        assert.equal(activePath, h.context.activeFilePath);
        return [{ id: "guide", sourceId: "source", path: "docs/guide.md", title: "Guide", localOnly: false }];
      },
      resolve: async (_context: GuidanceContext, _question: string, options: { activePath?: string; search?: { documentIds: string[] } }) => {
        assert.equal(options.activePath, h.context.activeFilePath);
        return options.search?.documentIds.includes("guide") ? [selected] : [];
      },
      validate: async () => {} },
    adviceService: { requestGuidance: async (input: GuidanceRequestInput) => { sent.push(input); return { ok: true, text: "助言", usage: { inputTokens: 50, outputTokens: 20 },
      responseMetadata: { attemptCount: 1, providerRequestCount: 1 } }; },
      planReferenceSearch: async (_question: string, _additional: string | undefined, _catalog: unknown, _token: unknown, codeContext: GuidanceContext) => {
        plans++; assert.equal(codeContext.activeFileExcerpt, h.context.activeFileExcerpt);
        return { search: { queries: ["retry"], documentIds: ["guide"] }, usage: { inputTokens: 10, outputTokens: 5 },
        responseMetadata: { attemptCount: 1, providerRequestCount: 1 } }; } }
  });
  await h.driver.askForGuidanceWithCurrentContext("retryを説明して", "現在の要件");
  assert.equal(plans, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].context.referenceDocuments?.[0].text, selected.text);
  assert.ok(h.state.conversationHistory.at(-1)?.requestPlan?.referenceSourceIds?.includes("source"));
  assert.deepEqual(h.state.conversationHistory.at(-1)?.tokenUsage, { inputTokens: 60, outputTokens: 25 });
  assert.equal(h.state.conversationHistory.at(-1)?.responseMetadata?.attemptCount, 1, "search is not an answer regeneration");
  assert.equal(h.state.conversationHistory.at(-1)?.responseMetadata?.providerRequestCount, 2);
  assert.equal(h.state.conversationHistory.at(-1)?.responseMetadata?.referenceSearchCount, 1);
});

test("cancelling reference planning sends no final request and adds no question history", async t => {
  let responses = 0;
  const h = await lifecycleHarness(async () => { responses++; return { ok: true, text: "助言" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { referenceContext: { revision: 1, protectHistory: (entries: unknown) => entries,
    catalog: async () => [{ id: "guide", sourceId: "source", path: "guide.md", title: "Guide", localOnly: false }],
    resolve: async () => [], validate: async () => {} },
    adviceService: { requestGuidance: async () => { responses++; return { ok: true, text: "助言" }; },
      planReferenceSearch: async () => { h.driver.cancelGuidanceRequest(); return { search: { queries: ["retry"], documentIds: ["guide"] } }; } }
  });
  await h.driver.askForGuidanceWithCurrentContext("retryを説明して", "現在の要件");
  assert.equal(responses, 0);
  assert.equal(h.state.conversationHistory.length, 0);
  assert.equal(h.state.requestState, "idle");
});

test("attachment JSON persists per conversation and never follows a new conversation", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "助言" }));
  t.after(h.dispose);
  const first = await h.store.createStream();
  const source: ContextSource = { id: "attachment", uri: "file:///docs", label: "docs", directory: true, kind: "document", scope: "workspace",
    enabled: true, localOnly: true, languages: [], appliesTo: [], selectedPaths: ["SKILL.md"], skillMode: "procedure" };
  await h.store.saveContextSources(first.id, [source]);
  assert.ok(h.store.list().some(item => item.id === first.id), "a conversation containing attachments is retained before its first question");
  (h.store as unknown as { deleteEmptyStreamsInMemory(): void }).deleteEmptyStreamsInMemory();
  assert.deepEqual(h.store.get(first.id)?.contextSources, [source]);
  // The genuinely empty second conversation is discarded at startup.
  const empty = await h.store.createStream();
  assert.equal(h.store.get(first.id)?.revision, first.revision, "editing attachments does not race entry revisions");
  assert.deepEqual(h.store.get(empty.id)?.contextSources, []);
  await h.driver.selectConversationStream(first.id);
  assert.deepEqual(h.attachments(), [source]);
  await h.driver.selectConversationStream(empty.id);
  assert.deepEqual(h.attachments(), []);
  await h.driver.selectConversationStream(first.id);
  assert.deepEqual(h.attachments(), [source]);
  await h.store.saveStream({ ...h.store.get(first.id)!, entries: [{ id: "entry", role: "user", text: "question", kind: "manual", createdAt: new Date().toISOString() }] });
  assert.deepEqual(h.store.get(first.id)?.contextSources, [source]);
  await h.store.deleteStream(first.id);
  assert.deepEqual(h.store.getContextSources(first.id), []);
});

test("オンボーディングで選んだ接続先を基本プロバイダーにして自動候補を再確認する", async () => {
  const connected: AiProviderId[] = [];
  let settings = {
    providerId: "copilot" as AiProviderId,
    routing: { mode: "automatic" as const, allowedProviderIds: ["orcaRouter", "ollama"] as AiProviderId[], preferredProviderId: "copilot" as AiProviderId }
  };
  let synchronized = 0;
  const driver = Object.create(NavigatorController.prototype) as Driver;
  Object.assign(driver, {
    connectionSettingsCoordinator: { connect: async (providerId?: AiProviderId) => {
      if (providerId) connected.push(providerId);
    }, saveSettingsWithRevision: async (next: typeof settings) => { settings = next; return settings; } },
    settingsService: { getSettings: () => settings },
    sessionStore: { getState: () => ({ screen: "onboarding", screenHistory: [] }) },
    connectionService: { getState: () => "connected", getProviderId: () => connected.at(-1) },
    synchronizeRoutingProviders: async () => { synchronized++; }
  });

  await driver.connectCopilot("ollama");

  assert.deepEqual(connected, ["ollama"]);
  assert.equal(settings.routing.preferredProviderId, "ollama");
  assert.deepEqual(settings.routing.allowedProviderIds, ["orcaRouter", "ollama"]);
  assert.equal(synchronized, 1);

  Object.assign(driver, { sessionStore: { getState: () => ({ screen: "main", screenHistory: [] }) } });
  await driver.connectCopilot("orcaRouter");
  assert.deepEqual(connected, ["ollama", "orcaRouter"]);
  assert.equal(settings.routing.preferredProviderId, "ollama");
  assert.equal(synchronized, 1);
});

test("オンボーディングからOrcaRouter設定を経由しても明示選択を基本プロバイダーにする", async () => {
  let settings = {
    providerId: "orcaRouter" as AiProviderId,
    routing: { mode: "automatic" as const, allowedProviderIds: ["copilot"] as AiProviderId[], preferredProviderId: "copilot" as AiProviderId }
  };
  let synchronized = 0;
  const driver = Object.create(NavigatorController.prototype) as Driver;
  Object.assign(driver, {
    connectionSettingsCoordinator: {
      connect: async () => {},
      saveSettingsWithRevision: async (next: typeof settings) => { settings = next; return settings; }
    },
    settingsService: { getSettings: () => settings },
    sessionStore: { getState: () => ({ screen: "settings", screenHistory: ["onboarding"] }) },
    connectionService: { getState: () => "connected", getProviderId: () => "orcaRouter" },
    synchronizeRoutingProviders: async () => { synchronized++; }
  });

  await driver.connectCopilot("orcaRouter");

  assert.equal(settings.routing.preferredProviderId, "orcaRouter");
  assert.deepEqual(settings.routing.allowedProviderIds, ["copilot", "orcaRouter"]);
  assert.equal(synchronized, 1);
});

// Keep the real scheduler, request gate, controller execution and stream lifecycle.
// Only the editor/provider and filesystem persistence are replaced.
async function lifecycleHarness(respond: (input: GuidanceRequestInput) => Promise<GuidanceRequestResult>) {
  let attachments: ContextSource[] = [];
  const sql = await require("sql.js")();
  const db = new sql.Database();
  const store = new ConversationStore({} as vscode.Uri);
  Object.assign(store, { db, persist: async () => {} });
  (store as unknown as { migrate(): void }).migrate();
  const state = { assistanceDepth: "low", mode: "always", screen: "main", requestState: "idle",
    connectionState: "connected", conversationHistory: [], contextPreview: { diagnosticsSummary: [] }
  } as unknown as NavigatorSessionState;
  const settings = { providerId: "copilot", dailyTokenLimit: 100000, protectedExcludedGlobs: [], excludedGlobs: [],
    idleDelayMs: 100, requestIntervalMs: 200 } as unknown as NavigatorSettings;
  const context: GuidanceContext = { activeFilePath: "/repo/app.ts", activeFileExcerpt: "const x = 1;",
    referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
  const scheduler = new AdviceScheduler();
  const driver = Object.create(NavigatorController.prototype) as Driver & {
    selectConversationStream(id: string): Promise<void>;
    patchSession(patch: Partial<NavigatorSessionState>): void;
    createGuidanceCard(entry: NavigatorSessionState["conversationHistory"][number]): NonNullable<NavigatorSessionState["latestGuidance"]>;
    automaticFingerprints: Set<string>;
    automaticFocusByFile: Map<string, string>;
    automaticOverviewByFile: Map<string, string>;
  };
  // 実機の document.version は編集のたびに進み、カーソル移動では変わらない。
  let documentVersion = 1;
  let cursorRevision = 1;
  let connection = "connected";
  Object.assign(driver, {
    automaticFingerprints: new Set(), automaticFocusByFile: new Map(), automaticOverviewByFile: new Map(),
    nextGuidanceRequestId: 1, guidanceRequestGate: new SingleFlightGate(), adviceScheduler: scheduler,
    sessionStore: { getState: () => state, patch: (patch: Partial<NavigatorSessionState>) => Object.assign(state, patch) },
    settingsService: { getSettings: () => settings }, usageMeter: { isTokenLimitExceeded: () => false },
    connectionSettingsCoordinator: { getCurrentProviderId: () => "copilot", getCurrentModelLabel: () => "test" },
    connectionService: { getProviderId: () => "copilot", getState: () => connection, getConnectedModel: () => ({ providerId: "copilot", modelId: "test" }) },
    contextCollector: { collectPreview: () => state.contextPreview, collectGuidanceContext: () => context,
      collectAutomaticObservation: (event: AutoAdviceTriggerEvent) => ({ triggerReasons: event.signals.map((x) => x.reason),
        idleDurationMs: event.idleDurationMs, selectionPresent: false, cursor: { line: 1, column: 1 }, cursorExcerpt: "<<<NAVICOM_CURSOR>>>" + context.activeFileExcerpt }),
      resetAutomaticDiagnosticsBaseline: () => {},
      automaticEditorSnapshot: () => `v${documentVersion}:cursor${cursorRevision}`,
      automaticDocumentSnapshot: () => `v${documentVersion}` },
    requestPlanner: new RequestPlanner(), requestPlanCoordinator: { externalize: (prepared: PreparedGuidanceRequest) => prepared },
    knowledgeStore: { ...readablePermissions, findReusable: () => [] }, adviceService: { requestGuidance: respond },
    rememberSelectionContext: (preview: unknown) => preview,
    getGuidanceAdditionalContext: (currentState: NavigatorSessionState) => currentState.screen === "main"
      ? currentState.pendingAdditionalContext ?? currentState.activeAdditionalContext
      : currentState.activeAdditionalContext,
    collectGuidanceContextForDepth: async () => context
  });
  const coordinator = new ConversationCoordinator(store, {} as never, {
    getState: () => state, patchSession: (patch) => driver.patchSession(patch), resolveHomeScreen: () => "main",
    resetAutomaticFingerprint: () => { driver.automaticFingerprints.clear(); driver.automaticFocusByFile.clear(); driver.automaticOverviewByFile.clear(); },
    createGuidanceCard: (entry) => driver.createGuidanceCard(entry),
    getGuidanceAdditionalContext: (currentState) => currentState.screen === "main"
      ? currentState.pendingAdditionalContext ?? currentState.activeAdditionalContext
      : currentState.activeAdditionalContext,
    getContextSources: () => attachments,
    activateContextSources: sources => { attachments = [...sources]; }
  });
  Object.assign(driver, { conversationCoordinator: coordinator, conversationStore: store });
  const internals = driver as unknown as { connectionService: ConstructorParameters<typeof ProviderRoutingCoordinator>[0]; usageMeter: ConstructorParameters<typeof ProviderRoutingCoordinator>[1] };
  Object.assign(driver, {
    providerRoutingCoordinator: new ProviderRoutingCoordinator(internals.connectionService, internals.usageMeter),
    conversationMemoryCoordinator: new ConversationMemoryCoordinator(internals.connectionService, store, internals.usageMeter)
  });
  driver.patchSession({});
  return { driver, state, scheduler, store, context,
    attachments: () => attachments,
    memoryRowCount: (streamId: string) => {
      const stmt = db.prepare("SELECT COUNT(*) AS count FROM conversation_memories WHERE stream_id = ?");
      try {
        stmt.bind([streamId]);
        return stmt.step() ? Number(stmt.getAsObject().count ?? 0) : 0;
      } finally { stmt.free(); }
    },
    // カーソルが動くと relatedSymbols（カーソル位置の単語とその行）も入れ替わる。
    moveCursor: () => { cursorRevision += 1; context.relatedSymbols = [`symbol${cursorRevision}`]; },
    scrollOnly: () => { context.activeFileExcerpt += "\n// 表示範囲が下にずれただけ"; },
    editCode: (excerpt: string) => { documentVersion += 1; context.activeFileExcerpt = excerpt; },
    changeEditor: () => { documentVersion += 1; cursorRevision += 1; context.activeFileExcerpt = "const x = 2;"; },
    restrict: () => { connection = "restricted"; },
    dispose: () => { scheduler.dispose(); store.dispose(); } };
}

for (const [initial, target] of [["lmStudio", "copilot"], ["ollama", "orcaRouter"], ["copilot", "lmStudio"], ["orcaRouter", "ollama"]] as const) {
  test(`routing ${initial} → ${target} uses the destination's active-file context`, async (t) => {
    const received: GuidanceRequestInput[] = [];
    const h = await lifecycleHarness(async input => { received.push(input); return { ok: true, text: "確認", focus: "review" }; });
    t.after(h.dispose);
    const internals = h.driver as unknown as {
      settingsService: { getSettings(): NavigatorSettings };
      connectionService: { getProviderId(): AiProviderId };
      contextCollector: { collectGuidanceContext(provider?: AiProviderId): GuidanceContext };
    };
    internals.settingsService.getSettings().providerId = initial;
    const whole = "function helper() { return 1; }\nconst x = helper();";
    const viewport = "const x = helper();";
    const excerpt = (provider?: AiProviderId) => provider === "lmStudio" || provider === "ollama" ? whole : viewport;
    h.context.activeFileExcerpt = excerpt(initial);
    const collections: AiProviderId[] = [];
    internals.contextCollector.collectGuidanceContext = provider => {
      if (provider) collections.push(provider);
      return { ...h.context, activeFileExcerpt: excerpt(provider) };
    };
    let active: AiProviderId = initial;
    internals.connectionService.getProviderId = () => active;
    Object.assign(h.driver, { providerRoutingCoordinator: { prepare: async () => { active = target; return { ok: true, taskProfile: classifyRoutingTask({ question: "" }) }; } } });
    await h.driver.handleAutomaticGuidance({ signals: [{ reason: "text_edit", occurredAt: 1 }], idleDurationMs: 1000 });
    assert.equal(received.length, 1);
    assert.equal(received[0].context.activeFileExcerpt, excerpt(target));
    assert.deepEqual(collections, [initial, target]);
  });
}

test("routing does not replace an explicit selection or restore excluded active-file content", async (t) => {
  for (const selected of [true, false]) {
    const received: GuidanceRequestInput[] = [];
    const h = await lifecycleHarness(async input => { received.push(input); return { ok: true, text: "確認", focus: "review" }; });
    t.after(h.dispose);
    const internals = h.driver as unknown as {
      settingsService: { getSettings(): NavigatorSettings };
      connectionService: { getProviderId(): AiProviderId };
      contextCollector: { collectGuidanceContext(): GuidanceContext };
    };
    const settings = internals.settingsService.getSettings();
    settings.providerId = "lmStudio";
    if (selected) h.context.selectedText = "chosen()";
    else { settings.excludedGlobs = ["**/app.ts"]; h.state.pendingAdditionalContext = "課題の説明"; }
    let active: AiProviderId = "lmStudio";
    internals.connectionService.getProviderId = () => active;
    let collections = 0;
    internals.contextCollector.collectGuidanceContext = () => { collections++; return h.context; };
    Object.assign(h.driver, { providerRoutingCoordinator: { prepare: async () => { active = "copilot"; return { ok: true, taskProfile: classifyRoutingTask({ question: "" }) }; } } });
    await h.driver.handleAutomaticGuidance();
    assert.equal(received.length, 1);
    assert.equal(received[0].context.selectedText, selected ? "chosen()" : undefined);
    assert.equal(received[0].context.activeFileExcerpt, selected ? h.context.activeFileExcerpt : undefined);
    assert.equal(collections, 1);
  }
});

test("an editor change during provider routing cancels instead of mixing file versions", async (t) => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "確認" }; });
  t.after(h.dispose);
  const internals = h.driver as unknown as { connectionService: { getProviderId(): AiProviderId } };
  let active: AiProviderId = "copilot";
  internals.connectionService.getProviderId = () => active;
  Object.assign(h.driver, { providerRoutingCoordinator: { prepare: async () => { active = "lmStudio"; h.changeEditor(); return { ok: true }; } } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(requests, 0);
  assert.equal(h.state.requestState, "idle");
  assert.match(h.state.statusMessage?.text ?? "", /編集対象が変わった/);
});

test("送信前にカーソルだけ移動したら、送らずに再予約してインターバル後にやり直す", async (t) => {
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    calls++;
    return { ok: true, text: "現在のカーソルへの助言", focus: "continue" };
  });
  t.after(h.dispose);
  let collections = 0;
  Object.assign(h.driver, { collectGuidanceContextForDepth: async () => {
    if (++collections === 1) { started(); await blocked; }
    return h.context;
  } });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const runs: Promise<void>[] = [];
  h.scheduler.onDidTriggerAdvice((event) => { runs.push(h.driver.handleAutomaticGuidance(event)); });
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await firstStarted;
  h.moveCursor();
  h.scheduler.handleCursorActivity();
  assert.equal(h.scheduler.getTriggerSnapshot().signals.length, 0);
  t.mock.timers.tick(500);
  unblock();
  await runs[0];
  assert.equal(calls, 0, "送信前の中止なのでAIへは送らない");
  assert.deepEqual(h.scheduler.getTriggerSnapshot().signals.map((signal) => signal.reason), ["text_edit"]);
  // 再送はアイドル待ちだけでなく、完了時刻を起点にしたインターバルも満たす必要がある。
  t.mock.timers.tick(199);
  assert.equal(runs.length, 1);
  t.mock.timers.tick(1);
  await Promise.all(runs);
  assert.equal(runs.length, 2);
  assert.equal(calls, 1);
  assert.equal(h.state.conversationHistory.length, 1);
});

test("生成中にカーソルだけ移動しても、できあがった回答は捨てず再生成もしない", async (t) => {
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    if (++calls === 1) { started(); await blocked; }
    return { ok: true, text: "現在のカーソルへの助言", focus: "continue" };
  });
  t.after(h.dispose);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const runs: Promise<void>[] = [];
  h.scheduler.onDidTriggerAdvice((event) => { runs.push(h.driver.handleAutomaticGuidance(event)); });
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await firstStarted;
  // 回答を読むためのカーソル移動。コードは変わっていない。
  h.moveCursor();
  h.scheduler.handleCursorActivity();
  t.mock.timers.tick(500);
  unblock();
  await runs[0];
  assert.equal(h.state.conversationHistory.length, 1, "カーソル移動では回答を破棄しない");
  assert.equal(h.scheduler.getTriggerSnapshot().signals.length, 0, "再予約もしない");
  t.mock.timers.tick(1000);
  await Promise.all(runs);
  assert.equal(runs.length, 1);
  assert.equal(calls, 1);
});

test("SQLite memory rejects stale revisions, round-trips policy and removes memory with the conversation", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "決定事項", focus: "continue" }));
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance();
  const id = h.state.activeConversationStreamId!;
  const record = h.store.get(id)!;
  record.entries[0].transmissionClass = "localOnly";
  record.entries[0].routeReason = "設定上限で切り替え";
  record.entries[0].routingTaskPurpose = "review";
  const saved = await h.store.saveStream(record);
  const items = [{ text: "決定事項", sourceEntryIds: [record.entries[0].id] }];
  assert.equal(await h.store.saveMemory(id, record.revision, items[0].sourceEntryIds, items), false);
  assert.equal(await h.store.saveMemory(id, saved.revision, items[0].sourceEntryIds, items), true);
  assert.deepEqual(h.store.getMemory(id)?.items, items);
  assert.equal(h.memoryRowCount(id), 1);
  assert.equal(h.store.get(id)?.entries[0].transmissionClass, "localOnly");
  assert.equal(h.store.get(id)?.entries[0].routeReason, "設定上限で切り替え");
  assert.equal(h.store.get(id)?.entries[0].routingTaskPurpose, "review");
  await h.store.deleteStream(id);
  assert.equal(h.store.getMemory(id), undefined);
  assert.equal(h.memoryRowCount(id), 0);
});

test("removing a source entry physically deletes its stored conversation memory", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "決定事項", focus: "continue" }));
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance();
  const id = h.state.activeConversationStreamId!;
  const record = h.store.get(id)!;
  const sourceId = record.entries[0].id;
  assert.equal(await h.store.saveMemory(id, record.revision, [sourceId], [{ text: "決定事項", sourceEntryIds: [sourceId] }]), true);
  assert.equal(h.memoryRowCount(id), 1);
  await h.store.saveStream({ ...record, entries: record.entries.slice(1) });
  assert.equal(h.memoryRowCount(id), 0);
});

test("untrusted workspaces cannot check LM Studio during routing synchronization", async () => {
  workspaceTrusted = false;
  let statusChecks = 0;
  let starts = 0;
  const coordinator = new LmStudioCoordinator(
    {} as never,
    { getStatus: async () => { statusChecks++; return { state: "stopped", canStart: true, canStop: false }; },
      start: async () => { starts++; return { state: "running", canStart: false, canStop: true }; } } as never,
    { getSettings: () => ({ lmStudioBaseUrl: "http://127.0.0.1:1234" }) } as never,
    {} as never
  );
  try {
    assert.equal(await coordinator.checkServerForRoutingConnection(), false);
    assert.equal(statusChecks, 0);
    assert.equal(starts, 0);
  } finally {
    workspaceTrusted = true;
  }
});

test("routing synchronization does not start a stopped LM Studio server", async () => {
  let starts = 0;
  const coordinator = new LmStudioCoordinator(
    { getProviderId: () => "copilot" } as never,
    {
      getStatus: async () => ({ state: "stopped", canStart: true, canStop: false }),
      start: async () => { starts++; return { state: "running", canStart: false, canStop: true }; }
    } as never,
    { getSettings: () => ({ lmStudioBaseUrl: "http://127.0.0.1:1234" }) } as never,
    {} as never
  );

  assert.equal(await coordinator.checkServerForRoutingConnection(), false);
  assert.equal(starts, 0);
});

test("LM Studio 停止時は許可済みで接続確認済みの Copilot だけへ切り替える", async () => {
  let provider: AiProviderId = "lmStudio";
  let savedProvider: AiProviderId | undefined;
  let connectionState = "connected";
  let statusAction: string | undefined;
  const settings = {
    providerId: "lmStudio",
    lmStudioBaseUrl: "http://127.0.0.1:1234",
    routing: { mode: "automatic", allowedProviderIds: ["lmStudio", "copilot"] }
  } as NavigatorSettings;
  const coordinator = new LmStudioCoordinator(
    {
      getProviderId: () => provider,
      markUnavailable: () => { connectionState = "unavailable"; },
      getTestedModels: () => [{ providerId: "copilot" }],
      activateTestedProvider: (id: AiProviderId) => { provider = id; connectionState = "connected"; return true; },
      clearLmStudioModelOptions: () => {}
    } as never,
    { stop: async () => ({ state: "stopped", canStart: true, canStop: false }) } as never,
    { getSettings: () => settings } as never,
    {
      getState: () => ({ requestState: "idle", conversationHistory: [] }),
      patchSession: (partial: { connectionState?: string; statusMessage?: { action?: string } }) => {
        if (partial.connectionState) connectionState = partial.connectionState;
        statusAction = partial.statusMessage?.action ?? statusAction;
      },
      notifyStateChanged: () => {},
      saveSettings: async (next: NavigatorSettings) => { savedProvider = next.providerId; return next; }
    } as never
  );

  await coordinator.stopServer();
  assert.equal(provider, "copilot");
  assert.equal(savedProvider, "copilot");
  assert.equal(connectionState, "connected");
  assert.equal(statusAction, undefined);
});

test("ローカル限定の会話では LM Studio 停止後も Copilot に送らず設定リンクを出す", async () => {
  let activated = false;
  let saved = false;
  let connectionState = "connected";
  let statusAction: string | undefined;
  const settings = {
    providerId: "lmStudio",
    lmStudioBaseUrl: "http://127.0.0.1:1234",
    routing: { mode: "automatic", allowedProviderIds: ["lmStudio", "copilot"] }
  } as NavigatorSettings;
  const coordinator = new LmStudioCoordinator(
    {
      getProviderId: () => "lmStudio",
      markUnavailable: () => { connectionState = "unavailable"; },
      getTestedModels: () => [{ providerId: "copilot" }],
      activateTestedProvider: () => { activated = true; return true; },
      clearLmStudioModelOptions: () => {}
    } as never,
    { stop: async () => ({ state: "stopped", canStart: true, canStop: false }) } as never,
    { getSettings: () => settings } as never,
    {
      getState: () => ({ requestState: "idle", conversationHistory: [{ transmissionClass: "localOnly" }] }),
      patchSession: (partial: { connectionState?: string; statusMessage?: { action?: string } }) => {
        if (partial.connectionState) connectionState = partial.connectionState;
        statusAction = partial.statusMessage?.action ?? statusAction;
      },
      notifyStateChanged: () => {},
      saveSettings: async () => { saved = true; return settings; }
    } as never
  );

  await coordinator.stopServer();
  assert.equal(activated, false);
  assert.equal(saved, false);
  assert.equal(connectionState, "unavailable");
  assert.equal(statusAction, "openConnectionSettings");
});

test("LM Studio 接続失敗時もローカル限定の相談画面を維持する", async () => {
  let activated = false;
  let saved = false;
  let serviceConnectionState = "connected";
  const settings = {
    providerId: "lmStudio",
    defaultMode: "manual",
    defaultAssistanceDepth: "low",
    routing: { mode: "automatic", allowedProviderIds: ["lmStudio", "copilot"] }
  } as NavigatorSettings;
  let state = {
    requestState: "idle",
    screen: "main",
    screenHistory: [],
    connectionState: "connected",
    conversationHistory: [{ transmissionClass: "localOnly" }],
    mode: "manual"
  } as unknown as NavigatorSessionState;
  const coordinator = new ConnectionSettingsCoordinator(
    {
      connectAndActivate: async () => ({ activated: false, connectionState: "connected", failureState: "unavailable", previousProviderId: "lmStudio" }),
      getProviderId: () => "lmStudio",
      getState: () => serviceConnectionState,
      markUnavailable: () => { serviceConnectionState = "unavailable"; },
      getLastLmStudioIssue: () => "unreachable",
      getTestedModels: () => [{ providerId: "copilot" }],
      activateTestedProvider: () => { activated = true; return true; }
    } as never,
    { getSettings: () => settings, saveSettings: async () => { saved = true; return settings; } } as never,
    {} as never,
    {
      getState: () => state,
      patchSession: (partial: Partial<NavigatorSessionState>) => { state = { ...state, ...partial }; },
      collectContextPreview: () => ({}),
      notifyStateChanged: () => {}
    } as never
  );

  await coordinator.connect();
  assert.equal(state.screen, "main");
  assert.equal(state.connectionState, "unavailable");
  assert.equal(state.statusMessage?.action, "openConnectionSettings");
  assert.equal(activated, false);
  assert.equal(saved, false);
});

test("LM Studio API応答とCLI停止報告の不一致を起動中と区別する", async () => {
  const service = Object.create(LmStudioServerService.prototype) as {
    output: { appendLine(value: string): void };
    readCliStatus(): Promise<{ available: true; status: { running: false; port: number } }>;
    probeHttp(origin: string): Promise<"lmStudio">;
    getStatus(baseUrl: string): Promise<{ state: string; port?: number; canStart: boolean; canStop: boolean; message?: string }>;
  };
  service.output = { appendLine: () => {} };
  service.readCliStatus = async () => ({ available: true, status: { running: false, port: 1234 } });
  service.probeHttp = async () => "lmStudio";

  const status = await service.getStatus("http://127.0.0.1:1234");

  assert.equal(status.state, "statusMismatch");
  assert.equal(status.canStart, false);
  assert.equal(status.canStop, true);
  assert.match(status.message ?? "", /CLI は停止中/);
});

test("LM Studio停止中の状態更新はCLIを起動しない", async () => {
  let cliStatusChecks = 0;
  const service = Object.create(LmStudioServerService.prototype) as {
    output: { appendLine(value: string): void };
    readCliStatus(): Promise<{ available: true; status: { running: boolean } }>;
    probeHttp(origin: string): Promise<"unreachable">;
    getStatus(baseUrl: string): Promise<{ state: string; canStart: boolean; canStop: boolean }>;
  };
  service.output = { appendLine: () => {} };
  service.readCliStatus = async () => {
    cliStatusChecks++;
    return { available: true, status: { running: false } };
  };
  service.probeHttp = async () => "unreachable";

  const status = await service.getStatus("http://127.0.0.1:1234");

  assert.equal(status.state, "stopped");
  assert.equal(status.canStart, true);
  assert.equal(status.canStop, false);
  assert.equal(cliStatusChecks, 0);
});

test("生成中の編集を古い回答の破棄後に再実行する（実スケジューラと排他制御）", async (t) => {
  let finishFirst!: (result: GuidanceRequestResult) => void;
  const first = new Promise<GuidanceRequestResult>((resolve) => { finishFirst = resolve; });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    if (++calls === 1) { started(); return first; }
    return { ok: true, text: "新しい編集への助言", focus: "continue" };
  });
  t.after(h.dispose);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const runs: Promise<void>[] = [];
  h.scheduler.onDidTriggerAdvice((event) => { runs.push(h.driver.handleAutomaticGuidance(event)); });
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await firstStarted;
  h.changeEditor();
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(500);
  finishFirst({ ok: true, text: "古い助言", focus: "continue" });
  await runs[0];
  assert.equal(calls, 1, "古い回答は破棄し、この時点ではまだ送り直していない");
  // 再送は、生成の完了時刻を起点にしたインターバルを満たしてから。
  t.mock.timers.tick(200);
  await Promise.all(runs);
  assert.equal(calls, 2);
  assert.equal(h.state.requestState, "idle");
  assert.deepEqual(h.state.conversationHistory.map((entry) => entry.text), ["新しい編集への助言"]);
  assert.equal(h.scheduler.getTriggerSnapshot().signals.length, 0);
});

test("編集後の利用制限エラーも表示して接続状態を反映し自動モードを止める", async (t) => {
  const h = await lifecycleHarness(async () => {
    h.changeEditor(); h.restrict();
    return { ok: false, connectionState: "restricted", message: "利用制限" };
  });
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.connectionState, "restricted");
  assert.equal(h.state.mode, "manual");
  assert.equal(h.state.requestState, "idle");
  assert.match(h.state.statusMessage!.text, /利用制限/);
  assert.equal(h.state.conversationHistory.length, 0);
});

test("長い初回生成中の同一診断通知は画面遷移後に再送せず、新しいコード変更は送信する", async (t) => {
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    calls++;
    if (calls === 1) {
      h.scheduler.handleActivity("diagnostics_change");
      t.mock.timers.tick(500); // Both the idle wait and request interval expire.
    }
    return { ok: true, text: "助言", focus: "continue" };
  });
  t.after(h.dispose);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const pending: Promise<void>[] = [];
  const fingerprintCounts: number[] = [];
  h.scheduler.onDidTriggerAdvice(event => {
    fingerprintCounts.push(h.driver.automaticFingerprints.size);
    pending.push(h.driver.handleAutomaticGuidance(event));
  });
  h.scheduler.handleActivity("editor_change");
  t.mock.timers.tick(100);
  await pending[0];
  assert.equal(pending.length, 1, "生成中に消費されたインターバルは完了時点で数え直す");
  t.mock.timers.tick(200);
  await pending[1];
  assert.equal(pending.length, 2, "インターバル経過後に発火し、重複判定を通る");
  assert.equal(fingerprintCounts[1], 1, "待機状態に戻す前に成功した入力を記録する");
  assert.equal(calls, 1);
  assert.equal(h.state.screen, "conversation");
  assert.equal(h.state.conversationHistory.length, 1);
  t.mock.timers.tick(1000);
  assert.equal(pending.length, 2, "インターバルだけでは再生成しない");

  h.editCode("const x = 2;");
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await pending[2];
  assert.equal(calls, 2);
  assert.equal(h.state.conversationHistory.length, 2);
});

test("コードを変えずにカーソル移動やスクロールをしただけなら、次のトリガーでも生成しない", async (t) => {
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    calls++;
    return { ok: true, text: `助言${calls}`, focus: "continue" };
  });
  t.after(h.dispose);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const runs: Promise<void>[] = [];
  h.scheduler.onDidTriggerAdvice((event) => { runs.push(h.driver.handleAutomaticGuidance(event)); });
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await runs[0];
  assert.equal(calls, 1);

  // 回答を読むための操作だけ。コードは変えていない。
  h.moveCursor();
  h.scrollOnly();
  h.scheduler.handleActivity("diagnostics_change");
  t.mock.timers.tick(300);
  await Promise.all(runs);
  assert.equal(runs.length, 2, "トリガー自体は発火する");
  assert.equal(calls, 1, "同じ状況なのでAIへは送らない");
  assert.equal(h.state.conversationHistory.length, 1);
  assert.match(h.state.statusMessage?.text ?? "", /類似した文脈/);

  // 実際にコードを変えたら送る。
  h.editCode("const x = 2;");
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(300);
  await Promise.all(runs);
  assert.equal(calls, 2);
  assert.equal(h.state.conversationHistory.length, 2);
});

test("生成がインターバルより長引いても、完了と同時に次の自動助言を始めない", async (t) => {
  let finish!: (result: GuidanceRequestResult) => void;
  const first = new Promise<GuidanceRequestResult>((resolve) => { finish = resolve; });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    if (++calls === 1) { started(); return first; }
    return { ok: true, text: "2件目の助言", focus: "continue" };
  });
  t.after(h.dispose);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const runs: Promise<void>[] = [];
  h.scheduler.onDidTriggerAdvice((event) => { runs.push(h.driver.handleAutomaticGuidance(event)); });
  h.scheduler.handleActivity("text_edit");
  t.mock.timers.tick(100);
  await firstStarted;

  // 生成がインターバル(200ms)より長引き、その間に言語サーバーの診断通知だけが届く。
  t.mock.timers.tick(500);
  h.scheduler.handleActivity("diagnostics_change");
  t.mock.timers.tick(500);
  assert.equal(h.scheduler.getState().cooldownRemainingMs, 0, "発火時刻を起点にすると生成中にインターバルを使い切る");

  finish({ ok: true, text: "1件目の助言", focus: "continue" });
  await runs[0];
  assert.equal(runs.length, 1, "完了と同時に次を始めない");
  assert.equal(h.state.conversationHistory.length, 1);

  t.mock.timers.tick(199);
  assert.equal(runs.length, 1, "完了時刻からインターバルを数え直す");
  t.mock.timers.tick(1);
  await Promise.all(runs);
  assert.equal(runs.length, 2);
  assert.equal(calls, 1, "コードが変わっていないので重複判定で送信しない");
  assert.equal(h.state.conversationHistory.length, 1);
});

test("追加コンテキストの削除・変更後の自動生成は会話メモリを組み立てず、現在の要件だけを送る", async (t) => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => {
    sent.push(input);
    return { ok: true, text: "OLD_TASK_REQUIREMENT", focus: "continue" };
  });
  t.after(h.dispose);
  h.state.pendingAdditionalContext = "OLD_TASK_REQUIREMENT";
  await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.conversationHistory.length, 1);
  Object.assign(h.driver, { conversationMemoryCoordinator: {
    assemble: async () => { assert.fail("自動生成で履歴や要約を組み立てない"); }
  } });
  await h.driver.setAdditionalContext("");
  h.editCode("const x = 2;");
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent[1].conversationMemory, "");
  assert.equal(sent[1].context.additionalContext, undefined);
  await h.driver.setAdditionalContext("NEW_TASK_REQUIREMENT");
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent[2].conversationMemory, "");
  assert.equal(sent[2].context.additionalContext, "NEW_TASK_REQUIREMENT");
  assert.equal(h.state.conversationHistory.length, 3, "表示・保存する履歴は削除しない");
});

test("s02で開始した生成は別画面で完了しても新しい履歴に保存し、完了先のs04を開ける", async (t) => {
  for (const withExisting of [false, true]) {
    let destination: "settings" | "history" | undefined;
    const h = await lifecycleHarness(async () => {
      if (destination) h.state.screen = destination;
      return { ok: true, text: "保存される回答", focus: "continue" };
    });
    t.after(h.dispose);
    if (withExisting) await h.driver.handleAutomaticGuidance();
    const previousId = h.state.activeConversationStreamId;
    h.state.screen = "main";
    h.editCode("const x = 42;");
    destination = withExisting ? "history" : "settings";
    await h.driver.handleAutomaticGuidance();
    assert.equal(h.state.screen, destination, "完了だけでは表示中の画面を奪わない");
    const target = h.state.guidanceCompletedStreamId!;
    assert.ok(target);
    assert.notEqual(target, previousId);
    assert.equal(h.store.list().length, withExisting ? 2 : 1);
    assert.equal(h.store.get(target)?.entries.length, 1);
    assert.equal(h.store.get(target)?.entries[0].text, "保存される回答");
    await (h.driver as unknown as { selectConversationStream(id: string): Promise<void> }).selectConversationStream(target);
    assert.equal(h.state.screen, "conversation");
    assert.equal(h.state.activeConversationStreamId, target);
    assert.equal(h.state.conversationHistory[0].text, "保存される回答");
  }
});

test("別画面の生成成功を通知し、次の失敗・停止では完了表示を再利用しない", async (t) => {
  for (const cancelled of [false, true]) {
    let calls = 0;
    const h = await lifecycleHarness(async () => ++calls === 1
      ? { ok: true, text: "助言", focus: "continue" }
      : { ok: false, cancelled, connectionState: "connected", message: "回答を表示できませんでした。" });
    t.after(h.dispose);
    h.state.screen = "settings";
    await h.driver.handleAutomaticGuidance();
    assert.equal(h.state.screen, "settings");
    assert.equal(h.state.guidanceCompleted, true);
    assert.equal(h.state.guidanceCompletionRevision, 1);
    h.editCode("const x = 2;");
    await h.driver.handleAutomaticGuidance();
    assert.equal(h.state.guidanceCompleted, false);
    assert.equal(h.state.guidanceCompletionRevision, 1);
    assert.equal(h.state.statusMessage?.scope, "guidance");
    assert.match(h.state.statusMessage?.text ?? "", cancelled ? /中断/ : /表示できません/);
  }
});

test("初回概要の既出情報を実際の履歴作成後も保持し、次の判定へ渡す", async (t) => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async (input) => {
    sent.push(input);
    return sent.length === 1 ? { ok: true, text: "全体像", focus: "overview" }
      : { ok: true, text: "", outcome: "no_advice", focus: "none" };
  });
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance({ signals: [{ reason: "editor_change", occurredAt: 1 }], idleDurationMs: 100 });
  assert.equal(h.store.list().length, 1);
  assert.equal(h.driver.automaticOverviewByFile.get("/repo/app.ts"), "v1");
  h.context.selectedText = "const x = 1;";
  await h.driver.handleAutomaticGuidance({ signals: [{ reason: "selection_change", occurredAt: 2 }], idleDurationMs: 100 });
  assert.equal(sent[1].automaticObservation?.previousFocus, "overview");
  assert.equal(sent[1].automaticObservation?.overviewAlreadyShown, true);
  assert.equal(h.driver.automaticFocusByFile.get("/repo/app.ts"), "none");
  assert.equal(h.store.list().length, 1);
  assert.equal(h.state.conversationHistory.length, 2);
  assert.equal(h.state.conversationHistory[1].focus, "none");
  assert.equal(h.store.get(h.state.activeConversationStreamId!)!.entries.length, 2);
});

test("初回の助言不要は追加コンテキストを保持し、会話を作らず通知する", async (t) => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "", outcome: "no_advice", focus: "none" }));
  t.after(h.dispose);
  h.state.pendingAdditionalContext = "問題文";
  await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.screen, "main");
  assert.equal(h.state.pendingAdditionalContext, "問題文");
  assert.equal(h.state.conversationHistory.length, 0);
  assert.equal(h.store.list().length, 0);
  assert.match(h.state.statusMessage!.text, /追加すべき内容はありませんでした/);
  assert.equal(h.state.requestState, "idle");
});

test("会話途中の追加コンテキストを保存し、次の自動助言から使用する", async (t) => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async (input) => {
    sent.push(input);
    return { ok: true, text: "助言", focus: "continue" };
  });
  t.after(h.dispose);

  await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.screen, "conversation");
  assert.equal(sent.length, 1);

  await h.driver.setAdditionalContext("  変更後の要件\r\n横一列で表示  ");
  assert.equal(sent.length, 1, "追加コンテキストの編集だけではAIを呼び出さない");
  assert.equal(h.state.activeAdditionalContext, "変更後の要件\n横一列で表示");
  assert.equal(
    h.store.get(h.state.activeConversationStreamId!)?.additionalContext,
    "変更後の要件\n横一列で表示"
  );

  await h.driver.handleAutomaticGuidance({
    signals: [{ reason: "text_edit", occurredAt: 1 }],
    idleDurationMs: 100
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].context.additionalContext, "変更後の要件\n横一列で表示");

  await h.driver.setAdditionalContext("   ");
  assert.equal(h.state.activeAdditionalContext, undefined);
  assert.equal(h.store.get(h.state.activeConversationStreamId!)?.additionalContext, undefined);
});

test("助言リクエスト中の追加コンテキスト更新を無視し、開始前の編集内容を保持する", async (t) => {
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  let secondRequestStarted!: () => void;
  const secondStarted = new Promise<void>((resolve) => { secondRequestStarted = resolve; });
  let calls = 0;
  const h = await lifecycleHarness(async () => {
    calls++;
    if (calls === 2) {
      secondRequestStarted();
      await blocked;
    }
    return { ok: true, text: "助言", focus: "continue" };
  });
  t.after(h.dispose);

  await h.driver.handleAutomaticGuidance();
  await h.driver.setAdditionalContext("開始前の要件");
  const streamId = h.state.activeConversationStreamId!;
  assert.equal(h.store.get(streamId)?.additionalContext, "開始前の要件");

  const pending = h.driver.handleAutomaticGuidance({
    signals: [{ reason: "text_edit", occurredAt: 1 }],
    idleDurationMs: 100
  });
  await secondStarted;
  assert.equal(h.state.requestState, "requesting_guidance");

  await h.driver.setAdditionalContext("処理中の変更");
  assert.equal(h.state.activeAdditionalContext, "開始前の要件");
  assert.equal(h.store.get(streamId)?.additionalContext, "開始前の要件");

  unblock();
  await pending;
  assert.equal(h.state.activeAdditionalContext, "開始前の要件");
  assert.equal(h.store.get(streamId)?.additionalContext, "開始前の要件");
});

test("会話の助言不要は保存し、連続した助言不要は通知だけにする", async (t) => {
  let calls = 0;
  const h = await lifecycleHarness(async () => ++calls === 1
    ? { ok: true, text: "最初の助言", focus: "continue" }
    : { ok: true, text: "", outcome: "no_advice", focus: "none", usage: { inputTokens: 10, outputTokens: 12 } });
  t.after(h.dispose);
  await h.driver.handleAutomaticGuidance();
  h.state.screen = "advice_detail";
  const selected = h.state.selectedConversationId;
  h.editCode("const x = 2;");
  await h.driver.handleAutomaticGuidance();
  assert.equal(h.state.screen, "advice_detail");
  assert.equal(h.state.selectedConversationId, selected);
  assert.equal(h.state.conversationHistory.length, 2);
  assert.equal(h.state.conversationHistory[1].tokenUsage?.outputTokens, 12);
  assert.match(h.store.get(h.state.activeConversationStreamId!)!.entries[1].text, /追加すべき内容はありませんでした/);
  h.editCode("const x = 3;");
  await h.driver.handleAutomaticGuidance();
  assert.equal(calls, 3);
  assert.equal(h.state.conversationHistory.length, 2);
  assert.match(h.state.statusMessage!.text, /追加すべき内容はありませんでした/);
});

test("自動助言の収集・送信・保存ラベルが高→低の切替に追従する（全接続先）", async () => {
  for (const providerId of ["copilot", "orcaRouter", "lmStudio", "ollama"] as const) {
    const state = {
      assistanceDepth: "high", mode: "always", screen: "main", requestState: "idle",
      conversationHistory: [], contextPreview: { diagnosticsSummary: [] }
    } as unknown as NavigatorSessionState;
    const settings = { providerId, dailyTokenLimit: 100000, protectedExcludedGlobs: [], excludedGlobs: [] } as unknown as NavigatorSettings;
    const context: GuidanceContext = {
      activeFilePath: "src/app.ts", activeFileExcerpt: "const x = 1;",
      referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: []
    };
    const collected: AssistanceDepth[] = [];
    const sent: GuidanceRequestInput[] = [];
    let editorSnapshot = "app.ts:1:13";
    let documentSnapshot = "app.ts:v1";
    let editWhileResponding = false;
    const driver = Object.create(NavigatorController.prototype) as Driver;
    Object.assign(driver, {
      automaticFingerprints: new Set(),
      automaticFocusByFile: new Map(),
      automaticOverviewByFile: new Map(),
      nextGuidanceRequestId: 1,
      sessionStore: { getState: () => state },
      settingsService: { getSettings: () => settings },
      usageMeter: { isTokenLimitExceeded: () => false },
      connectionSettingsCoordinator: { getCurrentProviderId: () => providerId, getCurrentModelLabel: () => "test model" },
      connectionService: { getProviderId: () => providerId, getState: () => "connected", getConnectedModel: () => ({ providerId, modelId: "test" }) },
      contextCollector: {
        collectPreview: () => state.contextPreview,
        collectGuidanceContext: () => context,
        collectAutomaticObservation: () => ({ triggerReasons: ["text_edit"], idleDurationMs: 12000,
          cursor: { line: 1, column: 13 }, cursorExcerpt: "const x = <<<NAVICOM_CURSOR>>>;", selectionPresent: false }),
        resetAutomaticDiagnosticsBaseline: () => {},
        automaticEditorSnapshot: () => editorSnapshot,
        automaticDocumentSnapshot: () => documentSnapshot
      },
      requestPlanner: new RequestPlanner(),
      requestPlanCoordinator: { externalize: (prepared: PreparedGuidanceRequest) => prepared },
      knowledgeStore: { findReusable: () => [] },
      conversationCoordinator: { ensureStreamForAutomaticResult: async () => state, setGuidanceContext: () => {} },
      providerRoutingCoordinator: new ProviderRoutingCoordinator({ getState: () => "connected" } as never, {} as never),
      conversationMemoryCoordinator: new ConversationMemoryCoordinator({ getConnectedModel: () => ({ providerId, profileSource: {} }) } as never, {} as never, {} as never),
      adviceService: { requestGuidance: async (input: GuidanceRequestInput) => {
        sent.push(input);
        if (editWhileResponding) { editorSnapshot = "app.ts:v3:1:15"; documentSnapshot = "app.ts:v3"; }
        return { ok: true, text: "確認の観点です。", focus: "continue" };
      } },
      patchSession: (patch: Partial<NavigatorSessionState>) => Object.assign(state, patch),
      rememberSelectionContext: (preview: unknown) => preview,
      getGuidanceAdditionalContext: () => undefined,
      collectGuidanceContextForDepth: async (_settings: NavigatorSettings, depth: AssistanceDepth) => {
        collected.push(depth);
        return context;
      },
      executeGuidanceRequest: async (factory: () => Promise<Options | undefined>, _automatic: boolean, onSuccess?: () => void) => {
        const options = await factory();
        const result = options ? await driver.runGuidanceRequest(options, state) : { ok: false };
        if (result.ok) onSuccess?.();
        return result;
      },
      prepareConversationForGuidance: async () => state,
      persistActiveConversationState: async () => {}
    });
    await driver.handleAutomaticGuidance();
    assert.equal(sent[0].assistanceDepth, "high");
    assert.deepEqual(sent[0].automaticObservation?.triggerReasons, ["text_edit"]);
    assert.equal(state.conversationHistory[0].focus, "continue");
    assert.equal(state.latestGuidance?.focus, "continue");
    assert.equal(state.conversationHistory[0].assistanceDepth, "high");
    assert.equal(state.conversationHistory[0].requestPlan?.assistanceDepth, "high");
    assert.equal(state.latestGuidance?.assistanceDepth, "high");
    await driver.handleAutomaticGuidance();
    assert.equal(sent.length, 1, "same context and depth should be suppressed");
    state.assistanceDepth = "low";
    await driver.handleAutomaticGuidance();
    assert.equal(sent.length, 2, "a depth change must allow a new answer");
    assert.equal(sent[1].assistanceDepth, "low");
    assert.equal(state.conversationHistory[1].assistanceDepth, "low");
    assert.equal(state.latestGuidance?.assistanceDepth, "low");
    assert.equal(state.conversationHistory[0].assistanceDepth, "high", "historical labels remain accurate");
    assert.deepEqual(collected, ["high", "high", "low"]);
    context.activeFileExcerpt = "const x = 2;";
    editorSnapshot = "app.ts:v2:1:14";
    documentSnapshot = "app.ts:v2";
    editWhileResponding = true;
    await driver.handleAutomaticGuidance();
    assert.equal(sent.length, 3);
    assert.equal(state.conversationHistory.length, 2, "an answer for code edited during the response must not be displayed or saved");
  }
});


function attachLearningSupport(h: Awaited<ReturnType<typeof lifecycleHarness>>, mode: "manual" | "always") {
  const documentKey = "file:///repo/app.ts";
  learningEditor = { document: { uri: { fsPath: "/repo/app.ts", toString: () => documentKey }, languageId: "typescript", lineCount: 100, version: 1 } } as unknown as vscode.TextEditor;
  h.state.mode = mode;
  h.context.activeFileLanguage = "typescript";
  const topic: StuckTopicSnapshot = { documentKey, topicId: "occ-learning", state: "Struggling", kind: "diagnostic", score: 6,
    groups: ["A", "C"], durationMs: 100000, lineStart: 10, lineEnd: 10, code: "2322" };
  const driver = h.driver as unknown as { stuckSuggestion?: { id: string }; createStuckSuggestion(topic: StuckTopicSnapshot): { id: string } | undefined };
  const completions: Record<string, unknown>[] = [];
  const support = new LearningSupportCoordinator({
    runtime: () => ({ enabled: true, mode: h.state.mode, connected: true, requestIdle: h.state.requestState === "idle",
      composerActive: false, paused: false, focused: true, documentKey, editorIdleMs: 20000, idleDelayMs: 100, requestIntervalMs: 200 }),
    requestReevaluation: () => true, cancelReevaluation: () => {}, log: entry => { completions.push(entry); },
    showSuggestion: value => { driver.stuckSuggestion = value ? driver.createStuckSuggestion(value) : undefined; }
  });
  Object.assign(h.driver, { learningSupport: support, feedbackStore: { getTendencySummary: () => ({ goodPatterns: [], badAvoidPatterns: [] }) }, learningProfileService: { getProfile: () => normalizeLearningProfile({
    knownLanguages: [{ languageId: "php" }], stuckDetectionEnabled: true, stuckInterventionEnabled: true }) } });
  return { support, topic, completions, key: interventionKey(topic), suggestion: () => driver.stuckSuggestion,
    dispose: () => { support.dispose(); learningEditor = undefined; h.dispose(); } };
}

test("Phase 3b: no_advice 後の同じ文脈を1回だけ再判定し、観測に推定を付ける", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "", outcome: "no_advice", focus: "none" }; });
  const l = attachLearningSupport(h, "always"); t.after(l.dispose);
  await h.driver.handleAutomaticGuidance(); assert.equal(sent.length, 1); assert.equal(sent[0].automaticObservation?.struggle, undefined);
  l.support.update([l.topic], [l.key]);
  const event: AutoAdviceTriggerEvent = { signals: [{ reason: "stuck_reevaluation", topicKey: l.key, occurredAt: Date.now() }], idleDurationMs: 100000 };
  await h.driver.handleAutomaticGuidance(event); assert.equal(sent.length, 2);
  assert.equal(sent[1].automaticObservation?.struggle?.level, "likely");
  assert.equal(sent[1].automaticObservation?.struggle?.topic.lineStart, 11);
  await h.driver.handleAutomaticGuidance(event); assert.equal(sent.length, 2);
});

test("Phase 3b: 再判定の発火前に論題が解消していれば、生成しない", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言" }; });
  const l = attachLearningSupport(h, "always"); t.after(l.dispose);
  l.support.update([l.topic], [l.key]); l.support.update([], [l.key]);
  await h.driver.handleAutomaticGuidance({ signals: [{ reason: "stuck_reevaluation", topicKey: l.key, occurredAt: Date.now() }], idleDurationMs: 100000 });
  assert.equal(requests, 0);
});

test("Phase 3b: 文脈収集中に必要時モードへ切り替えたら、自動再判定を送らない", async t => {
  let requests = 0;
  const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "助言" }; });
  const l = attachLearningSupport(h, "always"); t.after(l.dispose);
  l.support.update([l.topic], [l.key]);
  Object.assign(h.driver, { collectGuidanceContextForDepth: async () => { h.state.mode = "manual"; return h.context; } });
  await h.driver.handleAutomaticGuidance({ signals: [{ reason: "stuck_reevaluation", topicKey: l.key, occurredAt: Date.now() }], idleDurationMs: 100000 });
  assert.equal(requests, 0);
});

test("Phase 3b: manual はローカルの提案だけを表示し、クリックで初めて相談する", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "確認する点", focus: "review" }; });
  const l = attachLearningSupport(h, "manual"); t.after(l.dispose);
  l.support.update([l.topic], [l.key]); assert.equal(sent.length, 0); assert.ok(l.suggestion());
  await h.driver.acceptLearningSuggestion(l.suggestion()!.id);
  assert.equal(sent.length, 0, "予想を書く欄を開くだけで、まだ生成しない");
  await h.driver.startHint(hintDraft(h)!.id);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].hint, { stage: 1, prediction: undefined }); assert.equal(sent[0].learnerBackground, undefined); assert.equal(h.state.screen, "conversation");
});

for (const mode of ["manual", "always"] as const) {
  for (const state of ["Watching", "Calm"] as const) {
    test(`Phase 3b: ${mode} の生成中に ${state} へ減衰しても、同じ論題の回答を表示・保存する`, async t => {
      let learning: ReturnType<typeof attachLearningSupport>;
      const h = await lifecycleHarness(async () => {
        learning.support.update([{ ...learning.topic, state, score: state === "Watching" ? 3.5 : 1 }], [learning.key]);
        return { ok: true, text: "エラーの確認ポイント", focus: "review" };
      });
      learning = attachLearningSupport(h, mode); t.after(learning.dispose);
      learning.support.update([learning.topic], [learning.key]);
      if (mode === "manual") await consultStuck(h, learning.suggestion()!.id);
      else await h.driver.handleAutomaticGuidance({ signals: [{ reason: "stuck_reevaluation", topicKey: learning.key, occurredAt: Date.now() }], idleDurationMs: 100000 });
      assert.deepEqual(h.state.conversationHistory.filter(entry => entry.role === "assistant").map(entry => entry.text), ["エラーの確認ポイント"]);
      assert.equal(learning.completions.at(-1)?.outcome, "advice");
      assert.equal(learning.completions.at(-1)?.staleDiscards, 0);
    });
  }

  for (const change of ["resolved", "edited"] as const) {
    test(`Phase 3b: ${mode} の生成中に ${change} になった回答は破棄する`, async t => {
      let learning: ReturnType<typeof attachLearningSupport>;
      const h = await lifecycleHarness(async () => {
        if (change === "resolved") learning.support.update([], [learning.key]);
        else h.editCode("const x = 2;");
        return { ok: true, text: "古い回答", focus: "review" };
      });
      learning = attachLearningSupport(h, mode); t.after(learning.dispose);
      learning.support.update([learning.topic], [learning.key]);
      if (mode === "manual") await consultStuck(h, learning.suggestion()!.id);
      else await h.driver.handleAutomaticGuidance({ signals: [{ reason: "stuck_reevaluation", topicKey: learning.key, occurredAt: Date.now() }], idleDurationMs: 100000 });
      assert.equal(h.state.conversationHistory.filter(entry => entry.role === "assistant").length, 0);
      assert.equal(learning.completions.at(-1)?.outcome, "stale");
      assert.equal(learning.completions.at(-1)?.staleDiscards, 1);
    });
  }
}

test("Phase 3b: manual の相談を送信前に取りやめたら、質問を会話に残さず理由を表示する", async t => {
  let sent = 0;
  const h = await lifecycleHarness(async () => { sent++; return { ok: true, text: "回答", focus: "review" }; });
  const learning = attachLearningSupport(h, "manual"); t.after(learning.dispose);
  learning.support.update([learning.topic], [learning.key]);
  Object.assign(h.driver, { buildCurrentContextGuidanceOptions: async (question: string) => {
    h.editCode("const y = 3;");
    return { kind: "manual", userPrompt: question, assistanceDepth: "standard" };
  } });
  await consultStuck(h, learning.suggestion()!.id);
  assert.equal(sent, 0);
  assert.equal(h.state.conversationHistory.length, 0);
  assert.equal(h.state.screen, "main");
  assert.match(h.state.statusMessage?.text ?? "", /送信しませんでした/);
  assert.equal(learning.completions.at(-1)?.outcome, "stale");
});

test("Phase 3b: manual の回答を生成後に破棄したら、質問も取り除き理由を表示する", async t => {
  const h = await lifecycleHarness(async () => { h.editCode("const x = 2;"); return { ok: true, text: "古い回答", focus: "review" }; });
  const learning = attachLearningSupport(h, "manual"); t.after(learning.dispose);
  learning.support.update([learning.topic], [learning.key]);
  await consultStuck(h, learning.suggestion()!.id);
  assert.equal(h.state.conversationHistory.length, 0);
  assert.equal(h.state.screen, "main");
  assert.match(h.state.statusMessage?.text ?? "", /回答を表示しませんでした/);
});

test("Phase 3b: 日次上限で止めた再判定は試行に数えず、上限解除後に再び相談できる", async t => {
  let limited = true, sent = 0;
  const h = await lifecycleHarness(async () => { sent++; return { ok: true, text: "確認する点", focus: "review" }; });
  const l = attachLearningSupport(h, "always"); t.after(l.dispose);
  Object.assign(h.driver, { usageMeter: { isTokenLimitExceeded: () => limited }, pauseAutoAdviceForTokenLimit: () => {} });
  l.support.update([l.topic], [l.key]);
  const event: AutoAdviceTriggerEvent = { signals: [{ reason: "stuck_reevaluation", topicKey: l.key, occurredAt: Date.now() }], idleDurationMs: 100000 };
  const records = (l.support as unknown as { records: Map<string, { phase: string; retryAfter: number }> }).records;
  for (let i = 0; i < 3; i++) {
    records.get(l.key)!.phase = "scheduled";
    await h.driver.handleAutomaticGuidance(event);
  }
  assert.deepEqual(l.completions.map(entry => [entry.outcome, entry.attempts]), [["skipped", 0], ["skipped", 0], ["skipped", 0]]);
  limited = false;
  records.get(l.key)!.phase = "scheduled";
  await h.driver.handleAutomaticGuidance(event);
  assert.equal(sent, 1);
  assert.equal(l.completions.at(-1)?.outcome, "advice");
});

test("Phase 3b: AIへの要求の失敗だけを通信エラーとして数える", async t => {
  const h = await lifecycleHarness(async () => ({ ok: false, message: "接続できません", connectionState: "connected" }) as unknown as GuidanceRequestResult);
  const l = attachLearningSupport(h, "always"); t.after(l.dispose);
  l.support.update([l.topic], [l.key]);
  await h.driver.handleAutomaticGuidance({ signals: [{ reason: "stuck_reevaluation", topicKey: l.key, occurredAt: Date.now() }], idleDurationMs: 100000 });
  assert.equal(l.completions.at(-1)?.outcome, "error");
  assert.equal(l.completions.at(-1)?.attempts, 1);
});

for (const enabled of [false, true]) {
  test(`Phase 4: 比較チップの実際の相談経路で、履歴の保存はopt-in=${enabled}に従う`, async t => {
    const h = await lifecycleHarness(async () => ({ ok: true, text: "PHPと比較すると、nullの扱いを確認してください。", focus: "review" }));
    const l = attachLearningSupport(h, "manual"); t.after(l.dispose);
    const recorded: string[] = [];
    Object.assign(h.driver, {
      learningProfileService: { getProfile: () => normalizeLearningProfile({ knownLanguages: [{ languageId: "php" }], comparisonMode: "suggest", learningHistoryEnabled: enabled }) },
      diagnostic: () => {},
      comparisonShownAt: new Map(),
      didChangeStateEmitter: { fire() {} },
      feedbackStore: { getTendencySummary: () => ({ goodPatterns: [], badAvoidPatterns: [] }), learningHistory: {
        recordReaction: async () => { recorded.push("click"); },
        recordAnswer: async () => { recorded.push("answer"); }
      } },
      learningSuggestion: { id: "comparison-chip", documentUri: l.topic.documentKey, documentVersion: 1,
        languageId: "php", conceptId: "nullability", targetLanguageId: "typescript", sourceEntryId: "source" }
    });
    await h.driver.acceptLearningSuggestion("comparison-chip");
    assert.deepEqual(recorded, enabled ? ["click", "answer"] : []);
    assert.equal(h.state.conversationHistory.filter(entry => entry.role === "assistant").length, 1);
  });
}

test("Phase 4: 解決を保存した後で履歴を無効にしても、墓標期限内の再発で解決記録を取り消す", async () => {
  let enabled = true;
  const calls: string[] = [];
  const driver = Object.create(NavigatorController.prototype) as { recordStuckHistoryEvent(event: unknown): void };
  Object.assign(driver, {
    learningResolutionIds: new Map(), learningStuckTopics: new Set(),
    learningProfileService: { getProfile: () => normalizeLearningProfile({ learningHistoryEnabled: enabled }) },
    diagnostic: () => {},
    didChangeStateEmitter: { fire() {} },
    feedbackStore: { learningHistory: {
      resolve: async (id: string) => { calls.push(`resolve:${id}`); },
      reopen: async (id: string) => { calls.push(`reopen:${id}`); }
    } }
  });
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: "file:///repo/app.ts", topicId: "occ-1", code: "2322", durationMs: 90_000, lastState: "Watching" });
  enabled = false;
  driver.recordStuckHistoryEvent({ type: "reopened", documentKey: "file:///repo/app.ts", topicId: "occ-1", code: "2322" });
  // 無効の間の新しい解決は保存しない
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: "file:///repo/app.ts", topicId: "occ-2", code: "2322", durationMs: 90_000, lastState: "Watching" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^resolve:/);
  assert.equal(calls[1], `reopen:${calls[0].slice("resolve:".length)}`);
});

test("Phase 4: つまずき判定に至らず（Calm のまま）消えた診断は、解決したつまずきとして保存しない", async () => {
  const calls: string[] = [];
  const driver = Object.create(NavigatorController.prototype) as { recordStuckHistoryEvent(event: unknown): void };
  Object.assign(driver, {
    learningResolutionIds: new Map(), learningStuckTopics: new Set(),
    learningProfileService: { getProfile: () => normalizeLearningProfile({ learningHistoryEnabled: true }) },
    diagnostic: () => {},
    didChangeStateEmitter: { fire() {} },
    feedbackStore: { learningHistory: {
      resolve: async (id: string) => { calls.push(`resolve:${id}`); },
      reopen: async (id: string) => { calls.push(`reopen:${id}`); }
    } }
  });
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: "file:///repo/app.ts", topicId: "occ-calm", code: "2322", durationMs: 5_000, lastState: "Calm" });
  driver.recordStuckHistoryEvent({ type: "reopened", documentKey: "file:///repo/app.ts", topicId: "occ-calm", code: "2322" });
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: "file:///repo/app.ts", topicId: "occ-stuck", code: "2322", durationMs: 120_000, lastState: "Struggling" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^resolve:/);
});

test("Phase 4: 一度つまずき判定に至った発生は、再発・減衰で Calm に戻ってから消えても解決として数える", async () => {
  const calls: string[] = [];
  const driver = Object.create(NavigatorController.prototype) as { recordStuckHistoryEvent(event: unknown): void };
  Object.assign(driver, {
    learningResolutionIds: new Map(), learningStuckTopics: new Set(),
    learningProfileService: { getProfile: () => normalizeLearningProfile({ learningHistoryEnabled: true }) },
    diagnostic: () => {},
    didChangeStateEmitter: { fire() {} },
    feedbackStore: { learningHistory: {
      resolve: async (id: string) => { calls.push(`resolve:${id}`); },
      reopen: async (id: string) => { calls.push(`reopen:${id}`); }
    } }
  });
  const doc = "file:///repo/app.ts";
  const transition = (topicId: string, from: string, to: string) => ({ type: "transition", from, to, documentKey: doc, topicId,
    kind: "diagnostic", state: to, score: 3, groups: ["A"], code: "2322", durationMs: 90_000 });
  // 再発: Watching で解決 → 墓標から再発（検知器は Calm に戻す）→ Calm のまま再び解決
  driver.recordStuckHistoryEvent(transition("occ-reopen", "Calm", "Watching"));
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: doc, topicId: "occ-reopen", code: "2322", durationMs: 90_000, lastState: "Watching" });
  driver.recordStuckHistoryEvent({ type: "reopened", documentKey: doc, topicId: "occ-reopen", code: "2322" });
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: doc, topicId: "occ-reopen", code: "2322", durationMs: 150_000, lastState: "Calm" });
  // 減衰: Watching → Calm に戻ってから解決
  driver.recordStuckHistoryEvent(transition("occ-decay", "Calm", "Watching"));
  driver.recordStuckHistoryEvent(transition("occ-decay", "Watching", "Calm"));
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: doc, topicId: "occ-decay", code: "2322", durationMs: 200_000, lastState: "Calm" });
  // 至っていない発生は数えない
  driver.recordStuckHistoryEvent({ type: "resolved", documentKey: doc, topicId: "occ-calm", code: "2322", durationMs: 5_000, lastState: "Calm" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.startsWith("resolve:")).length, 3);
  assert.equal(calls.filter(call => call.startsWith("reopen:")).length, 1);
  assert.equal(calls[1], `reopen:${calls[0].slice("resolve:".length)}`);
});

test("Phase 4: 比較言語の名前が別の語の一部として出ただけ（Java と JavaScript）では、比較を提示したとして記録しない", async t => {
  const h = await lifecycleHarness(async () => ({ ok: true, text: "JavaScriptでは null と undefined の両方を確認してください。", focus: "review" }));
  const l = attachLearningSupport(h, "manual"); t.after(l.dispose);
  const recorded: string[] = [];
  const shownAt = new Map<string, number>();
  Object.assign(h.driver, {
    learningProfileService: { getProfile: () => normalizeLearningProfile({ knownLanguages: [{ languageId: "java" }], comparisonMode: "suggest", learningHistoryEnabled: true }) },
    diagnostic: () => {},
    comparisonShownAt: shownAt,
    didChangeStateEmitter: { fire() {} },
    feedbackStore: { getTendencySummary: () => ({ goodPatterns: [], badAvoidPatterns: [] }), learningHistory: {
      recordReaction: async () => { recorded.push("click"); },
      recordAnswer: async () => { recorded.push("answer"); }
    } },
    learningSuggestion: { id: "comparison-chip", documentUri: l.topic.documentKey, documentVersion: 1,
      languageId: "java", conceptId: "nullability", targetLanguageId: "typescript", sourceEntryId: "source" }
  });
  await h.driver.acceptLearningSuggestion("comparison-chip");
  assert.equal(h.state.conversationHistory.filter(entry => entry.role === "assistant").length, 1);
  assert.deepEqual(recorded, ["click"]);
  assert.equal(shownAt.has("typescript:nullability:java"), false);
});

test("共有データの読み直しに失敗しても、手元の保存データで送信を続ける", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  const logged: Record<string, unknown>[] = [];
  const busy = async () => { throw new Error("共有データの保存が使用中です。"); };
  Object.assign(h.driver, { diagnostic: (entry: Record<string, unknown>) => { logged.push(entry); },
    feedbackStore: { getTendencySummary: () => undefined, refresh: busy }, knowledgeStore: { findReusable: () => [], refresh: busy } });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1);
  assert.ok(logged.some(entry => entry.event === "shared_storage_refresh_failed"));
});

test("ローカル限定のナレッジは、LAN上のローカルLLMでも再利用し、クラウドでは再利用しない", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  let model: { providerId: string; modelId: string; endpoint?: string } = { providerId: "lmStudio", modelId: "qwen", endpoint: "http://192.168.1.20:1234" };
  const knowledge = { id: "knowledge", localOnly: true, title: "TypeScript", summary: "lesson", body: "lesson", status: "active", createdAt: "", updatedAt: "" };
  const driver = h.driver as unknown as { findReusableKnowledge(context: unknown): unknown[] };
  Object.assign(h.driver, { knowledgeStore: { findReusable: (_context: unknown, _limit: number, filter: (item: typeof knowledge) => boolean) => [knowledge].filter(filter) },
    connectionService: { getConnectedModel: () => model } });
  assert.equal(driver.findReusableKnowledge({}).length, 1);
  model = { providerId: "copilot", modelId: "gpt" };
  assert.equal(driver.findReusableKnowledge({}).length, 0);
});

test("読み直し失敗時は現在のコードで回答し、更新を確認できないナレッジ・評価傾向を送らない", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "助言", focus: "review" }; });
  t.after(h.dispose);
  Object.assign(h.driver, {
    knowledgeStore: { refresh: async () => { throw new Error("busy"); }, findReusable: () => [{ title: "STALE_PRIVATE_KNOWLEDGE", summary: "private" }] },
    feedbackStore: { refresh: async () => { throw new Error("busy"); }, getTendencySummary: () => { throw new Error("must not use old feedback"); } }
  });
  await h.driver.handleAutomaticGuidance();
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].knowledgeItems, []);
  const driver = h.driver as unknown as { currentFeedbackTendency(scope: { kind: "manual" }): unknown };
  assert.equal(driver.currentFeedbackTendency({ kind: "manual" }), undefined);
});

test("Phase 4: 実際の検知器の解決・再発・再解決を、履歴には1件の解決として記録し、つまずかなかった診断は記録しない", async () => {
  const { StuckSignalTracker, diagnosticKindKey } = require("../src/services/StuckSignalTracker") as typeof import("../src/services/StuckSignalTracker");
  const calls: string[] = [];
  const driver = Object.create(NavigatorController.prototype) as { recordStuckHistoryEvent(event: unknown): void };
  Object.assign(driver, {
    learningResolutionIds: new Map(), learningStuckTopics: new Set(),
    learningProfileService: { getProfile: () => normalizeLearningProfile({ learningHistoryEnabled: true }) },
    diagnostic: () => {}, didChangeStateEmitter: { fire() {} },
    feedbackStore: { learningHistory: {
      resolve: async (id: string) => { calls.push(`resolve:${id}`); },
      reopen: async (id: string) => { calls.push(`reopen:${id}`); }
    } }
  });
  const S = 1000, DOC = "file:///workspace/user.ts", FOCUSED = { focused: true, debugging: false };
  const kindKey = diagnosticKindKey("ts", "2322", "Type 'string' is not assignable to type 'number'.");
  const error = (line: number) => ({ kindKey, code: "2322", severity: "error" as const, startLine: line, endLine: line });
  const tracker = new StuckSignalTracker();
  const feed = (events: readonly unknown[]) => events.forEach(event => driver.recordStuckHistoryEvent(event));
  // 同じエラーの近くで書いては消すを繰り返し、Watching まで進む
  feed(tracker.noteDiagnostics(DOC, [error(10)], 0));
  for (let i = 0; i < 6; i++) tracker.noteEdit(DOC, [{ startLine: 10, endLine: 10, insertedLineCount: 0, insertedChars: i % 2 ? 0 : 3, deletedChars: i % 2 ? 3 : 0 }], (5 + i * 10) * S);
  feed(tracker.evaluate(95 * S, FOCUSED));
  // 消えて60秒で解決 → 3分以内に再発（検知器は Calm に戻す）→ もう一度消えて解決
  feed(tracker.noteDiagnostics(DOC, [], 100 * S));
  feed(tracker.evaluate(161 * S, FOCUSED));
  feed(tracker.noteDiagnostics(DOC, [error(11)], 170 * S));
  feed(tracker.noteDiagnostics(DOC, [], 175 * S));
  feed(tracker.evaluate(236 * S, FOCUSED));
  // 別の、すぐ直したエラー（つまずき判定に至らない）
  const quick = diagnosticKindKey("ts", "2304", "Cannot find name 'x'.");
  feed(tracker.noteDiagnostics(DOC, [{ kindKey: quick, code: "2304", severity: "error", startLine: 40, endLine: 40 }], 300 * S));
  feed(tracker.noteDiagnostics(DOC, [], 305 * S));
  feed(tracker.evaluate(366 * S, FOCUSED));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 3, calls.join(","));
  const [first, cancel, second] = calls;
  assert.match(first, /^resolve:/);
  assert.equal(cancel, `reopen:${first.slice("resolve:".length)}`);
  assert.match(second, /^resolve:/);
  assert.notEqual(second, first);
});

test("起動時に旧ナレッジの出典を補完できなかった間は、出典の分からない旧ナレッジを再利用しない", () => {
  const driver = Object.create(NavigatorController.prototype) as { findReusableKnowledge(context: unknown): unknown[]; knowledgeBackfillPending: boolean };
  const old = { id: "old", sourceAdviceId: "answer-1", title: "lesson", summary: "s", body: "b", status: "active", createdAt: "", updatedAt: "" };
  const fresh = { id: "new", referenceSourceIds: [], title: "lesson", summary: "s", body: "b", status: "active", createdAt: "", updatedAt: "" };
  Object.assign(driver, { knowledgeStore: { findReusable: (_context: unknown, _limit: number, filter: (item: unknown) => boolean) => [old, fresh].filter(filter) },
    connectionService: { getConnectedModel: () => ({ providerId: "copilot", modelId: "gpt" }) } });
  driver.knowledgeBackfillPending = true;
  assert.deepEqual(driver.findReusableKnowledge({}).map(item => (item as { id: string }).id), ["new"]);
  driver.knowledgeBackfillPending = false;
  assert.deepEqual(driver.findReusableKnowledge({}).map(item => (item as { id: string }).id), ["old", "new"]);
});

const hintDraft = (h: Awaited<ReturnType<typeof lifecycleHarness>>) =>
  (h.driver as unknown as { hintDraft?: { id: string; question?: string; prediction?: string } }).hintDraft;
const assistants = (h: Awaited<ReturnType<typeof lifecycleHarness>>) => h.state.conversationHistory.filter(entry => entry.role === "assistant");

test("段階的ヒント: 予想を書く欄を開くまではAIを呼ばず、続きは最初の質問と予想を引き継ぐ", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: `ヒント${sent.length}` }; });
  t.after(h.dispose);
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined } });
  await h.driver.askForGuidanceWithCurrentContext("/hint なぜ空になる？");
  assert.equal(sent.length, 0); assert.equal(h.state.conversationHistory.length, 0);
  assert.equal(h.scheduler.isComposerActive(), true, "予想を書いている間は自動助言を待たせる");
  await h.driver.startHint(hintDraft(h)!.id, " x が空 ");
  assert.equal(hintDraft(h), undefined); assert.equal(h.scheduler.isComposerActive(), false);
  assert.deepEqual([sent[0].slashCommand, sent[0].userPrompt, sent[0].hint], ["hint", "なぜ空になる？", { stage: 1, prediction: "x が空" }]);
  assert.equal(h.state.conversationHistory[0].text, "なぜ空になる？\n\n予想: x が空");

  await h.driver.continueHint("unknown"); assert.equal(sent.length, 1);
  await h.driver.continueHint(assistants(h).at(-1)!.id);
  await h.driver.continueHint(assistants(h).at(-1)!.id);
  assert.deepEqual(sent.map(input => input.hint?.stage), [1, 2, 3]);
  assert.ok(sent.every(input => input.userPrompt === "なぜ空になる？" && input.hint?.prediction === "x が空"));
  await h.driver.continueHint(assistants(h).at(-1)!.id);
  assert.equal(sent.length, 3, "段階3の次はない");
  assert.equal(new Set(assistants(h).map(entry => entry.hint?.sessionId)).size, 1);

  await h.driver.solveHint(assistants(h).at(-1)!.id);
  const saved = h.store.get(h.state.activeConversationStreamId!)!.entries;
  assert.deepEqual(saved.filter(entry => entry.role === "assistant").map(entry => [entry.hint?.stage, entry.hint?.solved]), [[1, undefined], [2, undefined], [3, true]]);
  assert.equal(saved.at(-1)!.hint?.question, "なぜ空になる？");
});

test("段階的ヒント: 会話を開き直しても続きから使え、別のファイルを開いていたら元のファイルに戻す", async t => {
  const sent: GuidanceRequestInput[] = [];
  const h = await lifecycleHarness(async input => { sent.push(input); return { ok: true, text: "ヒント" }; });
  t.after(h.dispose);
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined } });
  h.state.contextPreview = { activeFilePath: "app.ts", diagnosticsSummary: [] };
  await h.driver.askForGuidanceWithCurrentContext("/hint");
  await h.driver.startHint(hintDraft(h)!.id);
  const stream = h.state.activeConversationStreamId!;
  await h.driver.selectConversationStream((await h.store.createStream()).id);
  await h.driver.selectConversationStream(stream);
  const opened: string[] = [];
  let found = false;
  const collector = (h.driver as unknown as { contextCollector: { collectPreview(): unknown } }).contextCollector;
  collector.collectPreview = () => ({ activeFilePath: "other.ts", diagnosticsSummary: [] });
  const coordinator = (h.driver as unknown as { requestPlanCoordinator: object }).requestPlanCoordinator;
  Object.assign(coordinator, { openReferencedFile: async (path: string) => { opened.push(path); return found; } });
  await h.driver.continueHint(assistants(h).at(-1)!.id);
  assert.equal(sent.length, 1, "元のファイルを開けなければ、別のファイルでは続けない");
  found = true;
  await h.driver.continueHint(assistants(h).at(-1)!.id);
  assert.deepEqual(opened, ["app.ts", "app.ts"]);
  assert.equal(sent.at(-1)?.hint?.stage, 2);
});

test("段階的ヒント: 生成に失敗したら予想を残し、やめるか別の質問をしたら欄を閉じる", async t => {
  let fail = true, requests = 0;
  const h = await lifecycleHarness(async () => {
    requests++;
    return fail ? { ok: false, message: "接続できません", connectionState: "connected" } as unknown as GuidanceRequestResult : { ok: true, text: "回答" };
  });
  t.after(h.dispose);
  Object.assign(h.driver, { feedbackStore: { getTendencySummary: () => undefined } });
  await h.driver.askForGuidanceWithCurrentContext("/hint");
  const id = hintDraft(h)!.id;
  await h.driver.startHint(id, "予想");
  assert.deepEqual([hintDraft(h)?.id, hintDraft(h)?.prediction], [id, "予想"]);
  h.driver.cancelHint(id);
  assert.equal(hintDraft(h), undefined);
  await h.driver.startHint(id, "予想"); assert.equal(requests, 1, "閉じた欄からは送らない");
  fail = false;
  await h.driver.askForGuidanceWithCurrentContext("/hint");
  await h.driver.askForGuidanceWithCurrentContext("普通の質問");
  assert.equal(hintDraft(h), undefined); assert.equal(requests, 2);
  assert.equal(assistants(h).at(-1)!.hint, undefined);
});

test("段階的ヒント: つまずきの相談は、予想中のスコアの減衰では止めず、解消していれば生成しない", async t => {
  for (const solved of [false, true]) {
    let requests = 0;
    const h = await lifecycleHarness(async () => { requests++; return { ok: true, text: "ヒント" }; });
    const l = attachLearningSupport(h, "manual"); t.after(l.dispose);
    l.support.update([l.topic], [l.key]);
    await h.driver.acceptLearningSuggestion(l.suggestion()!.id);
    l.support.update(solved ? [] : [{ ...l.topic, state: "Watching", score: 3.5 }], [l.key]);
    await h.driver.startHint(hintDraft(h)!.id);
    assert.equal(requests, solved ? 0 : 1);
    assert.equal(hintDraft(h), undefined);
    assert.equal(l.completions.at(-1)?.outcome, solved ? "cancelled" : "advice");
    if (solved) assert.match(h.state.statusMessage?.text ?? "", /ヒントを生成しませんでした/);
  }
});

/** つまずきの相談チップから、予想を書かずに段階1のヒントまで進める。 */
async function consultStuck(h: Awaited<ReturnType<typeof lifecycleHarness>>, suggestionId: string): Promise<void> {
  await h.driver.acceptLearningSuggestion(suggestionId);
  await h.driver.startHint(hintDraft(h)!.id);
}
