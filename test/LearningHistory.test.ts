import assert from "node:assert/strict";
import test from "node:test";
import Module from "node:module";
import { normalizeLearningProfile } from "../src/shared/learningProfile";
import { assessComparison, recentlyShownKey } from "../src/services/ComparisonPolicy";

const loader = Module as unknown as { _load(id: string, parent: unknown, main: boolean): unknown };
const original = loader._load;
loader._load = (id, parent, main) => id === "vscode" ? {} : original(id, parent, main);
const { FeedbackStore } = require("../src/services/FeedbackStore") as typeof import("../src/services/FeedbackStore");
loader._load = original;
const key = { target: "typescript", concept: "nullability", language: "php" };
async function harness() {
  const sql = await require("sql.js")();
  let fail = false;
  const store = new FeedbackStore({} as never);
  Object.assign(store, { db: new sql.Database(), persist: async () => { if (fail) throw new Error("disk full"); } });
  (store as unknown as { migrate(): void }).migrate();
  store.learningHistory.initializeSchema();
  return { store, history: store.learningHistory, sql, fail: () => { fail = true; },
    database: () => (store as unknown as { db: InstanceType<typeof sql.Database> }).db };
}

test("履歴は既存プロファイルでも既定オフ。明示的なtrueだけ有効", () => {
  assert.equal(normalizeLearningProfile({}).learningHistoryEnabled, false);
  assert.equal(normalizeLearningProfile({ learningHistoryEnabled: "true" }).learningHistoryEnabled, false);
  assert.equal(normalizeLearningProfile({ learningHistoryEnabled: true }).learningHistoryEnabled, true);
});
test("クリック・回答全体へのGood/Badは間隔に使わず、比較の評価3件から調整する", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  for (let i = 0; i < 3; i++) {
    await h.history.recordReaction(`chip:${i}`, key, "click");
    await h.history.recordAnswer(String(i), key);
    await h.history.rateAnswer(String(i), "bad");
  }
  assert.equal(h.history.comparisonIntervals().size, 0);
  for (let i = 0; i < 3; i++) await h.history.rateAnswer(String(i), "bad", true);
  assert.equal(h.history.comparisonIntervals().get("typescript:nullability:php"), 120 * 60_000);
  assert.equal(h.history.comparisonIntervals().has("typescript:async:php"), false);
  for (let i = 0; i < 3; i++) await h.history.rateAnswer(String(i), "good", true);
  assert.equal(h.history.comparisonIntervals().get("typescript:nullability:php"), 15 * 60_000);
});
test("古い好評価が蓄積しても直近の比較への不満に追随し、30日で期限切れにする", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  for (let i = 0; i < 30; i++) { await h.history.recordAnswer(String(i), key); await h.history.rateAnswer(String(i), "good", true); }
  for (let i = 30; i < 40; i++) { await h.history.recordAnswer(String(i), key); await h.history.rateAnswer(String(i), "bad", true); }
  assert.equal(h.history.comparisonIntervals().get("typescript:nullability:php"), 120 * 60_000);
  h.database().run("UPDATE learning_reactions SET observed_at = 0");
  assert.equal(h.history.comparisonIntervals().size, 0);
});
test("比較を含む回答の評価は付け直しても二重集計せず、普通の回答は集計しない", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  await h.history.recordAnswer("answer", key);
  await h.history.rateAnswer("answer", "good"); await h.history.rateAnswer("answer", "bad");
  await h.history.rateAnswer("other-answer", "bad");
  assert.equal(h.history.summary().reactions, 1);
  assert.equal(h.database().exec("SELECT reaction FROM learning_reactions")[0].values[0][0], "bad");
});
test("解決の重複通知を集計せず、再発で解決を取り消す。本文・パスを保存しない", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  await h.history.resolve("random-id", "diagnostic", "2322", 93_000);
  await h.history.resolve("random-id", "diagnostic", "2322", 93_000);
  assert.deepEqual(h.history.summary(), { reactions: 0, resolved: 1, totalDurationSec: 93 });
  const columns = h.database().exec("PRAGMA table_info(learning_resolutions)")[0].values.map((row: unknown[]) => row[1]);
  assert.deepEqual(columns, ["id", "kind", "code", "duration_sec"]);
  await h.history.reopen("random-id"); assert.equal(h.history.summary().resolved, 0);
});
test("保存後の再読み込みと全削除。既存の評価テーブルは維持する", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  await h.history.recordReaction("1", key, "bad"); await h.history.recordAnswer("answer", key);
  await h.history.resolve("1", "diagnostic", "2322", 90_000);
  const restored = new h.sql.Database(h.database().export());
  h.database().close(); Object.assign(h.store, { db: restored });
  assert.equal(h.history.summary().resolved, 1);
  await h.history.clear();
  assert.deepEqual(h.history.summary(), { reactions: 0, resolved: 0, totalDurationSec: 0 });
  assert.equal(restored.exec("SELECT COUNT(*) FROM learning_answers")[0].values[0][0], 0);
  assert.equal(restored.exec("SELECT COUNT(*) FROM advice_feedback")[0].values[0][0], 0);
});
test("ディスクへの保存失敗時はメモリ上の集計も巻き戻す", async t => {
  const h = await harness(); t.after(() => h.store.dispose()); h.fail();
  await assert.rejects(h.history.recordReaction("1", key, "bad"), /disk full/);
  assert.equal(h.history.summary().reactions, 0);
});
test("履歴の調整間隔を比較判定へ適用する。明示的な却下は引き続き優先する", () => {
  const profile = normalizeLearningProfile({ knownLanguages: [{ languageId: "php" }], comparisonMode: "auto" });
  const request = { profile, activeLanguageId: "typescript", evidence: { diagnostics: [], cursorLine: "const x = value ?? 0;" },
    now: 60 * 60_000, recentlyShown: new Map([[recentlyShownKey("typescript", "nullability", "php"), 0]]) };
  assert.equal(assessComparison(request).applicable, true);
  assert.equal(assessComparison({ ...request, comparisonIntervals: new Map([["typescript:nullability:php", 120 * 60_000]]) }).applicable, false);
  profile.dismissedConcepts = ["typescript:nullability"];
  assert.equal(assessComparison(request).applicable, false);
});

test("履歴テーブルを再作成しても既存データを保ち、反応は直近1000件まで", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  for (let i = 0; i < 1002; i++) await h.history.recordReaction(String(i), key, "click");
  h.history.initializeSchema();
  assert.equal(h.history.summary().reactions, 1000);
  assert.equal(h.database().exec("SELECT COUNT(*) FROM learning_reactions WHERE id IN ('0','1')")[0].values[0][0], 0);
});

test("繰り返し発生した診断: 2回以上解決した診断コードを回数・平均所要時間の順に最大5件。コードなし・取り消した解決は数えない", async t => {
  const h = await harness(); t.after(() => h.store.dispose());
  const resolve = (id: string, code: string | undefined, sec: number) => h.history.resolve(id, "diagnostic", code, sec * 1000);
  await resolve("a1", "2322", 60); await resolve("a2", "2322", 180); await resolve("a3", "2322", 120);
  await resolve("b1", "2304", 600); await resolve("b2", "2304", 600);
  await resolve("c1", "7006", 30); await resolve("c2", "7006", 40);
  await resolve("d1", "1005", 999);
  await resolve("n1", undefined, 50); await resolve("n2", undefined, 50);
  await resolve("r1", "9999", 10); await resolve("r2", "9999", 10); await h.history.reopen("r2");
  assert.deepEqual(h.history.weakAreas(), [
    { code: "2322", count: 3, averageDurationSec: 120 },
    { code: "2304", count: 2, averageDurationSec: 600 },
    { code: "7006", count: 2, averageDurationSec: 35 }
  ]);
  for (let i = 0; i < 6; i++) { await resolve(`x${i}a`, `E${i}`, 1); await resolve(`x${i}b`, `E${i}`, 1); }
  assert.equal(h.history.weakAreas().length, 5);
  await h.history.clear();
  assert.deepEqual(h.history.weakAreas(), []);
});
