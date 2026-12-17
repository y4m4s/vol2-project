import * as vscode from "vscode";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ContextSource, ContextSourceView, ReferenceContextView, ReferenceDocument, ReferenceExcerpt, ReferenceKind, ReferenceScope } from "../../shared/referenceContext";
import type { ConversationEntry, GuidanceContext } from "../../shared/types";
import { ContextSourceRegistry } from "../../services/ContextSourceRegistry";
import { isInsideReferenceRoot, ReferenceDocumentService } from "../../services/ReferenceDocumentService";
import { detectProjectReferences, PROJECT_REFERENCE_WATCH_GLOB, type ProjectReferenceLocation, type ProjectReferenceRegistry } from "../../services/ProjectReferences";
import { isPathExcluded, PATH_CASE_INSENSITIVE } from "../../services/globMatch";
import { PROTECTED_EXCLUDED_GLOBS } from "../../services/protectedGlobs";
import { isExcludedByReferenceStatus, matchesReferenceScope, parseReferencePatterns, referenceQueryTerms, resolveReferenceContext } from "../../services/ReferenceContextResolver";
import { boundReferenceCatalog, type ReferenceCatalogItem, type ReferenceSearchRequest } from "../../services/ReferenceRetrieval";
import { ReferenceContextError } from "../../shared/referenceContext";
import { isReferenceTextPath, REFERENCE_TEXT_EXTENSIONS } from "../../shared/referenceFiles";

/**
 * A full rescan before sending is only needed to catch changes that watchers missed.
 * Within this window the cached catalog is used; the files actually sent are always re-hashed.
 */
export const REFERENCE_FULL_RESCAN_INTERVAL_MS = 30_000;

/** プロジェクトの規約と、ADR・Skillsそれぞれの検索抜粋の上限。会話の添付（5件）とは別枠にして、添付を押し出さない。 */
const PROJECT_EXCERPT_LIMIT = 3;

/** 外部送信の許可を取り消した添付の記録。添付を外した後や、別の会話・ナレッジでも取り消しを守るために使う。 */
export interface ReferenceRevocations {
  /** 記録を読めない場合は undefined。外部への送信許可を確認できないものとして扱う。 */
  isRevoked(sourceId: string): boolean | undefined;
  set(sourceId: string, revoked: boolean): Promise<void>;
}
const NO_REVOCATIONS: ReferenceRevocations = { isRevoked: () => false, set: async () => {} };

export class AdditionalContextCoordinator implements vscode.Disposable {
  private documents: ReferenceDocument[] = [];
  private errors = new Map<string, string[]>();
  /** Keep watch targets while the catalog is dirty so consecutive changes are not lost. */
  private relatedWatchPaths = new Map<string, string[]>();
  private readonly watchers: vscode.Disposable[] = [];
  private readonly listeners: vscode.Disposable[] = [];
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private detectionTimer?: ReturnType<typeof setTimeout>;
  /** リポジトリで見つけた規約・ADR・Skillsの場所 */
  private projectLocations: ProjectReferenceLocation[] = [];
  private disposed = false;
  private dirty = true;
  private lastScanAt = 0;
  public revision = 0;
  public conversationId?: string;
  private readonly service = new ReferenceDocumentService();
  public constructor(private readonly registry: ContextSourceRegistry, private readonly changed: () => void,
    private readonly excluded: () => readonly string[], private readonly revocations: ReferenceRevocations = NO_REVOCATIONS,
    private readonly project?: ProjectReferenceRegistry) {}

  /** 会話の添付だけを返す。会話に保存する値なので、プロジェクトの参照は含めない。 */
  public sources(): ContextSource[] { return this.registry.list(); }
  private projectSources(): ContextSource[] {
    return this.project && this.project.access !== "off" ? this.projectLocations.map(location => this.project!.toSource(location)) : [];
  }
  private allSources(): ContextSource[] { return [...this.registry.list(), ...this.projectSources()]; }
  /** 添付またはプロジェクトの参照の設定が、外部送信可になっているか（取り消しの記録は見ない） */
  public isDeclaredExternal(id: string): boolean { return this.allSources().some(source => source.id === id && !source.localOnly); }
  /** 共有の取り消しは送信のたびに照合する。会話に保存した添付ごとの設定は上書きしない。 */
  private effectiveSources(): ContextSource[] {
    return this.allSources().map(source => this.withRevocation(source));
  }
  private withRevocation(source: ContextSource): ContextSource {
    return { ...source, localOnly: source.localOnly || this.revocations.isRevoked(source.id) !== false };
  }
  public async importLegacy(): Promise<void> {
    this.requireTrust();
    const items = this.registry.legacySources().filter(source => !this.sources().some(item => item.id === source.id));
    const selected = await vscode.window.showQuickPick(items.map(source => ({ label: source.label, description: source.kind === "skill" ? "Skills" : undefined, source })),
      { canPickMany: true, title: "この会話に添付" });
    if (!selected?.length) return;
    await this.registry.update(sources => [...sources, ...selected.map(item => item.source)]);
    this.invalidate(); this.installWatchers(); await this.refresh();
  }
  public activate(sources: readonly ContextSource[], conversationId?: string): void {
    this.conversationId = conversationId;
    this.registry.activate(sources);
    this.relatedWatchPaths.clear();
    this.errors.clear(); this.invalidate(); this.installWatchers(); this.schedule();
  }

  public initialize(): void {
    this.listeners.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { this.invalidate(); this.installWatchers(); this.schedule(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { this.invalidate(); this.installWatchers(); this.schedule(); }));
    this.installWatchers();
    this.schedule();
  }
  public view(): ReferenceContextView {
    return { revision: this.revision, trusted: vscode.workspace.isTrusted, legacyAvailable: this.registry.legacySources().some(source => !this.sources().some(item => item.id === source.id)), workspaceAvailable: Boolean(vscode.workspace.workspaceFolders?.length), project: this.projectView(),
      sources: this.registry.list().map(source => this.sourceView(this.withRevocation(source))) };
  }
  private projectView(): ReferenceContextView["project"] {
    const project = this.project;
    if (!project || !vscode.workspace.isTrusted || (project.access === "off" && !this.projectLocations.length)) return undefined;
    return { access: project.access, items: this.projectLocations.map(location =>
      ({ ...this.sourceView(this.withRevocation(project.toSource(location))), path: location.path })) };
  }
  private sourceView(source: ContextSource): ContextSourceView {
    const { uri: _uri, workspaceRoot: _root, ...safeSource } = source;
    let location: string | undefined;
    try { location = fileURLToPath(source.uri); } catch { /* Invalid saved URI is reported by scanning. */ }
    return { source: safeSource, location, status: !source.enabled ? "disabled" : !vscode.workspace.isTrusted ? "restricted" : this.pending ? "scanning" : this.errors.get(source.id)?.length ? "error" : "ready",
      documentCount: this.documents.filter(doc => doc.sourceId === source.id).length, errors: this.errors.get(source.id) ?? [],
      documents: this.documents.filter(doc => doc.sourceId === source.id && (source.kind !== "skill" || doc.skill)).map(doc => ({
        id: doc.id, path: doc.relativePath, title: doc.title, description: doc.skill?.description,
        selected: source.selectedPaths.includes(doc.relativePath)
      })) };
  }
  public async add(kind: ReferenceKind, directory: boolean, scope: ReferenceScope): Promise<void> {
    this.requireTrust();
    const selected = await vscode.window.showOpenDialog({ canSelectFiles: !directory, canSelectFolders: directory, canSelectMany: false,
      openLabel: "添付", filters: directory ? undefined : { "テキスト・コード": REFERENCE_TEXT_EXTENSIONS } });
    if (!selected?.[0]) return;
    const uri = selected[0];
    if (uri.scheme !== "file") throw new ReferenceContextError("このバージョンはローカルファイルに対応しています。");
    if (!directory && path.basename(uri.fsPath) === "SKILL.md") kind = "skill";
    if (kind === "skill" && !directory && path.basename(uri.fsPath) !== "SKILL.md") throw new ReferenceContextError("Skillをファイル登録する場合はSKILL.mdを選択してください。");
    const source: ContextSource = { id: randomUUID(), uri: uri.toString(), label: path.basename(uri.fsPath), directory, kind, scope,
      enabled: true, localOnly: true, languages: [], appliesTo: [], selectedPaths: kind === "skill" && !directory ? ["SKILL.md"] : [], skillMode: kind === "skill" ? "procedure" : "reference" };
    if (kind === "rules") {
      const languages = await vscode.window.showInputBox({ title: "規約の対象言語", prompt: "言語IDをカンマ区切りで指定（例: typescript,typescriptreact）。空欄は全言語。", value: "", ignoreFocusOut: true });
      if (languages === undefined) return;
      const appliesTo = await vscode.window.showInputBox({ title: "規約の対象パス", prompt: "ワークスペース相対globをカンマ区切りで指定（例: src/**）。空欄は全パス。", value: "", ignoreFocusOut: true });
      if (appliesTo === undefined) return;
      source.languages = this.parsePatterns(languages); source.appliesTo = this.parsePatterns(appliesTo);
      const roots = vscode.workspace.workspaceFolders ?? [];
      if (roots.length > 1) {
        const root = await vscode.window.showQuickPick([{ label: "すべてのルート", root: undefined as string | undefined }, ...roots.map(root => ({ label: root.name, description: root.uri.fsPath, root: root.uri.fsPath }))], { title: "規約の適用先" });
        if (!root) return;
        source.workspaceRoot = root.root;
      }
    }
    this.requireTrust();
    await this.registry.update(sources => sources.some(item => item.uri === source.uri && item.kind === source.kind && item.scope === scope) ? sources : [...sources, source]);
    this.invalidate(); this.installWatchers(); await this.refresh();
  }
  public async remove(id: string): Promise<void> {
    // 許可を取り消した添付を外しても、取り消しは残す。
    if (this.sources().some(source => source.id === id && source.localOnly) && !this.revocations.isRevoked(id)) await this.revocations.set(id, true);
    await this.registry.update(sources => sources.filter(source => source.id !== id));
    this.invalidate(); this.installWatchers(); await this.refresh();
  }
  public async setEnabled(id: string, enabled: boolean): Promise<void> {
    if (enabled) this.requireTrust();
    if (this.projectSources().some(source => source.id === id)) await this.project!.setEnabled(id, enabled);
    else await this.registry.update(sources => sources.map(source => source.id === id ? { ...source, enabled } : source));
    this.invalidate(); this.installWatchers(); await this.refresh();
  }
  public async configure(id: string): Promise<void> {
    this.requireTrust();
    const source = this.registry.list().find(source => source.id === id);
    if (!source) return;
    const option = await vscode.window.showQuickPick([
      { label: "送信範囲: ローカル限定", action: "local" }, { label: "送信範囲: 外部AIへの送信を許可", action: "external" },
      ...(!source.directory && source.kind !== "skill" ? [{ label: "参照方法: 必要な箇所を検索", action: "search" }, { label: "参照方法: 常に全文を含める", action: "full" }] : []),
      ...(source.kind === "skill" ? [{ label: "Skills: 参考資料として利用", action: "reference" }, { label: "Skills: 学習・説明の手順として適用", action: "procedure" }] : []),
      ...(source.kind === "rules" ? [{ label: "規約: 対象言語・パスを変更", action: "scope" }] : [])
    ], { title: `${source.label} の利用方法` });
    if (!option) return;
    if (option.action === "scope") {
      const languages = await vscode.window.showInputBox({ title: "規約の対象言語", value: source.languages.join(","), prompt: "言語IDをカンマ区切り（空欄は全言語）" });
      if (languages === undefined) return;
      const appliesTo = await vscode.window.showInputBox({ title: "規約の対象パス", value: source.appliesTo.join(","), prompt: "ワークスペース相対globをカンマ区切り（空欄は全パス）" });
      if (appliesTo === undefined) return;
      await this.registry.update(sources => sources.map(item => item.id === id ? { ...item, languages: this.parsePatterns(languages), appliesTo: this.parsePatterns(appliesTo) } : item));
      this.invalidate(); await this.refresh(); return;
    }
    if (option.action === "external" && await vscode.window.showWarningMessage(
      `${source.label} の選択箇所と、その内容を含む回答・履歴・ナレッジが接続先の外部AIに送信されます。`, { modal: true }, "外部送信を許可") !== "外部送信を許可") return;
    const update = () => this.registry.update(sources => sources.map(item => item.id !== id ? item : { ...item,
      localOnly: option.action === "external" ? false : option.action === "local" ? true : item.localOnly,
      alwaysInclude: option.action === "full" ? true : option.action === "search" ? false : item.alwaysInclude,
      skillMode: option.action === "procedure" ? "procedure" : option.action === "reference" ? "reference" : item.skillMode }));
    // 取り消しは共有DBが使えない間も会話に反映する。許可は共有DBへの保存後に反映する。
    if (option.action === "local") {
      try { await this.revocations.set(id, true); }
      catch (cause) {
        throw new ReferenceContextError("この会話をローカル限定にしました。他の会話に適用する取り消し記録を保存できませんでした。利用設定でもう一度「ローカル限定」を選んでください。", { cause });
      }
      finally { await update(); this.invalidate(); }
      await this.refresh();
      return;
    }
    if (option.action === "external") await this.revocations.set(id, false);
    await update();
    this.invalidate(); await this.refresh();
  }
  /** プロジェクトの規約・ADR・Skillsの利用を、会話ではなくワークスペース単位で決める。 */
  public async configureProject(): Promise<void> {
    this.requireTrust();
    const project = this.project;
    if (!project) return;
    await this.detectProject();
    if (project.access === "off" && !this.projectLocations.length) throw new ReferenceContextError("プロジェクトの規約・ADR・Skillsが見つかりませんでした。");
    const current = (access: string) => project.access === access ? "現在の設定" : undefined;
    const option = await vscode.window.showQuickPick([
      { label: "外部AIへの送信も許可して使う", description: current("external"), detail: "選択中の接続先に関連箇所を送ります。", action: "external" as const },
      { label: "このPC上のLLMだけで使う", description: current("local"), detail: "外部AIには送りません。許可済みだった場合は、この資料を使った過去の回答・ナレッジの外部送信も止めます。", action: "local" as const },
      { label: "使わない", description: current("off"), detail: "今後の回答で読みません。過去の回答の送信許可は変わりません。", action: "off" as const }
    ], { title: `プロジェクトの規約・ADR・Skills（${this.projectLocations.map(location => location.path).join("、") || "見つかりません"}）` });
    if (!option) return;
    if (option.action === "external" && await vscode.window.showWarningMessage(
      "プロジェクトの規約・ADR・Skillsの関連箇所と、その内容を含む回答・履歴・ナレッジが、接続先の外部AIに送信されます。", { modal: true,
        detail: `対象: ${this.projectLocations.map(location => location.path).join("、")}\nこのプロジェクトのすべての会話に適用します。決まった場所に後から追加されたファイルも対象です。` },
      "外部送信を許可") !== "外部送信を許可") return;
    // 見つかった場所すべてに出所IDを割り当ててから、許可・取り消しを記録する。
    this.projectLocations.forEach(location => project.toSource(location));
    if (option.action === "external") {
      for (const id of project.ids()) await this.revocations.set(id, false);
      await project.setAccess("external");
    } else if (option.action === "local" || project.access === "local") {
      // 取り消しは共有DBが使えない間も、このワークスペースには反映する。
      try { for (const id of project.ids()) await this.revocations.set(id, true); }
      catch (cause) {
        throw new ReferenceContextError("このプロジェクトの設定は変更しました。他のウィンドウや過去のナレッジに適用する取り消し記録を保存できませんでした。もう一度同じ設定を選んでください。", { cause });
      }
      finally { await project.setAccess(option.action); this.invalidate(); }
    } else await project.setAccess("off");
    this.invalidate(); this.installWatchers(); await this.refresh();
  }
  public async selectDocuments(id: string): Promise<void> {
    this.requireTrust(); await this.refresh();
    const source = this.registry.list().find(source => source.id === id);
    if (!source) return;
    const items = this.documents.filter(doc => doc.sourceId === id && (source.kind !== "skill" || doc.skill)).map(doc => ({
      label: doc.title, description: doc.relativePath, detail: doc.skill?.description,
      picked: source.selectedPaths.includes(doc.relativePath), relativePath: doc.relativePath
    }));
    const selected = await vscode.window.showQuickPick(items, { canPickMany: true, title: "常に含めるファイル・適用するSkills" });
    if (!selected) return;
    await this.registry.update(sources => sources.map(item => item.id === id ? { ...item, selectedPaths: selected.map(item => item.relativePath) } : item));
    this.invalidate(); await this.refresh();
  }
  public async openDocument(id: string): Promise<void> {
    this.requireTrust(); await this.refresh(true);
    const doc = this.documents.find(doc => doc.id === id);
    const source = this.allSources().find(source => source.id === doc?.sourceId && source.enabled);
    if (!doc || !source) throw new Error("参照資料が削除されたか、利用できなくなりました。");
    const base = fileURLToPath(source.uri);
    const file = path.resolve(source.directory ? base : path.dirname(base), doc.relativePath);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(document, { preview: true });
  }
  private activeFileScope(activePath?: string): { relative: string; root?: string } {
    if (!activePath || !path.isAbsolute(activePath)) return { relative: "" };
    const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(activePath))?.uri.fsPath;
    return { root, relative: root ? path.relative(root, activePath).replaceAll("\\", "/") : "" };
  }
  public async resolve(context: GuidanceContext, question: string, options: {
    activePath?: string; fresh?: boolean; search?: ReferenceSearchRequest; verifiedLocal?: boolean;
  } = {}): Promise<ReferenceExcerpt[]> {
    const { activePath, fresh, search, verifiedLocal } = options;
    const projectEnabled = Boolean(this.project && this.project.access !== "off");
    if (!vscode.workspace.isTrusted || (!projectEnabled && !this.registry.list().some(source => source.enabled))) return [];
    await this.refresh(fresh && Date.now() - this.lastScanAt >= REFERENCE_FULL_RESCAN_INTERVAL_MS);
    const sources = this.allSources();
    const requestedSkills = this.documents.filter(doc => doc.skill && search?.documentIds.includes(doc.id) &&
      sources.some(source => source.id === doc.sourceId && source.kind === "skill" && !source.selectedPaths.includes(doc.relativePath)));
    // Legacy Skill-only catalogs initially contain metadata. Load the requested bundles
    // in one bounded scan, without changing the conversation's persistent selection.
    if (requestedSkills.length) await this.refresh(true, requestedSkills);
    const { relative, root } = this.activeFileScope(activePath);
    const projectIds = new Set(this.projectSources().map(source => source.id));
    const rankGroup = (group: ContextSource[], limit?: number) => resolveReferenceContext(group, this.documents, context, question,
      relative, root, search?.documentIds, search?.queries, limit);
    const rank = (group: ContextSource[]) => {
      const excerpts = rankGroup(group.filter(source => !projectIds.has(source.id)));
      const project = group.filter(source => projectIds.has(source.id));
      // 規約は関連語がなくても候補になるため、ADR・Skillsとも枠を分ける。
      for (const excerpt of [...rankGroup(project.filter(source => source.kind === "rules"), PROJECT_EXCERPT_LIMIT),
        ...rankGroup(project.filter(source => source.kind !== "rules"), PROJECT_EXCERPT_LIMIT)]) {
        // 同じファイルを会話にも添付している場合は、添付の側だけを使う。
        if (excerpt.required || !excerpts.some(item => item.hash === excerpt.hash && item.startLine === excerpt.startLine)) excerpts.push(excerpt);
      }
      return excerpts;
    };
    const current = this.effectiveSources();
    if (verifiedLocal) return rank(current);
    // Keep withheld provenance, but never let it occupy a sendable excerpt slot.
    return [...rank(current.filter(source => !source.localOnly)), ...rank(current.filter(source => source.localOnly))];
  }
  public async catalog(context: GuidanceContext, question: string, verifiedLocal: boolean, maxChars: number, activePath?: string,
    refreshPermissions?: () => Promise<void>): Promise<ReferenceCatalogItem[]> {
    if (!vscode.workspace.isTrusted) return [];
    await this.refresh();
    if (this.documents.length) await refreshPermissions?.();
    if (!vscode.workspace.isTrusted) return [];
    const terms = referenceQueryTerms(`${question}\n${context.additionalContext ?? ""}\n${context.activeFileLanguage ?? ""}`);
    const { relative, root } = this.activeFileScope(activePath);
    // プロジェクトの規約は常に候補に入るので、検索計画（追加のAI呼び出し）の対象にしない。
    const projectRules = new Set(this.projectSources().filter(source => source.kind === "rules").map(source => source.id));
    const sources = this.effectiveSources().filter(source => !projectRules.has(source.id) && (verifiedLocal || !source.localOnly) &&
      matchesReferenceScope(source, context.activeFileLanguage, relative, root));
    // Metadata can be confidential too. Never expose private paths or Skill descriptions to cloud models.
    const items = this.documents.filter(doc => sources.some(source => source.id === doc.sourceId && !source.alwaysInclude &&
      !source.selectedPaths.includes(doc.relativePath) && !isExcludedByReferenceStatus(source, doc, question, context.additionalContext) && (source.kind !== "skill" || doc.skill))).map(doc => {
      const source = sources.find(source => source.id === doc.sourceId)!;
      const item = { id: doc.id, path: `${source.label}/${doc.relativePath}`, title: doc.title, description: doc.skill?.description, sourceId: source.id, localOnly: source.localOnly };
      const text = `${item.path}\n${item.title}\n${item.description ?? ""}`.normalize("NFKC").toLowerCase();
      return { item, score: terms.reduce((score, term) => score + (text.includes(term) ? 1 : 0), 0) };
    }).sort((a, b) => b.score - a.score || a.item.path.localeCompare(b.item.path));
    return boundReferenceCatalog(items.map(({ item }) => item), maxChars);
  }
  /** Re-hash only the files that are about to be sent instead of rescanning every registered source. */
  public async validate(excerpts: readonly ReferenceExcerpt[], revision: number): Promise<void> {
    if (!excerpts.length) return;
    if (!vscode.workspace.isTrusted) throw new ReferenceContextError("ワークスペースを信頼してから参照資料を利用してください。");
    if (this.pending) await this.pending;
    const stale = () => new ReferenceContextError("参照資料または許可設定が更新されました。添付資料とその利用設定を確認して、もう一度お試しください。");
    if (revision !== this.revision || this.dirty) throw stale();
    const sources = this.effectiveSources();
    const targets = new Map<string, { source: ContextSource; documents: Map<string, ReferenceDocument> }>();
    for (const excerpt of excerpts) {
      const doc = this.documents.find(doc => doc.id === excerpt.id.slice(0, excerpt.id.lastIndexOf(":")) && doc.sourceId === excerpt.sourceId);
      const source = sources.find(source => source.id === excerpt.sourceId && source.enabled);
      if (!doc || !source || doc.hash !== excerpt.hash || source.localOnly !== excerpt.localOnly) throw stale();
      const target = targets.get(source.id) ?? { source, documents: new Map<string, ReferenceDocument>() };
      target.documents.set(doc.relativePath, doc);
      targets.set(source.id, target);
    }
    const roots = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    for (const { source, documents } of targets.values()) {
      const hashes = await this.service.verify(source, [...documents.keys()], this.excluded(), roots);
      if ([...documents].some(([relativePath, doc]) => hashes.get(relativePath) !== doc.hash)) {
        // The cached catalog is outdated; rebuild it on the next preview or request.
        this.invalidate(); this.schedule();
        throw stale();
      }
    }
    if (revision !== this.revision) throw stale();
  }
  /**
   * 過去の回答にも現在の送信許可を適用する。共有の取り消しを確認できない場合はローカルに限る。
   * 添付を外した・無効にしただけでは制限しない（回答した時点で許可があったことは referenceLocalOnly に記録済み）。
   * confirmedOnly は会話・ナレッジに残す区分用で、記録を読めないだけの制限を含めない（送信の可否には使わない）。
   */
  public protectHistory(entries: readonly ConversationEntry[], sources: readonly ContextSource[] = this.registry.list(), confirmedOnly = false): ConversationEntry[] {
    const project = this.projectSources();
    return entries.map(entry => {
      if (entry.transmissionClass === "excluded") return entry;
      const ids = entry.requestPlan?.referenceSourceIds ?? entry.requestPlan?.referenceDocuments?.map(doc => doc.sourceId) ?? [];
      const restricted = ids.some(id => {
        const source = sources.find(source => source.id === id) ?? project.find(source => source.id === id);
        const revoked = this.revocations.isRevoked(id);
        return (confirmedOnly ? revoked === true : revoked !== false) || (source ? source.localOnly : entry.requestPlan?.referenceLocalOnly === undefined);
      });
      return restricted && entry.requestPlan ? { ...entry, transmissionClass: "localOnly", requestPlan: { ...entry.requestPlan, referenceLocalOnly: true } } : entry;
    });
  }
  /** 今の会話でローカル限定になっている、または許可を取り消した添付を含むか */
  public hasRestrictedSource(ids: readonly string[]): boolean {
    const sources = this.allSources();
    return ids.some(id => this.revocations.isRevoked(id) !== false || sources.some(source => source.id === id && source.localOnly));
  }
  /** 送信許可の記録がない旧ナレッジ用。今の会話で許可を確認できる場合だけ true */
  public canReuseReferenceSources(ids: readonly string[]): boolean {
    const sources = this.effectiveSources();
    return ids.every(id => sources.some(source => source.id === id && source.enabled && !source.localOnly));
  }
  public async refresh(force = false, requestedSkills: readonly ReferenceDocument[] = []): Promise<void> {
    if (this.disposed) return;
    if (this.pending) { await this.pending; await this.refresh(force, requestedSkills); return; }
    if (!force && !this.dirty) return;
    if (!vscode.workspace.isTrusted) { this.documents = []; this.projectLocations = []; this.changed(); return; }
    const generation = this.revision;
    const operation = (async () => {
      await this.detectProject();
      const sources = this.allSources().map(source => ({ ...source, selectedPaths: [...new Set([
        ...source.selectedPaths, ...requestedSkills.filter(doc => doc.sourceId === source.id).map(doc => doc.relativePath)
      ])] }));
      const scanned = await this.service.scan(sources, this.excluded(), (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath));
      if (this.disposed || generation !== this.revision || !vscode.workspace.isTrusted) return;
      // Text, title, status and Skill metadata are derived from the content hash.
      if (documentSignature(scanned.documents) !== documentSignature(this.documents)) this.revision++;
      this.documents = scanned.documents; this.errors = scanned.errors;
      this.updateRelatedWatchPaths(sources);
      this.dirty = false; this.lastScanAt = Date.now();
    })();
    this.pending = operation; this.changed();
    try { await operation; }
    finally { this.pending = undefined; if (!this.disposed) this.changed(); }
    if (this.dirty) await this.refresh(false, requestedSkills);
  }
  /** 場所の有無だけを調べる。使う設定のときは、本文を読む前に出所IDを保存する。 */
  private async detectProject(): Promise<void> {
    if (!this.project) return;
    const found = vscode.workspace.isTrusted ? await detectProjectReferences((vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === "file").map(folder => ({ name: folder.name, path: folder.uri.fsPath })), this.excluded()) : [];
    if (this.disposed) return;
    this.projectLocations = found;
    if (this.project.access === "off") return;
    found.forEach(location => this.project!.toSource(location));
    await this.project.flush();
  }
  private scheduleDetection(): void {
    if (this.detectionTimer) clearTimeout(this.detectionTimer);
    this.detectionTimer = setTimeout(() => { void this.detectProject().then(() => { if (!this.disposed) this.changed(); }, () => {}); }, 600);
  }
  public invalidate(): void { this.revision++; this.dirty = true; this.documents = []; this.changed(); }
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.refresh().catch(() => {}); }, 600);
  }
  private updateRelatedWatchPaths(sources: readonly ContextSource[]): void {
    this.relatedWatchPaths.clear();
    for (const source of sources.filter(source => !source.directory && source.kind === "skill")) {
      try {
        const root = path.dirname(fileURLToPath(source.uri));
        const paths = new Set<string>();
        for (const doc of this.documents.filter(doc => doc.sourceId === source.id)) {
          const file = path.resolve(root, doc.relativePath);
          paths.add(file);
          for (const resource of doc.skill?.resources ?? []) {
            const target = path.resolve(path.dirname(file), resource);
            if (isInsideReferenceRoot(target, root)) paths.add(target);
          }
        }
        this.relatedWatchPaths.set(source.id, [...paths]);
      } catch { /* Invalid saved URIs are reported by the scanner. */ }
    }
  }
  private installWatchers(): void {
    this.watchers.splice(0).forEach(watcher => watcher.dispose());
    if (!vscode.workspace.isTrusted) return;
    for (const folder of this.project ? vscode.workspace.workspaceFolders ?? [] : []) {
      if (folder.uri.scheme !== "file") continue;
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, PROJECT_REFERENCE_WATCH_GLOB));
      const changed = (target: vscode.Uri, structural: boolean) => {
        if (!structural && !isReferenceTextPath(target.fsPath)) return;
        // 使わない設定の間は本文を読んでいないので、進行中の相談を無効にせず、場所の有無だけを調べ直す。
        if (this.project?.access === "off") { if (structural) this.scheduleDetection(); return; }
        this.invalidate(); this.schedule();
      };
      this.watchers.push(watcher, watcher.onDidChange(uri => changed(uri, false)), watcher.onDidCreate(uri => changed(uri, true)), watcher.onDidDelete(uri => changed(uri, true)));
    }
    for (const source of this.registry.list().filter(source => source.enabled)) {
      try {
        const uri = vscode.Uri.parse(source.uri);
        const base = source.directory ? uri : vscode.Uri.file(path.dirname(fileURLToPath(source.uri)));
        // Broad patterns plus a literal callback filter handle uppercase extensions
        // and registered filenames containing glob metacharacters such as [guide].md.
        const pattern = source.directory || source.kind === "skill" ? "**/*" : "*";
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, pattern));
        const changed = (target: vscode.Uri | undefined, structural: boolean) => {
          if (target) {
            const normalize = (value: string) => PATH_CASE_INSENSITIVE ? path.resolve(value).toLowerCase() : path.resolve(value);
            const targetPath = normalize(target.fsPath);
            const bundledReference = source.kind === "skill" && (this.relatedWatchPaths.get(source.id) ?? []).some(file =>
              isInsideReferenceRoot(targetPath, normalize(file)) || (structural && isInsideReferenceRoot(normalize(file), targetPath)));
            if (!source.directory && !bundledReference && normalize(target.fsPath) !== normalize(uri.fsPath) && normalize(target.fsPath) !== normalize(base.fsPath)) return;
            if (isPathExcluded(target.fsPath, PROTECTED_EXCLUDED_GLOBS) || isPathExcluded(`${target.fsPath}/__reference__`, PROTECTED_EXCLUDED_GLOBS)) return;
            if (!structural && !isReferenceTextPath(target.fsPath)) return;
          }
          this.invalidate(); this.schedule();
        };
        this.watchers.push(watcher, watcher.onDidChange(uri => changed(uri, false)), watcher.onDidCreate(uri => changed(uri, true)), watcher.onDidDelete(uri => changed(uri, true)));
      } catch { /* Read/scan errors are reported by refresh; manual refresh remains available. */ }
    }
  }
  private requireTrust(): void { if (!vscode.workspace.isTrusted) throw new ReferenceContextError("ワークスペースを信頼してから参照資料を利用してください。"); }
  private parsePatterns(text: string): string[] { return parseReferencePatterns(text); }
  public dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.detectionTimer) clearTimeout(this.detectionTimer);
    [...this.watchers, ...this.listeners].forEach(item => item.dispose());
    this.documents = [];
    this.relatedWatchPaths.clear();
  }
}
function documentSignature(documents: readonly ReferenceDocument[]): string {
  return documents.map(doc => `${doc.sourceId}\0${doc.id}\0${doc.relativePath}\0${doc.hash}`).join("\n");
}
