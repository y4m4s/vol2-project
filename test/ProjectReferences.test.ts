import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Module from "node:module";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { ContextSourceRegistry } from "../src/services/ContextSourceRegistry";
import { detectProjectReferences, ProjectReferenceRegistry, PROJECT_REFERENCE_WATCH_GLOB } from "../src/services/ProjectReferences";
import { isPathExcluded } from "../src/services/globMatch";
import { parseWebviewMessage } from "../src/shared/messages";
import type { ContextSource } from "../src/shared/referenceContext";
import type { ConversationEntry, GuidanceContext } from "../src/shared/types";

const KEY = "aiPairNavigator.projectReferences.v1";
let trusted = true, folders: { name: string; path: string }[] = [], accept = true;
const picks: string[] = [], modals: { text: string; detail?: string }[] = [];
const watchers: { pattern: string; fire(file: string, kind: "change" | "create" | "delete"): void; disposed: boolean }[] = [];
const loader = Module as unknown as { _load(id: string, parent: unknown, isMain: boolean): unknown };
const originalLoad = loader._load;
const fileUri = (file: string) => ({ scheme: "file", fsPath: file, toString: () => pathToFileURL(file).href });
loader._load = (id, parent, isMain) => id === "vscode" ? {
  window: {
    showQuickPick: async (items: { action?: string }[]) => { const action = picks.shift(); return items.find(item => item.action === action); },
    showWarningMessage: async (text: string, options: { detail?: string }, button: string) => { modals.push({ text, detail: options.detail }); return accept ? button : undefined; }
  },
  Uri: { file: fileUri, parse: (uri: string) => fileUri(fileURLToPath(uri)) },
  RelativePattern: class { constructor(public base: unknown, public pattern: string) {} },
  workspace: {
    get isTrusted() { return trusted; },
    get workspaceFolders() { return folders.map(folder => ({ name: folder.name, uri: fileUri(folder.path) })); },
    getWorkspaceFolder: (uri: { fsPath: string }) => folders.filter(folder => uri.fsPath.startsWith(folder.path + path.sep)).map(folder => ({ uri: fileUri(folder.path) }))[0],
    onDidGrantWorkspaceTrust: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    createFileSystemWatcher: (pattern: { pattern: string }) => {
      const handlers: Record<string, (uri: { fsPath: string }) => void> = {};
      const on = (kind: string) => (fn: (uri: { fsPath: string }) => void) => { handlers[kind] = fn; return { dispose() {} }; };
      const watcher = { pattern: pattern.pattern, disposed: false, fire: (file: string, kind: string) => handlers[kind](fileUri(file)) };
      watchers.push(watcher);
      return { dispose: () => { watcher.disposed = true; }, onDidChange: on("change"), onDidCreate: on("create"), onDidDelete: on("delete") };
    }
  }
} : originalLoad(id, parent, isMain);
const { AdditionalContextCoordinator } = require("../src/application/coordinators/AdditionalContextCoordinator") as typeof import("../src/application/coordinators/AdditionalContextCoordinator");
loader._load = originalLoad;

const context: GuidanceContext = { referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
async function write(root: string, file: string, text: string) {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), text);
}
async function setup(t: TestContext, files: Record<string, string>) {
  const parent = path.resolve(os.tmpdir()), root = await fs.realpath(await fs.mkdtemp(path.join(parent, "navicom-project-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) await write(root, file, text);
  trusted = true; accept = true; folders = [{ name: "app", path: root }];
  picks.splice(0); modals.splice(0); watchers.splice(0);
  const data = new Map<string, unknown>();
  const storage = { get: <T>(key: string) => data.get(key) as T | undefined, update: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); }, keys: () => [...data.keys()] };
  const revoked = new Set<string>(), revocations = { writable: true, readable: true };
  const excluded: string[] = [];
  const create = () => {
    const coordinator = new AdditionalContextCoordinator(new ContextSourceRegistry(storage, storage), () => {}, () => excluded, {
      isRevoked: id => revocations.readable ? revoked.has(id) : undefined,
      set: async (id, value) => { if (!revocations.writable) throw new Error("DB busy"); if (value) revoked.add(id); else revoked.delete(id); }
    }, new ProjectReferenceRegistry(storage));
    t.after(() => coordinator.dispose());
    coordinator.activate([]);
    return coordinator;
  };
  const coordinator = create();
  const configure = async (action: string) => { picks.push(action); await coordinator.configureProject(); };
  return { root, data, revoked, revocations, excluded, coordinator, create, configure };
}
const paths = (items: { path: string }[]) => items.map(item => item.path).sort();

test("only known locations are detected; contents stay unread and unsent until the project is allowed", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約\n命名はcamelCase", "docs/adr/0001.md": "# 再試行\nRetryPolicy", "docs/guide.md": "RetryPolicy", "src/AGENTS.md": "入れ子" });
  await h.coordinator.refresh();
  const project = h.coordinator.view().project;
  assert.equal(project?.access, "off");
  assert.deepEqual(paths(project!.items), ["AGENTS.md", "docs/adr"]);
  assert.ok(project!.items.every(item => item.documentCount === 0 && !item.documents.length));
  assert.deepEqual(await h.coordinator.resolve(context, "RetryPolicy", { verifiedLocal: true }), []);
  assert.deepEqual(await h.coordinator.catalog(context, "RetryPolicy", true, 8000), []);
  assert.equal(h.data.has(KEY), false);
});

test("one permission covers every conversation and later sessions without being saved as an attachment", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約\n命名はcamelCase", "docs/adr/0001.md": "# 再試行\nRetryPolicy" });
  await h.configure("external");
  assert.match(modals[0].detail!, /AGENTS\.md、docs\/adr/);
  for (const open of [() => h.coordinator.activate([], "first"), () => h.coordinator.activate([], "second")]) {
    open();
    const excerpts = await h.coordinator.resolve(context, "RetryPolicyを説明して", { verifiedLocal: false });
    assert.deepEqual(paths(excerpts), ["./AGENTS.md", "docs/adr/0001.md"]);
    assert.ok(excerpts.every(item => !item.localOnly));
    await h.coordinator.validate(excerpts, h.coordinator.revision);
    assert.deepEqual(h.coordinator.sources(), []);
  }
  const before = h.coordinator.view().project!.items.map(item => item.source.id);
  const restarted = h.create();
  await restarted.refresh();
  assert.equal(restarted.view().project?.access, "external");
  assert.deepEqual(restarted.view().project!.items.map(item => item.source.id), before);
  assert.equal(JSON.stringify(h.data.get(KEY)).includes("camelCase"), false);
});

test("cancelling the confirmation or the menu keeps the project unused", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約" });
  accept = false;
  await h.configure("external");
  await h.configure("dismissed");
  assert.equal(h.coordinator.view().project?.access, "off");
  assert.deepEqual(await h.coordinator.resolve(context, "規約"), []);
});

test("local access withholds the text from external providers and keeps it for verified local models", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約\n命名", "docs/adr/0001.md": "# 再試行\nRetryPolicy" });
  await h.configure("local");
  assert.ok((await h.coordinator.resolve(context, "RetryPolicy", { verifiedLocal: true })).length === 2);
  assert.ok((await h.coordinator.resolve(context, "RetryPolicy", { verifiedLocal: false })).every(item => item.localOnly));
  assert.deepEqual(await h.coordinator.catalog(context, "RetryPolicy", false, 8000), []);
  assert.equal((await h.coordinator.catalog(context, "RetryPolicy", true, 8000)).length, 1);
});

test("switching to local revokes past answers; switching off does not; permitting again restores", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約" });
  await h.configure("external");
  const id = h.coordinator.view().project!.items[0].source.id;
  const entry = { id: "answer", role: "assistant", text: "", requestPlan: { referenceSourceIds: [id], referenceLocalOnly: false } } as unknown as ConversationEntry;
  const restricted = () => h.coordinator.protectHistory([entry])[0].transmissionClass === "localOnly";
  assert.equal(restricted(), false);
  await h.configure("off");
  assert.equal(restricted(), false);
  await h.configure("local");
  assert.equal(restricted(), true);
  assert.equal(h.coordinator.protectHistory([entry], [])[0].transmissionClass, "localOnly", "applies to conversations that are not on screen");
  await h.configure("off");
  assert.equal(restricted(), true);
  await h.configure("external");
  assert.equal(restricted(), false);
});

test("a revocation that cannot be recorded still stops external use in this workspace", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約" });
  await h.configure("external");
  h.revocations.writable = false;
  await assert.rejects(h.configure("local"), (error: Error) => error.name === "ReferenceContextError");
  assert.ok((await h.coordinator.resolve(context, "規約")).every(item => item.localOnly));
  h.revocations.writable = true; h.revocations.readable = false;
  await h.configure("external");
  assert.ok((await h.coordinator.resolve(context, "規約")).every(item => item.localOnly), "unreadable permissions are not treated as granted");
});

test("project references never take the slots of the conversation's own attachments", async t => {
  const files: Record<string, string> = { "AGENTS.md": "# 規約A", "CLAUDE.md": "# 規約B", "CONTRIBUTING.md": "# 規約C", ".github/copilot-instructions.md": "# 規約D" };
  for (let i = 0; i < 5; i++) { files[`docs/adr/${i}.md`] = `# ADR ${i}\nRetryPolicy`; files[`notes/${i}.md`] = `# Note ${i}\nRetryPolicy`; }
  const h = await setup(t, files);
  await h.configure("external");
  const notes: ContextSource = { id: "notes", uri: pathToFileURL(path.join(h.root, "notes")).href, label: "notes", directory: true, kind: "document", scope: "workspace",
    enabled: true, localOnly: false, languages: [], appliesTo: [], selectedPaths: [], skillMode: "reference" };
  h.coordinator.activate([notes]);
  const excerpts = await h.coordinator.resolve(context, "RetryPolicy");
  assert.deepEqual(excerpts.map(item => item.sourceId === "notes" ? "notes" : item.kind), [...Array(5).fill("notes"), ...Array(3).fill("rules"), ...Array(3).fill("adr")]);
  h.coordinator.activate([{ ...notes, id: "adr", uri: pathToFileURL(path.join(h.root, "docs", "adr")).href, label: "adr" }]);
  const duplicated = await h.coordinator.resolve(context, "RetryPolicy");
  assert.equal(duplicated.filter(item => /RetryPolicy/.test(item.text)).length, 5, "files also attached to the conversation are sent once");
});

test("rules alone do not trigger a search-planning request; ADRs and Skills are offered to it", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約", ".navicom/rules/ts.md": "# TypeScript規約" });
  await h.configure("external");
  assert.deepEqual(await h.coordinator.catalog(context, "命名", false, 8000), []);
  assert.deepEqual(paths(await h.coordinator.resolve(context, "命名")), ["./AGENTS.md", ".navicom/rules/ts.md"], "rules apply without matching words");
  await write(h.root, ".navicom/skills/review/SKILL.md", "---\nname: review\ndescription: TypeScriptの見直し\n---\n手順 [詳細](references/a.md)");
  await write(h.root, ".navicom/skills/review/references/a.md", "見直しの詳細");
  h.coordinator.invalidate();
  const catalog = await h.coordinator.catalog(context, "見直し", false, 8000);
  assert.deepEqual(paths(catalog), [".navicom/skills/review/SKILL.md"]);
  assert.equal((await h.coordinator.resolve(context, "見直し")).some(item => item.kind === "skill"), false, "Skills apply only when chosen");
  const chosen = await h.coordinator.resolve(context, "見直し", { search: { queries: [], documentIds: [catalog[0].id] } });
  assert.ok(chosen.some(item => item.kind === "skill" && item.mode === "procedure"));
  assert.ok(chosen.some(item => item.path.endsWith("references/a.md")));
});

test("superseded ADRs stay out unless the history is asked for", async t => {
  const h = await setup(t, { "docs/adr/1.md": "# 旧\nStatus: Superseded\nRetryPolicy", "docs/adr/2.md": "# 新\nStatus: Accepted\nRetryPolicy" });
  await h.configure("external");
  assert.deepEqual(paths(await h.coordinator.resolve(context, "RetryPolicy")), ["docs/adr/2.md"]);
  assert.equal((await h.coordinator.resolve(context, "RetryPolicyの経緯")).length, 2);
});

test("individual locations can be turned off and stay off after a restart", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約A", "CLAUDE.md": "# 規約B" });
  await h.configure("external");
  const claude = h.coordinator.view().project!.items.find(item => item.path === "CLAUDE.md")!;
  await h.coordinator.setEnabled(claude.source.id, false);
  assert.deepEqual(paths(await h.coordinator.resolve(context, "規約")), ["./AGENTS.md"]);
  assert.deepEqual(paths(await h.create().resolve(context, "規約")), ["./AGENTS.md"]);
});

test("exclusions, untrusted workspaces and linked folders are never detected", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約", "real/adr/1.md": "# 外" });
  const roots = [{ name: "app", path: h.root }];
  assert.deepEqual(paths(await detectProjectReferences(roots)), ["AGENTS.md"]);
  await fs.symlink(path.join(h.root, "real"), path.join(h.root, "docs"), "junction");
  assert.deepEqual(paths(await detectProjectReferences(roots)), ["AGENTS.md"], "a junction on the way is not followed");
  assert.deepEqual(await detectProjectReferences(roots, ["AGENTS.md"]), []);
  trusted = false;
  h.coordinator.invalidate(); await h.coordinator.refresh();
  assert.equal(h.coordinator.view().project, undefined);
  await assert.rejects(h.coordinator.configureProject(), /信頼/);
});

test("in multi-root workspaces rules apply only to files of their own root", async t => {
  const h = await setup(t, { "a/AGENTS.md": "# A規約", "b/AGENTS.md": "# B規約" });
  folders = [{ name: "a", path: path.join(h.root, "a") }, { name: "b", path: path.join(h.root, "b") }];
  h.coordinator.invalidate();
  await h.configure("external");
  assert.deepEqual(paths(h.coordinator.view().project!.items), ["a/AGENTS.md", "b/AGENTS.md"]);
  const excerpts = await h.coordinator.resolve(context, "規約", { activePath: path.join(h.root, "b", "x.ts") });
  assert.deepEqual(excerpts.map(item => item.title), ["B規約"]);
});

test("file events refresh the references in use, and only re-detect while unused", async t => {
  const h = await setup(t, { "AGENTS.md": "# 規約\n旧" });
  await h.coordinator.refresh();
  const revision = h.coordinator.revision;
  watchers.at(-1)!.fire(path.join(h.root, "AGENTS.md"), "change");
  watchers.at(-1)!.fire(path.join(h.root, "docs"), "create");
  assert.equal(h.coordinator.revision, revision, "an unused project cannot invalidate a request in progress");
  await h.configure("external");
  const sent = await h.coordinator.resolve(context, "規約"), sentRevision = h.coordinator.revision;
  await write(h.root, "AGENTS.md", "# 規約\n新");
  watchers.filter(watcher => !watcher.disposed).at(-1)!.fire(path.join(h.root, "AGENTS.md"), "change");
  await assert.rejects(h.coordinator.validate(sent, sentRevision), /更新/);
  assert.match((await h.coordinator.resolve(context, "規約"))[0].text, /新/);
  for (const file of ["AGENTS.md", "docs", "docs/adr/0001.md", ".navicom/skills/a/SKILL.md"]) assert.ok(isPathExcluded(file, [PROJECT_REFERENCE_WATCH_GLOB]), file);
  assert.equal(isPathExcluded("src/index.ts", [PROJECT_REFERENCE_WATCH_GLOB]), false);
});

test("broken saved values fall back to unused and the webview action is accepted", () => {
  const read = (value: unknown) => new ProjectReferenceRegistry({ get: () => value, update: async () => {}, keys: () => [] } as never);
  for (const value of [undefined, null, "external", { access: "everything" }, { access: 1, items: [] }]) assert.equal(read(value).access, "off");
  assert.deepEqual(read({ access: "local", items: { a: { id: 1, enabled: true }, b: null, c: { id: "ok", enabled: true } } }).ids(), ["ok"]);
  assert.deepEqual(parseWebviewMessage({ type: "configureProjectReferences", extra: 1 }), { type: "configureProjectReferences" });
});
