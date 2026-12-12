import { spawn } from "node:child_process";
import { databaseLockEndpoint, localDatabasePath, LOCK_KEY_FILE, withDatabaseFileLock, withLeasedDatabaseFileLock } from "../src/services/DatabaseFileLock";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Module from "node:module";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type { NavigatorSessionState } from "../src/shared/types";
import type { KnowledgeCoordinatorHost } from "../src/application/coordinators/KnowledgeCoordinator";
class Uri {
  public readonly scheme = "file";
  public constructor(public readonly fsPath: string) {}
  public get path(): string { return this.fsPath; }
  public toString(): string { return this.fsPath; }
  public with(value: { path: string }): Uri { return new Uri(value.path); }
  public static joinPath(base: Uri, name: string): Uri { return new Uri(path.join(base.fsPath, name)); }
}
class FileSystemError extends Error { public code = "FileNotFound"; }
// 復元の確認・案内の応答と表示内容（テストごとに差し替える）。
const dialogs = { answer: undefined as string | undefined, shown: [] as string[], commands: [] as string[] };
const vscode = { Uri, FileSystemError,
  window: {
    showWarningMessage: async (text: string) => { dialogs.shown.push(text); return dialogs.answer; },
    showInformationMessage: async (text: string) => { dialogs.shown.push(text); return undefined; },
    showErrorMessage: async (text: string) => { dialogs.shown.push(text); return undefined; }
  },
  commands: { executeCommand: async (id: string) => { dialogs.commands.push(id); } },
  workspace: { fs: {
  createDirectory: (uri: Uri) => fs.mkdir(uri.fsPath, { recursive: true }),
  readFile: async (uri: Uri) => { try { return await fs.readFile(uri.fsPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileSystemError(); throw error; } },
  writeFile: (uri: Uri, bytes: Uint8Array) => fs.writeFile(uri.fsPath, bytes),
  rename: async (a: Uri, b: Uri) => { try { await fs.rename(a.fsPath, b.fsPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileSystemError(); throw error; } },
  delete: (uri: Uri) => fs.unlink(uri.fsPath)
} } };
const loader = Module as unknown as { _load(id: string, parent: unknown, main: boolean): unknown }, original = loader._load;
loader._load = (id, parent, main) => id === "vscode" ? vscode : original(id, parent, main);
const { FeedbackStore } = require("../src/services/FeedbackStore") as typeof import("../src/services/FeedbackStore");
const { KnowledgeStore } = require("../src/services/KnowledgeStore") as typeof import("../src/services/KnowledgeStore");
const { ProviderEvaluationStore } = require("../src/services/ProviderEvaluationStore") as typeof import("../src/services/ProviderEvaluationStore");
const { ConversationCoordinator } = require("../src/application/coordinators/ConversationCoordinator") as typeof import("../src/application/coordinators/ConversationCoordinator");
const { ConversationStore } = require("../src/services/ConversationStore") as typeof import("../src/services/ConversationStore");
const { KnowledgeCoordinator } = require("../src/application/coordinators/KnowledgeCoordinator") as typeof import("../src/application/coordinators/KnowledgeCoordinator");
const { AdditionalContextCoordinator } = require("../src/application/coordinators/AdditionalContextCoordinator") as typeof import("../src/application/coordinators/AdditionalContextCoordinator");
const { NavigatorController } = require("../src/application/NavigatorController") as typeof import("../src/application/NavigatorController");
const { ConversationMemoryCoordinator } = require("../src/application/coordinators/ConversationMemoryCoordinator") as typeof import("../src/application/coordinators/ConversationMemoryCoordinator");
loader._load = original;
async function fixture(t: TestContext) {
  const parent = path.resolve(os.tmpdir()), root = await fs.mkdtemp(path.join(parent, "navicom-shared-"));
  const stores: { dispose(): void }[] = [];
  t.after(async () => { stores.forEach(store => store.dispose()); assert.equal(path.dirname(path.resolve(root)), parent); await fs.rm(root, { recursive: true, force: true }); });
  return { root, uri: new Uri(root) as never, stores };
}
const key = { target: "typescript", concept: "nullability", language: "php" };
test("2つの拡張ホストが同じ評価DBを更新しても両方の記録を保持し、削除を再保存しない", async t => {
  const h = await fixture(t), a = new FeedbackStore(h.uri), b = new FeedbackStore(h.uri); h.stores.push(a, b);
  await Promise.all([a.initialize(), b.initialize()]);
  await Promise.all([a.learningHistory.recordReaction("A", key, "click"), b.learningHistory.recordReaction("B", key, "dismiss")]);
  await a.refresh(); assert.equal(a.learningHistory.summary().reactions, 2);
  await a.learningHistory.clear();
  await b.learningHistory.recordReaction("C", key, "click");
  await a.refresh(); assert.equal(a.learningHistory.summary().reactions, 1);
});
test("共有ナレッジ・モデル評価も保存前に他ウィンドウの変更を読み直す", async t => {
  const h = await fixture(t), a = new KnowledgeStore(h.uri), b = new KnowledgeStore(h.uri), p = new ProviderEvaluationStore(h.uri), q = new ProviderEvaluationStore(h.uri);
  h.stores.push(a, b, p, q); await Promise.all([a.initialize(), b.initialize(), p.initialize(), q.initialize()]);
  await Promise.all([a.create({ title: "A", summary: "A", body: "A" }), b.create({ title: "B", summary: "B", body: "B" })]);
  await a.refresh(); assert.equal(a.list({ query: "" }).length, 2);
  const key = { providerId: "copilot" as const, modelId: "auto", taskPurpose: "implementation" as const };
  await Promise.all([p.recordSuccess(key, 10, false), q.recordSuccess(key, 10, false)]);
  await p.refresh(); assert.equal(p.getSuccessfulResponseCount(), 2);
});
test("バックアップを表示できても共有ナレッジの許可は未確認のままにする", async t => {
  const h = await fixture(t);
  const writer = new KnowledgeStore(h.uri);
  const reader = new KnowledgeStore(h.uri);
  h.stores.push(writer, reader);
  await writer.initialize();
  const record = await writer.create({ title: "lesson", summary: "summary", body: "body", referenceSourceIds: ["source"] });
  await writer.setReferenceSourceRevoked("source", true);
  const primary = path.join(h.root, "knowledge.sqlite");
  const savedPrimary = path.join(h.root, "saved.sqlite");
  await fs.rename(primary, savedPrimary);

  await reader.initialize();
  assert.equal(reader.get(record.id)?.title, "lesson");
  assert.equal(reader.isReferenceSourceRevoked("source"), undefined);
  await assert.rejects(reader.refresh(), /正本/);
  await assert.rejects(reader.delete(record.id), /正本/);
  assert.equal(reader.permissionsReadable, false);
  await assert.rejects(fs.stat(primary), { code: "ENOENT" });

  await fs.writeFile(primary, "unreadable test fixture");
  await assert.rejects(reader.refresh(), /正本/);
  assert.equal(reader.isReferenceSourceRevoked("source"), undefined);
  assert.equal(await fs.readFile(primary, "utf8"), "unreadable test fixture");

  await fs.rename(savedPrimary, primary);
  await reader.refresh();
  assert.equal(reader.isReferenceSourceRevoked("source"), true);
});

test("バックアップから復元すると更新を再開し、取り消していない添付の外部送信許可は許可し直すまで未確認にする", async t => {
  const h = await fixture(t);
  const writer = new KnowledgeStore(h.uri), reader = new KnowledgeStore(h.uri), other = new KnowledgeStore(h.uri);
  h.stores.push(writer, reader, other);
  await writer.initialize();
  const record = await writer.create({ title: "lesson", summary: "summary", body: "body", referenceSourceIds: ["source"] });
  await writer.setReferenceSourceRevoked("old", true);
  // 最後の取り消しはバックアップに含まれない（正本だけが持つ）。
  await writer.setReferenceSourceRevoked("source", true);
  const primary = path.join(h.root, "knowledge.sqlite");
  await fs.rm(primary);

  await reader.initialize();
  assert.equal(reader.usingBackup, true);
  assert.equal(await reader.restoreFromBackup(), true);
  assert.equal(reader.usingBackup, false);
  assert.equal(reader.permissionsReadable, true);
  await fs.stat(primary);
  assert.equal(reader.isReferenceSourceRevoked("old"), true, "バックアップにある取り消しは残す");
  assert.equal(reader.isReferenceSourceRevoked("source"), undefined, "欠けた可能性のある取り消しは未確認として扱う");
  assert.equal(reader.isReferenceSourceRevoked("new"), undefined);
  assert.equal(await reader.delete(record.id), true, "ナレッジの更新を再開する");

  await reader.setReferenceSourceRevoked("source", false);
  assert.equal(reader.isReferenceSourceRevoked("source"), false, "許可し直した添付だけ外部送信を再開する");
  await other.initialize();
  assert.equal(other.isReferenceSourceRevoked("source"), false, "許可し直しは他のウィンドウにも共有する");
  assert.equal(other.isReferenceSourceRevoked("new"), undefined);

  assert.equal(await reader.restoreFromBackup(), false, "正本を読めるときは復元しない");
  assert.equal(reader.isReferenceSourceRevoked("source"), false);
  await reader.setReferenceSourceRevoked("source", true);
  assert.equal(reader.isReferenceSourceRevoked("source"), true);
});

test("バックアップ表示中は復元を一度だけ案内し、確認後に復元して送信停止の理由を説明する", async t => {
  const h = await fixture(t);
  const writer = new KnowledgeStore(h.uri), reader = new KnowledgeStore(h.uri);
  h.stores.push(writer, reader);
  await writer.initialize();
  await writer.create({ title: "lesson", summary: "summary", body: "body" });
  await writer.setReferenceSourceRevoked("source", true);
  await fs.writeFile(path.join(h.root, "knowledge.sqlite"), "unreadable test fixture");
  await reader.initialize();
  const diagnostics: string[] = [];
  const driver = Object.assign(Object.create(NavigatorController.prototype), {
    knowledgeStore: reader, unavailableSharedStores: new Set(["knowledge"]), knowledgeRestoreOffered: false,
    writeDiagnostic: (entry: { event: string }) => diagnostics.push(entry.event),
    requestPlanCoordinator: { invalidate: () => {} }, didChangeStateEmitter: { fire: () => {} }
  }) as {
    offerKnowledgeBackupRestore(): void; restoreKnowledgeBackup(): Promise<void>;
    explainReferenceStop(message: string, ids: readonly string[]): string; unavailableSharedStores: Set<string>;
  };
  Object.assign(dialogs, { answer: undefined, shown: [], commands: [] });

  driver.offerKnowledgeBackupRestore();
  driver.offerKnowledgeBackupRestore();
  assert.equal(dialogs.shown.length, 1);
  assert.match(dialogs.shown[0], /バックアップを表示しています/);
  assert.match(driver.explainReferenceStop("停止しました。", ["source"]), /正本を読み込めない.*バックアップから復元/);

  await driver.restoreKnowledgeBackup();
  assert.equal(reader.usingBackup, true, "確認を取り消したら復元しない");
  assert.equal(dialogs.shown.length, 2, "確認画面と重ねて案内を出さない");

  dialogs.answer = "復元";
  await driver.restoreKnowledgeBackup();
  assert.equal(reader.usingBackup, false);
  assert.match(dialogs.shown.at(-1)!, /復元しました/);
  assert.equal(driver.unavailableSharedStores.has("knowledge"), false);
  assert.match(driver.explainReferenceStop("停止しました。", ["source"]), /許可を確認し直す/);
  await reader.setReferenceSourceRevoked("source", false);
  assert.equal(driver.explainReferenceStop("停止しました。", ["source"]), "停止しました。");
  assert.ok(!diagnostics.includes("knowledge_restore_failed"));
});

test("別ワークスペースの起動と全履歴削除で、共通DB内の他ワークスペースの評価を消さない", async t => {
  const h = await fixture(t), feedback = new FeedbackStore(h.uri); h.stores.push(feedback); await feedback.initialize();
  for (const id of ["A", "B"]) await feedback.saveFeedback({ conversationEntryId: id, rating: "good", reasons: ["concrete"], comment: "" }, { kind: "manual" });
  let state = { requestState: "idle", screen: "history", screenHistory: [] } as unknown as NavigatorSessionState;
  const coordinator = new ConversationCoordinator({ listEntryIds: () => ["B"], pruneToLimit: async () => ({ streamIds: [], entryIds: [] }),
    getActiveStreamId: () => undefined, list: () => [], deleteAllStreams: async () => {} } as never, feedback,
    { getState: () => state, patchSession: (partial: Partial<NavigatorSessionState>) => { state = { ...state, ...partial }; }, resetAutomaticFingerprint() {}, resolveHomeScreen: () => "main" } as never);
  await coordinator.restore(); assert.deepEqual(feedback.listConversationEntryIds().sort(), ["A", "B"]);
  await coordinator.deleteAllStreams(); assert.deepEqual(feedback.listConversationEntryIds(), ["A"]);
});
test("ローカル限定の会話をクラウドでナレッジ化せず、ローカルの下書きにも送信区分を保存する", async t => {
  const h = await fixture(t), knowledge = new KnowledgeStore(h.uri); h.stores.push(knowledge); await knowledge.initialize();
  let called = 0, model = { providerId: "orcaRouter", modelId: "cloud", endpoint: "https://cloud.test" };
  const state = { requestState: "idle", screen: "conversation", screenHistory: [], conversationHistory: [
    { id: "local", role: "assistant", text: "private", kind: "manual", createdAt: "2026-12-01", transmissionClass: "localOnly" }
  ] } as unknown as NavigatorSessionState;
  const coordinator = new KnowledgeCoordinator(knowledge, {} as never, { getConnectedModel: () => model } as never,
    { createKnowledgeDraft: async () => { called++; return { ok: true, draft: { title: "lesson", summary: "private", body: "private" } }; } } as never,
    { getState: () => state, prepareHistory: async entries => entries, getConfirmedHistory: entries => entries, patchSession: partial => Object.assign(state, partial), getCurrentModelLabel: () => model.modelId, getGuidanceContext: () => undefined });
  await coordinator.save("local"); assert.equal(called, 0);
  model = { providerId: "ollama", modelId: "local", endpoint: "http://localhost:11434" };
  await coordinator.save("local"); assert.equal(called, 1);
  const saved = knowledge.list({ query: "" })[0]; assert.equal(saved.localOnly, true);
  await knowledge.approve(saved.id);
  assert.equal(knowledge.findReusable({ diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [], referencedFiles: [] }).length, 0);
});

test("別ウィンドウでの取り消しを、ナレッジ化と手動圧縮の送信前に読み直す", async t => {
  const h = await fixture(t);
  const writer = new KnowledgeStore(h.uri), reader = new KnowledgeStore(h.uri);
  h.stores.push(writer, reader);
  await writer.initialize();
  await reader.initialize();
  const refs = new AdditionalContextCoordinator({ list: () => [] } as never, () => {}, () => [], {
    isRevoked: id => reader.isReferenceSourceRevoked(id), set: (id, revoked) => reader.setReferenceSourceRevoked(id, revoked)
  });
  const state = { requestState: "idle", activeConversationStreamId: "stream", conversationHistory: [
    { id: "answer", role: "assistant", text: "derived", kind: "manual", transmissionClass: "cloudAllowed",
      requestPlan: { referenceSourceIds: ["source"], referenceLocalOnly: false, targetFiles: [] } }
  ] } as unknown as NavigatorSessionState;
  const sessionStore = { getState: () => state };
  const patchSession = (patch: Partial<NavigatorSessionState>) => Object.assign(state, patch);
  const connection = { getConnectedModel: () => ({ providerId: "copilot", modelId: "cloud" }), getTestedModels: () => [] };
  const conversations = { get: () => ({ revision: 1 }), getContextSources: () => [] };
  const controller = Object.create(NavigatorController.prototype) as InstanceType<typeof NavigatorController>;
  const historyHost = controller as unknown as { prepareReferenceHistory: KnowledgeCoordinatorHost["prepareHistory"] };
  const knowledgeCoordinator = new KnowledgeCoordinator(reader, conversations as never, connection as never,
    { createKnowledgeDraft: () => assert.fail("外部へ送信した") } as never,
    { getState: sessionStore.getState, prepareHistory: (entries, stream) => historyHost.prepareReferenceHistory(entries, stream),
      getConfirmedHistory: entries => refs.protectHistory(entries, [], true), patchSession, getCurrentModelLabel: () => undefined, getGuidanceContext: () => undefined });
  Object.assign(controller, { sessionStore, patchSession, knowledgeStore: reader, knowledgeCoordinator, referenceContext: refs,
    conversationStore: conversations, settingsService: { getSettings: () => ({ protectedExcludedGlobs: [], excludedGlobs: [] }) },
    conversationMemoryCoordinator: new ConversationMemoryCoordinator(connection as never, conversations as never, {} as never) });

  for (const action of ["knowledge", "compact"]) {
    await writer.setReferenceSourceRevoked("source", false);
    await reader.refresh();
    await writer.setReferenceSourceRevoked("source", true);
    assert.equal(reader.isReferenceSourceRevoked("source"), false);
    if (action === "knowledge") {
      await controller.saveKnowledge("answer");
      assert.match(state.statusMessage?.text ?? "", /このPC上/);
    } else {
      assert.equal((await controller.compactActiveConversation("withoutLocal")).status, "blocked");
    }
    assert.equal(reader.isReferenceSourceRevoked("source"), true);
    assert.equal(state.requestState, "idle");
  }
});

test("取り消しの記録を読めない間のナレッジに、許可済みの資料の制限を残さない", async t => {
  const h = await fixture(t), knowledge = new KnowledgeStore(h.uri); h.stores.push(knowledge); await knowledge.initialize();
  let revoked: boolean | undefined;
  const refs = new AdditionalContextCoordinator({ list: () => [] } as never, () => {}, () => [], { isRevoked: () => revoked, set: async () => {} });
  const entry = (id: string) => ({ id, role: "assistant", text: "derived", kind: "manual", createdAt: "2026-12-01", transmissionClass: "cloudAllowed",
    requestPlan: { referenceSourceIds: ["source"], referenceLocalOnly: false, targetFiles: [] } });
  const state = { requestState: "idle", screen: "conversation", screenHistory: [], conversationHistory: [entry("unknown")] } as unknown as NavigatorSessionState;
  const model = { providerId: "ollama", modelId: "local", endpoint: "http://localhost:11434" };
  const coordinator = new KnowledgeCoordinator(knowledge, {} as never, { getConnectedModel: () => model } as never,
    { createKnowledgeDraft: async () => ({ ok: true, draft: { title: "lesson", summary: "s", body: "b" } }) } as never,
    { getState: () => state, prepareHistory: async entries => refs.protectHistory(entries), getConfirmedHistory: entries => refs.protectHistory(entries, [], true),
      patchSession: partial => Object.assign(state, partial), getCurrentModelLabel: () => model.modelId, getGuidanceContext: () => undefined });
  await coordinator.save("unknown");
  assert.equal(knowledge.getBySourceAdviceId("unknown")?.referenceAccess, "permitted");
  assert.deepEqual(knowledge.getBySourceAdviceId("unknown")?.referenceSourceIds, ["source"]);
  revoked = true; state.conversationHistory = [entry("revoked")] as never;
  await coordinator.save("revoked");
  assert.equal(knowledge.getBySourceAdviceId("revoked")?.referenceAccess, "localOnly");
});

test("排他の待ちは中断でき、中断しても取り消しの記録と後の読み直しに影響しない", { timeout: 15_000 }, async t => {
  const h = await fixture(t), knowledge = new KnowledgeStore(h.uri), feedback = new FeedbackStore(h.uri), provider = new ProviderEvaluationStore(h.uri);
  h.stores.push(knowledge, feedback, provider);
  await knowledge.initialize(); await feedback.initialize(); await provider.initialize();
  await knowledge.setReferenceSourceRevoked("source", true);
  for (const store of [knowledge, feedback, provider]) {
    let release!: () => void, held!: () => void;
    const locked = new Promise<void>(resolve => { held = resolve; });
    const owner = withDatabaseFileLock((store as unknown as { dbUri: never }).dbUri, () => new Promise<void>(resolve => { release = resolve; held(); }));
    await locked;
    const abort = new AbortController(), started = Date.now(), pending = store.refresh(abort.signal);
    setTimeout(() => abort.abort(), 50);
    try {
      await assert.rejects(pending, { name: "AbortError" });
      assert.ok(Date.now() - started < 1_000);
    } finally { release(); await owner; }
    await store.refresh();
  }
  assert.equal(knowledge.isReferenceSourceRevoked("source"), true);

  const file = new Uri(path.join(h.root, "leased.sqlite")) as never, abort = new AbortController();
  await withLeasedDatabaseFileLock(file, async () => {
    setTimeout(() => abort.abort(), 50);
    await assert.rejects(withLeasedDatabaseFileLock(file, async () => assert.fail("排他中に実行した"), abort.signal), { name: "AbortError" });
  });
  assert.equal(await withLeasedDatabaseFileLock(file, async () => "ok"), "ok");
});

test("異なるNodeプロセス間でも読込と保存を排他し、終了した所有者のロックを回復する", { timeout: 15_000 }, async t => {
  const h = await fixture(t), counter = path.join(h.root, "counter"), lockModule = require.resolve("../src/services/DatabaseFileLock");
  await fs.writeFile(counter, "0");
  const script = `const fs=require('node:fs/promises'); const {withDatabaseFileLock}=require(process.argv[1]);
    (async()=>{for(let i=0;i<8;i++)await withDatabaseFileLock({scheme:'file',fsPath:process.argv[2]},async()=>{
      const n=Number(await fs.readFile(process.argv[2],'utf8'));await new Promise(r=>setTimeout(r,2));await fs.writeFile(process.argv[2],String(n+1));
    });})().catch(e=>{console.error(e);process.exitCode=1});`;
  const run = () => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, lockModule, counter], { stdio: "pipe", windowsHide: true });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let error = ""; child.stderr.on("data", data => { error += String(data); });
    child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(error)));
  });
  await Promise.all([run(), run()]); assert.equal(await fs.readFile(counter, "utf8"), "16");
  const owner = spawn(process.execPath, ["-e", `const {withDatabaseFileLock}=require(process.argv[1]);
    withDatabaseFileLock({scheme:'file',fsPath:process.argv[2]},async()=>{console.log('locked');await new Promise(()=>{setInterval(()=>{},1000)});});`, lockModule, counter], { stdio: "pipe", windowsHide: true });
  t.after(() => { if (owner.exitCode === null) owner.kill(); });
  await new Promise<void>((resolve, reject) => { owner.stdout.once("data", () => resolve()); owner.once("error", reject); });
  await new Promise<void>(resolve => { owner.once("exit", () => resolve()); owner.kill(); });
  let recovered = false;
  await withDatabaseFileLock(new Uri(counter) as never, async () => { recovered = true; });
  assert.equal(recovered, true);
});
test("旧ローカルナレッジの送信区分と、時刻のない旧反応データを安全側で移行する", async t => {
  const h = await fixture(t), SQL = await require("sql.js")(), db = new SQL.Database();
  db.run(`CREATE TABLE learning_reactions(id TEXT PRIMARY KEY, target TEXT, concept TEXT, language TEXT, reaction TEXT);
    INSERT INTO learning_reactions VALUES('a','typescript','nullability','php','good');
    CREATE TABLE knowledge(id TEXT PRIMARY KEY, title TEXT, summary TEXT, body TEXT, status TEXT, source_advice_id TEXT,
      provider_id TEXT, model_id TEXT, model_label TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO knowledge VALUES('old','old','old','old','active',NULL,'ollama','local','local','2026','2026');`);
  const knowledge = new KnowledgeStore(h.uri), feedback = new FeedbackStore(h.uri); h.stores.push(knowledge, feedback);
  Object.assign(knowledge, { db });
  (knowledge as unknown as { migrate(): void }).migrate();
  assert.equal(knowledge.get("old")?.localOnly, true);
  const copy = new SQL.Database(db.export()); Object.assign(feedback, { db: copy });
  feedback.learningHistory.initializeSchema();
  assert.equal(feedback.learningHistory.summary().reactions, 1);
  assert.equal(feedback.learningHistory.comparisonIntervals().size, 0);
});

const { assertConversationDestination, conversationDestination } = require("../src/shared/conversationTransmission") as typeof import("../src/shared/conversationTransmission");

test("旧ロックのPIDが再利用されていてもIPC排他は妨げられない", { skip: process.platform !== "win32" && process.platform !== "linux" }, async t => {
  const h = await fixture(t), db = path.join(h.root, "feedback.sqlite"), lock = `${db}.lock`;
  await fs.writeFile(lock, `${process.ppid}:stale`); // 生存中の別プロセスのPID
  const past = new Date(Date.now() - 60_000); await fs.utimes(lock, past, past);
  const started = Date.now();
  assert.equal(await withDatabaseFileLock(new Uri(db) as never, async () => "ok"), "ok");
  assert.ok(Date.now() - started < 2_000);
  assert.equal(await fs.readFile(lock, "utf8"), `${process.ppid}:stale`, "旧ファイルは現在の排他とは独立しており、削除不要");
});

test("旧回収用ファイルが残っていてもIPC排他の取得は妨げられない", async t => {
  const h = await fixture(t), db = path.join(h.root, "feedback.sqlite"), lock = `${db}.lock`;
  await fs.writeFile(lock, "999999:dead"); await fs.writeFile(`${lock}.recovery`, "");
  const past = new Date(Date.now() - 60_000); await fs.utimes(`${lock}.recovery`, past, past);
  const started = Date.now();
  assert.equal(await withDatabaseFileLock(new Uri(db) as never, async () => "ok"), "ok");
  assert.ok(Date.now() - started < 2_000);
});

test("GC・デバッガ停止に相当する9秒間のプロセス停止でも、実行中の所有者からロックを奪わない", {
  timeout: 20_000, skip: process.platform !== "win32" && process.platform !== "linux"
}, async t => {
  const h = await fixture(t), db = path.join(h.root, "paused.sqlite"), marker = path.join(h.root, "finished");
  const child = spawn(process.execPath, ["-e", `const {withDatabaseFileLock}=require(process.argv[1]);
    withDatabaseFileLock({scheme:'file',fsPath:process.argv[2]},async()=>{
      await new Promise(r=>process.stdout.write('locked',r));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,9000);
      require('node:fs').writeFileSync(process.argv[3],'done');
    }).catch(e=>{console.error(e);process.exitCode=1});`, require.resolve("../src/services/DatabaseFileLock"), db, marker], { stdio: "pipe", windowsHide: true });
  const exited = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(`owner exit ${code}`))); });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("error", reject); });
  await withDatabaseFileLock(new Uri(db) as never, async () => { assert.equal(await fs.readFile(marker, "utf8"), "done"); });
  await exited;
});

test("送信判定: ローカルLLMの会話はLAN上のローカルLLMにも送れ、参照資料はこのPC上だけ、クラウドには送らない", () => {
  const local = [{ id: "a1", role: "assistant", text: "a", providerId: "lmStudio", transmissionClass: "localOnly" }] as never[];
  const reference = [{ id: "a2", role: "assistant", text: "a", providerId: "lmStudio", transmissionClass: "localOnly",
    requestPlan: { referenceLocalOnly: true } }] as never[];
  const loopback = conversationDestination({ providerId: "lmStudio", modelId: "qwen", endpoint: "http://127.0.0.1:1234" });
  const lan = conversationDestination({ providerId: "lmStudio", modelId: "qwen", endpoint: "http://192.168.1.20:1234" });
  const lanOllama = conversationDestination({ providerId: "ollama", modelId: "llama3", endpoint: "http://gpu-box.local:11434" });
  const ollamaCloud = conversationDestination({ providerId: "ollama", modelId: "gpt-oss:120b-cloud", endpoint: "http://127.0.0.1:11434" });
  const cloud = conversationDestination({ providerId: "copilot", modelId: "gpt" });
  assert.doesNotThrow(() => assertConversationDestination(local, loopback));
  assert.doesNotThrow(() => assertConversationDestination(local, lan));
  assert.doesNotThrow(() => assertConversationDestination(local, lanOllama));
  assert.throws(() => assertConversationDestination(local, ollamaCloud), /クラウドの接続先/);
  assert.throws(() => assertConversationDestination(local, cloud), /クラウドの接続先/);
  assert.doesNotThrow(() => assertConversationDestination(reference, loopback));
  assert.throws(() => assertConversationDestination(reference, lan), /このPC上のローカルLLM/);
  assert.throws(() => assertConversationDestination(reference, cloud), /このPC上のローカルLLM/);
});

test("クラウド接続中も、既存のローカル限定ナレッジは新しい送信をせず開ける", async t => {
  const h = await fixture(t), knowledge = new KnowledgeStore(h.uri); h.stores.push(knowledge); await knowledge.initialize();
  const record = await knowledge.create({ title: "local", summary: "local", body: "local", sourceAdviceId: "answer", localOnly: true });
  let requests = 0;
  const state = { requestState: "idle", screen: "conversation", screenHistory: [], conversationHistory: [
    { id: "answer", role: "assistant", kind: "manual", text: "private", transmissionClass: "localOnly", requestPlan: { referenceLocalOnly: true } }
  ] } as unknown as NavigatorSessionState;
  const coordinator = new KnowledgeCoordinator(knowledge, {} as never, { getConnectedModel: () => ({ providerId: "copilot", modelId: "cloud" }) } as never,
    { createKnowledgeDraft: async () => { requests++; throw new Error("must not send"); } } as never,
    { getState: () => state, prepareHistory: async entries => entries, getConfirmedHistory: entries => entries, patchSession: partial => Object.assign(state, partial), getCurrentModelLabel: () => "cloud", getGuidanceContext: () => undefined });
  await coordinator.save("answer");
  assert.equal(requests, 0); assert.equal(state.screen, "knowledge_detail"); assert.equal(state.selectedKnowledgeId, record.id);
});
test("会話削除後の評価削除失敗は再起動後もIDキューから再試行し、他ワークスペースの評価は残す", async t => {
  const h = await fixture(t), store = new ConversationStore(h.uri), feedback = new FeedbackStore(h.uri); h.stores.push(store, feedback);
  await Promise.all([store.initialize(), feedback.initialize()]);
  const stream = await store.createStream();
  await store.saveStream({ ...stream, entries: [{ id: "owned", role: "assistant", kind: "manual", text: "answer", createdAt: new Date().toISOString() }] });
  for (const id of ["owned", "other-workspace"]) await feedback.saveFeedback({ conversationEntryId: id, rating: "good", reasons: ["concrete"], comment: "private comment" }, { kind: "manual" });
  const remove = feedback.deleteByConversationEntryIds.bind(feedback);
  feedback.deleteByConversationEntryIds = async () => { throw new Error("disk unavailable"); };
  let state = { requestState: "idle", screen: "history", screenHistory: [] } as unknown as NavigatorSessionState;
  const host = { getState: () => state, patchSession: (partial: Partial<NavigatorSessionState>) => { state = { ...state, ...partial }; }, resetAutomaticFingerprint() {}, resolveHomeScreen: () => "main" as const };
  await new ConversationCoordinator(store, feedback, host as never).deleteStream(stream.id);
  assert.equal(store.get(stream.id), undefined); assert.deepEqual(store.listPendingFeedbackDeletionIds(), ["owned"]);
  assert.match(state.statusMessage?.text ?? "", /再試行/);
  const reopened = new ConversationStore(h.uri); h.stores.push(reopened); await reopened.initialize();
  assert.deepEqual(reopened.listPendingFeedbackDeletionIds(), ["owned"]);
  feedback.deleteByConversationEntryIds = remove;
  await new ConversationCoordinator(reopened, feedback, host as never).restore();
  assert.deepEqual(feedback.listConversationEntryIds(), ["other-workspace"]); assert.deepEqual(reopened.listPendingFeedbackDeletionIds(), []);
});
test("全履歴削除・保存上限による削除も、評価の削除IDを会話と同じ保存に記録する", async t => {
  const h = await fixture(t), store = new ConversationStore(h.uri); h.stores.push(store); await store.initialize();
  const a = await store.createStream();
  await store.saveStream({ ...a, entries: [{ id: "pruned", role: "assistant", kind: "manual", text: "a", createdAt: new Date().toISOString() }] });
  await store.pruneToLimit(0); assert.deepEqual(store.listPendingFeedbackDeletionIds(), ["pruned"]);
  const b = await store.createStream();
  await store.saveStream({ ...b, entries: [{ id: "deleted-all", role: "assistant", kind: "manual", text: "b", createdAt: new Date().toISOString() }] });
  await store.deleteAllStreams(); assert.deepEqual(store.listPendingFeedbackDeletionIds().sort(), ["deleted-all", "pruned"]);
  await store.acknowledgeFeedbackDeletions(["pruned"]); assert.deepEqual(store.listPendingFeedbackDeletionIds(), ["deleted-all"]);
});

test("会話DBへの削除保存が失敗したら、会話と削除IDキューを両方巻き戻す", async t => {
  const h = await fixture(t), store = new ConversationStore(h.uri); h.stores.push(store); await store.initialize();
  const stream = await store.createStream();
  await store.saveStream({ ...stream, entries: [{ id: "rollback", role: "assistant", kind: "manual", text: "answer", createdAt: new Date().toISOString() }] });
  const internals = store as unknown as { persist(): Promise<void> };
  const persist = internals.persist.bind(store);
  internals.persist = async () => { throw new Error("disk full"); };
  await assert.rejects(store.deleteStream(stream.id), /disk full/);
  assert.equal(store.get(stream.id)?.entries[0].id, "rollback"); assert.deepEqual(store.listPendingFeedbackDeletionIds(), []);
  internals.persist = persist;
  await store.deleteStream(stream.id);
  internals.persist = async () => { throw new Error("disk full"); };
  await assert.rejects(store.acknowledgeFeedbackDeletions(["rollback"]), /disk full/);
  assert.deepEqual(store.listPendingFeedbackDeletionIds(), ["rollback"]);
});

test("ナレッジの送信区分も共通の判定を使い、Ollamaのクラウドモデルで作った下書きはローカル限定にしない", async t => {
  const h = await fixture(t), knowledge = new KnowledgeStore(h.uri); h.stores.push(knowledge); await knowledge.initialize();
  const base = { title: "lesson", summary: "summary", body: "body" };
  assert.equal((await knowledge.create({ ...base, providerId: "lmStudio", modelId: "qwen" })).localOnly, true);
  assert.equal((await knowledge.create({ ...base, providerId: "ollama", modelId: "gpt-oss:120b-cloud" })).localOnly, false);
  assert.equal((await knowledge.create({ ...base, providerId: "ollama", modelId: "gpt-oss:120b-cloud", localOnly: true })).localOnly, true);
  assert.equal((await knowledge.create({ ...base, providerId: "copilot", modelId: "gpt" })).localOnly, false);
});

test("排他用の名前は利用者だけが読める鍵から作り、保存先のパスだけからは推測できない", async t => {
  const a = await fixture(t), b = await fixture(t);
  const fileA = path.join(a.root, "feedback.sqlite"), sameNameInB = path.join(b.root, "feedback.sqlite");
  const first = await databaseLockEndpoint(fileA);
  assert.equal(await databaseLockEndpoint(fileA), first, "同じ保存先・同じ鍵なら同じ名前（別プロセスでも一致する）");
  assert.notEqual(await databaseLockEndpoint(path.join(a.root, "knowledge.sqlite")), first);
  const unsalted = createHash("sha256").update(process.platform === "win32" ? path.resolve(fileA).toLowerCase() : path.resolve(fileA)).digest("hex");
  assert.ok(!first.includes(unsalted));
  const secret = (await fs.readFile(path.join(a.root, LOCK_KEY_FILE), "utf8")).trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.notEqual((await fs.readFile(path.join(b.root, LOCK_KEY_FILE), "utf8").catch(() => "")).trim(), secret);
  await databaseLockEndpoint(sameNameInB);
  assert.notEqual((await fs.readFile(path.join(b.root, LOCK_KEY_FILE), "utf8")).trim(), secret, "鍵は保存先フォルダごとにランダム");
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(a.root, LOCK_KEY_FILE))).mode & 0o777, 0o600);
});

test("作成途中で壊れたまま残った鍵ファイルは作り直す", async t => {
  const h = await fixture(t), keyFile = path.join(h.root, LOCK_KEY_FILE);
  await fs.writeFile(keyFile, "");
  const past = new Date(Date.now() - 60_000); await fs.utimes(keyFile, past, past);
  const endpoint = await databaseLockEndpoint(path.join(h.root, "feedback.sqlite"));
  assert.ok(endpoint.includes("navicom-db-"));
  assert.match((await fs.readFile(keyFile, "utf8")).trim(), /^[0-9a-f]{64}$/);
});

test("ファイル方式（macOS等）: PIDが再利用されていても、更新の止まったロックは回収する", async t => {
  const h = await fixture(t), db = path.join(h.root, "feedback.sqlite"), lock = `${db}.lock`;
  await fs.writeFile(lock, `${process.ppid}:stale`);
  const past = new Date(Date.now() - 60_000); await fs.utimes(lock, past, past);
  const started = Date.now();
  assert.equal(await withLeasedDatabaseFileLock(new Uri(db) as never, async () => "ok"), "ok");
  assert.ok(Date.now() - started < 2_000);
  await assert.rejects(fs.stat(lock));
});

test("ファイル方式（macOS等）: 回収中に異常終了して残った回収用ファイルがあっても回収する", async t => {
  const h = await fixture(t), db = path.join(h.root, "feedback.sqlite"), lock = `${db}.lock`;
  await fs.writeFile(lock, "999999:dead"); await fs.writeFile(`${lock}.recovery`, "");
  const past = new Date(Date.now() - 60_000); await fs.utimes(`${lock}.recovery`, past, past);
  const started = Date.now();
  assert.equal(await withLeasedDatabaseFileLock(new Uri(db) as never, async () => "ok"), "ok");
  assert.ok(Date.now() - started < 2_000);
});

test("ファイル方式（macOS等）: 保持中は更新時刻を進め、待っている側は解放まで取得しない", { timeout: 15_000 }, async t => {
  const h = await fixture(t), db = path.join(h.root, "feedback.sqlite"), lock = `${db}.lock`;
  let firstMtime = 0, lastMtime = 0;
  const order: string[] = [];
  const first = withLeasedDatabaseFileLock(new Uri(db) as never, async () => {
    firstMtime = (await fs.stat(lock)).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 2_600));
    lastMtime = (await fs.stat(lock)).mtimeMs;
    order.push("first-end");
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  await withLeasedDatabaseFileLock(new Uri(db) as never, async () => { order.push("second"); });
  await first;
  assert.ok(lastMtime > firstMtime);
  assert.deepEqual(order, ["first-end", "second"]);
});

/** VS Code が globalStorageUri として渡す vscode-userdata スキームの URI（実体はローカルのフォルダ） */
class UserDataUri extends Uri {
  public override readonly scheme = "vscode-userdata" as never;
  public override with(value: { path: string }): Uri { return new UserDataUri(value.path); }
  public static override joinPath(base: Uri, name: string): Uri { return new UserDataUri(path.join(base.fsPath, name)); }
}

test("VS Code が保存領域を vscode-userdata スキームで渡しても、共有DBを初期化・保存でき、排他もかかる", async t => {
  const h = await fixture(t), storage = new UserDataUri(h.root) as never;
  const joinPath = vscode.Uri.joinPath;
  vscode.Uri.joinPath = (base: Uri, name: string) => base instanceof UserDataUri ? UserDataUri.joinPath(base, name) : joinPath(base, name);
  t.after(() => { vscode.Uri.joinPath = joinPath; });
  const knowledge = new KnowledgeStore(storage), feedback = new FeedbackStore(storage), routing = new ProviderEvaluationStore(storage);
  h.stores.push(knowledge, feedback, routing);
  await knowledge.initialize(); await feedback.initialize(); await routing.initialize();
  await knowledge.create({ title: "lesson", summary: "summary", body: "body" });
  assert.equal(knowledge.list({ query: "" }).length, 1);
  assert.match((await fs.readFile(path.join(h.root, LOCK_KEY_FILE), "utf8")).trim(), /^[0-9a-f]{64}$/, "排他の鍵が作られた＝排他がかかった");
  assert.equal(localDatabasePath({ scheme: "vscode-userdata", fsPath: path.join(h.root, "x.sqlite") }), path.join(h.root, "x.sqlite"));
});

test("ローカルのパスを持たない保存領域では、排他せずに処理を続ける（起動を止めない）", async () => {
  assert.equal(localDatabasePath({ scheme: "vscode-remote", fsPath: "/remote/x.sqlite" }), undefined);
  assert.equal(await withDatabaseFileLock({ scheme: "memfs", fsPath: "/x.sqlite" } as never, async () => "ok"), "ok");
  assert.equal(await withLeasedDatabaseFileLock({ scheme: "memfs", fsPath: "/x.sqlite" } as never, async () => "ok"), "ok");
});

const { retryTransient, writeFileAtomically } = (() => {
  const load = loader._load; loader._load = (id, parent, main) => id === "vscode" ? vscode : load(id, parent, main);
  try { return require("../src/services/AtomicFileStorage") as typeof import("../src/services/AtomicFileStorage"); } finally { loader._load = load; }
})();

test("起動時に変更がなければ、4つのデータベースとも書き直さない（他のプログラムが開いていても起動できる）", async t => {
  const h = await fixture(t), uri = h.uri;
  const open = async () => {
    const stores = [new ConversationStore(uri), new KnowledgeStore(uri), new FeedbackStore(uri), new ProviderEvaluationStore(uri)];
    for (const store of stores) await store.initialize();
    return stores;
  };
  // 初回は作成し、2回目は評価DBが初回に作らない索引を足すので書き込む（既存の動作）。3回目から変更はない
  for (let i = 0; i < 2; i++) for (const store of await open()) store.dispose();
  const writes: string[] = [];
  const writeFile = vscode.workspace.fs.writeFile;
  vscode.workspace.fs.writeFile = (target: Uri, bytes: Uint8Array) => { writes.push(path.basename(target.fsPath)); return writeFile(target, bytes); };
  t.after(() => { vscode.workspace.fs.writeFile = writeFile; });
  const second = await open(); h.stores.push(...second);
  assert.deepEqual(writes, []);
});

test("書き込み・置き換えが一時的に失敗（EBUSY 等）しても、短くやり直して保存する。恒久的な失敗はすぐ返す", async t => {
  let calls = 0;
  assert.equal(await retryTransient(async () => { if (++calls < 3) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); return "ok"; }, [1, 1, 1]), "ok");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryTransient(async () => { calls++; throw new Error("invalid data"); }, [1, 1, 1]), /invalid data/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryTransient(async () => { calls++; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }, [1, 1]), /busy/);
  assert.equal(calls, 3);

  const h = await fixture(t), target = new Uri(path.join(h.root, "knowledge.sqlite"));
  await fs.writeFile(target.fsPath, "old");
  const rename = vscode.workspace.fs.rename;
  let busy = 1;
  vscode.workspace.fs.rename = async (a: Uri, b: Uri) => { if (busy-- > 0) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }); return rename(a, b); };
  t.after(() => { vscode.workspace.fs.rename = rename; });
  await writeFileAtomically(target as never, new TextEncoder().encode("new"));
  assert.equal(await fs.readFile(target.fsPath, "utf8"), "new");
  assert.equal(await fs.readFile(`${target.fsPath}.bak`, "utf8"), "old");
});

test("他のウィンドウが排他を持ったまま止まっていても（デバッガで停止中など）、起動時の読み込みは失敗させない", { timeout: 30_000 }, async t => {
  const h = await fixture(t);
  const first = new KnowledgeStore(h.uri); await first.initialize(); await first.create({ title: "lesson", summary: "summary", body: "body" }); first.dispose();
  let release!: () => void;
  const held = withDatabaseFileLock(new Uri(path.join(h.root, "knowledge.sqlite")) as never, () => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 50));
  const second = new KnowledgeStore(h.uri); h.stores.push(second);
  try {
    await second.initialize();
    assert.equal(second.list({ query: "" }).length, 1);
  } finally { release(); await held; }
});

test("起動時に古い会話の整理（保存）が失敗しても、起動は止めずに会話を復元する", async () => {
  let state = { requestState: "idle", screen: "main", screenHistory: [] } as unknown as NavigatorSessionState;
  const coordinator = new ConversationCoordinator({ listPendingFeedbackDeletionIds: () => [],
    pruneToLimit: async () => { throw new Error("disk unavailable"); },
    getActiveStreamId: () => undefined, list: () => [] } as never, { deleteByConversationEntryIds: async () => {} } as never,
    { getState: () => state, patchSession: (partial: Partial<NavigatorSessionState>) => { state = { ...state, ...partial }; },
      activateContextSources() {} } as never);
  const error = console.error; console.error = () => {};
  try { await coordinator.restore(); } finally { console.error = error; }
  assert.deepEqual(state.conversationHistory, []);
});
