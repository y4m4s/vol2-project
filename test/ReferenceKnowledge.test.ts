import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Module from "node:module";
import type { GuidanceContext } from "../src/shared/types";

const loader = Module as unknown as { _load(id: string, parent: unknown, isMain: boolean): unknown };
const originalLoad = loader._load;
loader._load = (id, parent, isMain) => id === "vscode" ? {} : originalLoad(id, parent, isMain);
const { KnowledgeStore } = require("../src/services/KnowledgeStore") as typeof import("../src/services/KnowledgeStore");
loader._load = originalLoad;

const context: GuidanceContext = { activeFileLanguage: "typescript", referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
async function setup(t: TestContext) {
  const SQL = await require("sql.js")();
  const db = new SQL.Database();
  db.run(`CREATE TABLE knowledge (id TEXT PRIMARY KEY, title TEXT, summary TEXT, body TEXT, status TEXT,
    source_advice_id TEXT, provider_id TEXT, model_id TEXT, model_label TEXT, created_at TEXT, updated_at TEXT);`);
  const store = new KnowledgeStore({} as never);
  Object.assign(store, { db, persist: async () => {} });
  (store as unknown as { migrate(): void }).migrate();
  t.after(() => store.dispose());
  return { store, db };
}

test("knowledge retains reference provenance through storage, editing and approval", async t => {
  const { store } = await setup(t);
  const record = await store.create({ title: "TypeScript", summary: "lesson", body: "body", requiresReview: true, referenceSourceIds: ["source", "source"] });
  assert.deepEqual(store.get(record.id)?.referenceSourceIds, ["source"]);
  await store.update(record.id, { title: "TypeScript revised", summary: "lesson", body: "edited" });
  await store.approve(record.id);
  assert.deepEqual(store.get(record.id)?.referenceSourceIds, ["source"]);
  assert.deepEqual(store.findReusable(context), [], "reference-backed knowledge requires an explicit current policy");
  let permitted = true;
  assert.equal(store.findReusable(context, 3, record => !record.referenceSourceIds?.length || permitted).length, 1);
  permitted = false;
  assert.equal(store.findReusable(context, 3, record => !record.referenceSourceIds?.length || permitted).length, 0);
});

test("legacy knowledge adopts provenance from its saved source answer", async t => {
  const { store } = await setup(t);
  const record = await store.create({ title: "TypeScript", summary: "lesson", body: "body", sourceAdviceId: "answer" });
  assert.equal(store.findReusable(context).length, 1);
  await store.backfillReferenceSources(id => id === "answer" ? ["source"] : []);
  assert.deepEqual(store.get(record.id)?.referenceSourceIds, ["source"]);
  assert.equal(store.findReusable(context).length, 0);
});

test("knowledge records the send permission of the references it came from", async t => {
  const { store } = await setup(t);
  const create = (input: object) => store.create({ title: "TypeScript", summary: "lesson", body: "body", ...input });
  const plain = await create({}), permitted = await create({ referenceSourceIds: ["source"] }), restricted = await create({ referenceSourceIds: ["source"], referenceLocalOnly: true });
  assert.equal(store.get(plain.id)?.referenceAccess, undefined);
  assert.equal(store.get(permitted.id)?.referenceAccess, "permitted");
  assert.equal(store.get(permitted.id)?.localOnly, false);
  assert.equal(store.get(restricted.id)?.referenceAccess, "localOnly");
  assert.equal(store.get(restricted.id)?.localOnly, true);
});

test("older knowledge gains a permission only when its conversation proves one", async t => {
  const { store, db } = await setup(t);
  const record = await store.create({ title: "TypeScript", summary: "lesson", body: "body", sourceAdviceId: "answer", referenceSourceIds: ["source"] });
  db.run("UPDATE knowledge SET reference_access = NULL WHERE id = ?", [record.id]);
  (store as unknown as { invalidateCache(): void }).invalidateCache();
  assert.equal(store.get(record.id)?.referenceAccess, "unknown");
  await store.backfillReferenceSources(() => ({ ids: ["source"], access: "unknown" }));
  assert.equal(store.get(record.id)?.referenceAccess, "unknown");
  await store.backfillReferenceSources(() => ({ ids: ["source"], access: "localOnly" }));
  assert.equal(store.get(record.id)?.referenceAccess, "localOnly");
  await store.backfillReferenceSources(() => ({ ids: ["source"], access: "permitted" }));
  assert.equal(store.get(record.id)?.referenceAccess, "localOnly", "a recorded permission is never widened");
});

test("revoked sources are stored with the knowledge and unreadable while the database is closed", async t => {
  const { store, db } = await setup(t);
  assert.equal(store.isReferenceSourceRevoked("source"), false);
  await store.setReferenceSourceRevoked("source", true);
  assert.equal(store.isReferenceSourceRevoked("source"), true);
  const reopened = new KnowledgeStore({} as never);
  assert.equal(reopened.isReferenceSourceRevoked("source"), undefined);
  Object.assign(reopened, { db });
  assert.equal(reopened.isReferenceSourceRevoked("source"), true);
  await store.setReferenceSourceRevoked("source", false);
  assert.equal(store.isReferenceSourceRevoked("source"), false);
});

test("a failed refresh invalidates previously cached permissions until the next successful read", async t => {
  const { store } = await setup(t);
  assert.equal(store.isReferenceSourceRevoked("source"), false);
  const stub = t.mock.method(store as unknown as { mutate(): Promise<void> }, "mutate", async () => { throw new Error("busy"); });
  await assert.rejects(store.refresh(), /busy/);
  assert.equal(store.isReferenceSourceRevoked("source"), undefined);
  stub.mock.restore();
  await store.refresh();
  assert.equal(store.isReferenceSourceRevoked("source"), false);
});

test("malformed provenance is never treated as unrestricted legacy knowledge", async t => {
  const { store, db } = await setup(t);
  const permitted = await store.create({ title: "TypeScript", summary: "lesson", body: "body", referenceSourceIds: ["source"] });
  db.run("UPDATE knowledge SET reference_sources_json = ? WHERE id = ?", ["{broken", permitted.id]);
  assert.equal(store.get(permitted.id)?.referenceAccess, "unknown", "a permission cannot outlive unreadable provenance");
  const record = await store.create({ title: "TypeScript", summary: "lesson", body: "body" });
  db.run("UPDATE knowledge SET reference_sources_json = ? WHERE id = ?", ["{broken", record.id]);
  assert.ok(store.get(record.id)?.referenceSourceIds?.length);
  assert.equal(store.findReusable(context).length, 0);
  await assert.rejects(store.create({ title: "bad", summary: "bad", body: "bad", referenceSourceIds: [""] }));
});
