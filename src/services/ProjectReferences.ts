import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type * as vscode from "vscode";
import type { ContextSource, ProjectReferenceAccess, ReferenceKind } from "../shared/referenceContext";
import { isPathExcluded } from "./globMatch";
import { PROTECTED_EXCLUDED_GLOBS } from "./protectedGlobs";
import { rejectLinkedReferencePath } from "./ReferenceDocumentService";

/**
 * リポジトリの中から自動で見つける規約・ADR・Skillsの場所（ワークスペースのルートからの相対パス）。
 * 広く探すと無関係な文書まで拾うため、決まった場所だけを見る。仕様: docs/22-project-references.md
 */
export const PROJECT_REFERENCE_LOCATIONS: readonly { path: string; directory: boolean; kind: ReferenceKind }[] = [
  { path: ".navicom/rules", directory: true, kind: "rules" },
  { path: ".navicom/skills", directory: true, kind: "skill" },
  { path: "AGENTS.md", directory: false, kind: "rules" },
  { path: "CLAUDE.md", directory: false, kind: "rules" },
  { path: ".github/copilot-instructions.md", directory: false, kind: "rules" },
  { path: "CONTRIBUTING.md", directory: false, kind: "rules" },
  { path: "docs/adr", directory: true, kind: "adr" },
  { path: "docs/adrs", directory: true, kind: "adr" },
  { path: "docs/decisions", directory: true, kind: "adr" },
  { path: "doc/adr", directory: true, kind: "adr" }
];

/** 監視対象。途中のフォルダーごとの作成・削除も拾えるよう、親フォルダー自身も含める。 */
export const PROJECT_REFERENCE_WATCH_GLOB = `{${[...new Set(PROJECT_REFERENCE_LOCATIONS.flatMap(location => {
  const parts = location.path.split("/");
  return [...parts.map((_, index) => parts.slice(0, index + 1).join("/")), ...(location.directory ? [`${location.path}/**`] : [])];
}))].join(",")}}`;

export interface ProjectReferenceLocation {
  uri: string;
  /** 画面に出すパス。複数ルートではルート名を付ける */
  path: string;
  /** 抜粋の出所表示に使う、ファイルの親またはフォルダー自身のパス */
  label: string;
  directory: boolean;
  kind: ReferenceKind;
  /** 複数ルートのときだけ、そのルートのファイルを編集している間に限って使う */
  workspaceRoot?: string;
}

/** 存在の確認だけを行い、本文は読まない。リンクを経由する場所と除外対象は見つからなかったものとして扱う。 */
export async function detectProjectReferences(roots: readonly { name: string; path: string }[],
  excluded: readonly string[] = []): Promise<ProjectReferenceLocation[]> {
  const patterns = [...PROTECTED_EXCLUDED_GLOBS, ...excluded];
  const found: ProjectReferenceLocation[] = [];
  for (const root of roots) {
    for (const location of PROJECT_REFERENCE_LOCATIONS) {
      if (isPathExcluded(location.path, patterns) || (location.directory && isPathExcluded(`${location.path}/__reference__`, patterns))) continue;
      const target = path.join(root.path, ...location.path.split("/"));
      try {
        await rejectLinkedReferencePath(target, root.path);
        const stat = await fs.lstat(target);
        if (location.directory ? !stat.isDirectory() : !stat.isFile()) continue;
      } catch { continue; }
      const prefix = roots.length > 1 ? `${root.name}/` : "";
      found.push({ uri: pathToFileURL(target).href, path: prefix + location.path, directory: location.directory, kind: location.kind,
        label: prefix + (location.directory ? location.path : path.posix.dirname(location.path)),
        ...(roots.length > 1 ? { workspaceRoot: root.path } : {}) });
    }
  }
  return found;
}

const KEY = "aiPairNavigator.projectReferences.v1";
interface ProjectReferenceItem { id: string; enabled: boolean }

/** プロジェクト単位の許可と、場所ごとの有効・無効。本文は保存しない。 */
export class ProjectReferenceRegistry {
  private current: ProjectReferenceAccess = "off";
  private readonly items = new Map<string, ProjectReferenceItem>();
  private dirty = false;

  public constructor(private readonly workspace: vscode.Memento) {
    const value = workspace.get<{ access?: unknown; items?: unknown }>(KEY);
    if (!value || typeof value !== "object") return;
    if (value.access === "local" || value.access === "external") this.current = value.access;
    if (!value.items || typeof value.items !== "object") return;
    for (const [uri, item] of Object.entries(value.items as Record<string, Partial<ProjectReferenceItem> | undefined>)) {
      if (typeof item?.id === "string" && item.id && item.id.length <= 200 && typeof item.enabled === "boolean") {
        this.items.set(uri, { id: item.id, enabled: item.enabled });
      }
    }
  }

  public get access(): ProjectReferenceAccess { return this.current; }
  /** 今は見つからない場所も含む。送信許可の取り消しは、消したファイルを使った過去の回答にも適用する。 */
  public ids(): string[] { return [...this.items.values()].map(item => item.id); }

  public toSource(location: ProjectReferenceLocation): ContextSource {
    let item = this.items.get(location.uri);
    if (!item) {
      item = { id: randomUUID(), enabled: true };
      this.items.set(location.uri, item);
      this.dirty = true;
    }
    return { id: item.id, uri: location.uri, label: location.label, directory: location.directory, kind: location.kind, scope: "workspace",
      enabled: item.enabled, localOnly: this.current !== "external", languages: [], appliesTo: [], selectedPaths: [],
      workspaceRoot: location.workspaceRoot, skillMode: location.kind === "skill" ? "procedure" : "reference" };
  }

  public async setAccess(access: ProjectReferenceAccess): Promise<void> {
    this.current = access;
    this.dirty = true;
    await this.flush();
  }

  public async setEnabled(id: string, enabled: boolean): Promise<void> {
    const item = [...this.items.values()].find(item => item.id === id);
    if (!item || item.enabled === enabled) return;
    item.enabled = enabled;
    this.dirty = true;
    await this.flush();
  }

  /** 出所IDは過去の回答の送信許可の照合に使うため、使い始める前に保存する。 */
  public async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try { await this.workspace.update(KEY, { access: this.current, items: Object.fromEntries(this.items) }); }
    catch (error) { this.dirty = true; throw error; }
  }
}
