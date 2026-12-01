import { DatabaseLockBusyError, withDatabaseFileLock } from "./DatabaseFileLock";
import { conversationDestination } from "../shared/conversationTransmission";
import * as path from "path";
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { AiProviderId, GuidanceContext } from "../shared/types";
import { databaseChangeMarker, openDatabaseWithBackup, writeFileAtomically } from "./AtomicFileStorage";
import { escapeKnowledgeLikePattern, normalizeKnowledgeSearchText } from "./KnowledgeSearch";
import { SerialTaskQueue } from "./SerialTaskQueue";

type SqlValue = string | number | Uint8Array | null;
type SqlParams = SqlValue[] | Record<string, SqlValue>;
type KnowledgeStatus = "active" | "disabled";

interface SqlJsStatement {
  bind(values?: SqlParams): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}

interface SqlJsDatabase {
  run(sql: string, params?: SqlParams): SqlJsDatabase;
  prepare(sql: string): SqlJsStatement;
  export(): Uint8Array;
  close(): void;
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

const initSqlJs = require("sql.js") as (config?: {
  locateFile?: (file: string) => string;
}) => Promise<SqlJsStatic>;
const MAX_KNOWLEDGE_MODEL_FIELD_LENGTH = 500;
const MAX_SOURCE_ADVICE_ID_LENGTH = 200;

export interface KnowledgeRecord {
  localOnly?: boolean;
  referenceSourceIds?: string[];
  id: string;
  title: string;
  summary: string;
  body: string;
  status: KnowledgeStatus;
  sourceAdviceId?: string;
  providerId?: AiProviderId;
  modelId?: string;
  modelLabel?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeCreateInput {
  localOnly?: boolean;
  referenceSourceIds?: string[];
  title: string;
  summary: string;
  body: string;
  sourceAdviceId?: string;
  providerId?: AiProviderId;
  modelId?: string;
  modelLabel?: string;
  requiresReview?: boolean;
}

export interface KnowledgeUpdateInput {
  title: string;
  summary: string;
  body: string;
}

export interface KnowledgeSearchInput {
  query: string;
}

export class KnowledgeStore implements vscode.Disposable {
  private db?: SqlJsDatabase;
  private dbUri?: vscode.Uri;
  private readonly mutationQueue = new SerialTaskQueue();
  // 全件取得は ViewModel を組み直すたびに走る。書き込みまで結果を使い回す。
  private cachedRecords?: KnowledgeRecord[];

  public constructor(private readonly storageUri: vscode.Uri) {}

  public async initialize(): Promise<void> {
    await vscode.workspace.fs.createDirectory(this.storageUri);
    this.dbUri = vscode.Uri.joinPath(this.storageUri, "knowledge.sqlite");

    const SQL = await initSqlJs({
      locateFile: (file) => require.resolve(`sql.js/dist/${file}`)
    });

    const load = async (save: boolean) => {
      this.db = await openDatabaseWithBackup(this.dbUri!, SQL.Database);
      const loaded = databaseChangeMarker(this.db);
      this.migrate();
      this.invalidateCache();
      // 変更がなければ起動時に書き直さない（他のプログラムがファイルを開いていると失敗するため）
      if (save && databaseChangeMarker(this.db) !== loaded) await this.persist();
    };
    // 他のウィンドウが保存中（デバッガで停止中など）でも起動は止めない。読み込みだけ行い、
    // 書き込みは次の保存に任せる（保存は排他を取り直し、ディスクの最新を読み直してから行う）。
    await withDatabaseFileLock(this.dbUri, () => load(true))
      .catch(error => { if (error instanceof DatabaseLockBusyError) return load(false); throw error; });
  }

  /**
   * 絞り込みは SQL 側で行う。以前は全件を JS へ取り出してから includes していたため、
   * 検索欄の 1 打鍵ごとに全レコードのマーシャリングが発生していた。
   */
  public list(input: KnowledgeSearchInput): KnowledgeRecord[] {
    const normalizedQuery = normalizeKnowledgeSearchText(input.query.trim());
    if (!normalizedQuery) {
      return this.selectAllRecords();
    }

    const pattern = `%${escapeKnowledgeLikePattern(normalizedQuery)}%`;
    return this.selectRecords(
      `SELECT * FROM knowledge
        WHERE search_text LIKE ? ESCAPE '\\'
        ORDER BY updated_at DESC`,
      [pattern]
    );
  }

  public get(id: string): KnowledgeRecord | undefined {
    return this.selectRecords("SELECT * FROM knowledge WHERE id = ? LIMIT 1", [id])[0];
  }

  public getBySourceAdviceId(sourceAdviceId: string): KnowledgeRecord | undefined {
    return this.selectRecords(
      "SELECT * FROM knowledge WHERE source_advice_id = ? ORDER BY updated_at DESC LIMIT 1",
      [sourceAdviceId]
    )[0];
  }

  public listSourceAdviceIds(): string[] {
    const sourceAdviceIds = this.selectAllRecords()
      .map((record) => record.sourceAdviceId)
      .filter((sourceAdviceId): sourceAdviceId is string => Boolean(sourceAdviceId));

    return [...new Set(sourceAdviceIds)];
  }

  public async create(input: KnowledgeCreateInput): Promise<KnowledgeRecord> {
    return this.mutate(async () => {
      const now = new Date().toISOString();
      const record: KnowledgeRecord = {
        // 下書きを作ったモデルも、会話の送信区分と同じ判定でローカルLLMかを決める（Ollamaのクラウドモデルは含めない）。
        localOnly: input.localOnly === true || Boolean(input.providerId && conversationDestination({ providerId: input.providerId, modelId: input.modelId ?? "" }).local),
        referenceSourceIds: this.normalizeReferenceSources(input.referenceSourceIds ?? []),
        id: this.createId(),
        title: this.normalizeTitle(input.title),
        summary: this.normalizeSummary(input.summary, input.body),
        body: this.normalizeBody(input.body),
        status: input.requiresReview ? "disabled" : "active",
        sourceAdviceId: this.normalizeOptionalText(input.sourceAdviceId, MAX_SOURCE_ADVICE_ID_LENGTH),
        providerId: input.providerId,
        modelId: this.normalizeOptionalText(input.modelId, MAX_KNOWLEDGE_MODEL_FIELD_LENGTH),
        modelLabel: this.normalizeOptionalText(input.modelLabel, MAX_KNOWLEDGE_MODEL_FIELD_LENGTH),
        createdAt: now,
        updatedAt: now
      };

      this.getDb().run(
        `INSERT INTO knowledge
        (id, title, summary, body, status, source_advice_id, provider_id, model_id, model_label, created_at, updated_at, search_text, reference_sources_json, local_only)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...this.toSqlParams(record), this.toSearchText(record), JSON.stringify(record.referenceSourceIds), record.localOnly ? 1 : 0]
      );
      this.invalidateCache();
      await this.persist();
      return record;
    });
  }

  public async update(id: string, input: KnowledgeUpdateInput): Promise<KnowledgeRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.get(id);
      if (!existing) {
        return undefined;
      }

      const updated: KnowledgeRecord = {
        ...existing,
        title: this.normalizeTitle(input.title),
        summary: this.normalizeSummary(input.summary, input.body),
        body: this.normalizeBody(input.body),
        status: "active",
        updatedAt: new Date().toISOString()
      };

      this.getDb().run(
      `UPDATE knowledge
       SET title = ?, summary = ?, body = ?, status = ?, updated_at = ?, search_text = ?
       WHERE id = ?`,
      [
        updated.title,
        updated.summary,
        updated.body,
        updated.status,
        updated.updatedAt,
        this.toSearchText(updated),
        id
      ]
    );
      this.invalidateCache();
      await this.persist();
      return updated;
    });
  }

  public async delete(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const existing = this.get(id);
      if (!existing) {
        return false;
      }

      this.getDb().run("DELETE FROM knowledge WHERE id = ?", [id]);
      this.invalidateCache();
      await this.persist();
      return true;
    });
  }

  public async approve(id: string): Promise<KnowledgeRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.get(id);
      if (!existing) return undefined;
      if (existing.status === "active") return existing;
      const updated = { ...existing, status: "active" as const, updatedAt: new Date().toISOString() };
      this.getDb().run(
        "UPDATE knowledge SET status = ?, updated_at = ? WHERE id = ?",
        [updated.status, updated.updatedAt, id]
      );
      this.invalidateCache();
      await this.persist();
      return updated;
    });
  }

  public findReusable(context: GuidanceContext, limit = 3, allowed: (record: KnowledgeRecord) => boolean = record => !record.localOnly && !record.referenceSourceIds?.length): KnowledgeRecord[] {
    const records = this.selectAllRecords().filter((record) => record.status === "active" && allowed(record));
    const keywords = this.extractContextKeywords(context);
    if (keywords.length === 0) {
      return records.slice(0, limit);
    }

    return records
      .map((record) => ({
        record,
        score: this.scoreRecord(record, keywords)
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt))
      .slice(0, limit)
      .map((item) => item.record);
  }

  /** Adopt provenance from older saved answers before they can be reused without a policy. */
  public async backfillReferenceSources(resolve: (adviceId: string) => readonly string[]): Promise<void> {
    await this.mutate(async () => {
      let changed = false;
      for (const record of this.selectAllRecords()) {
        if (record.referenceSourceIds?.length || !record.sourceAdviceId) continue;
        const ids = this.normalizeReferenceSources([...resolve(record.sourceAdviceId)]);
        if (!ids.length) continue;
        this.getDb().run("UPDATE knowledge SET reference_sources_json = ? WHERE id = ?", [JSON.stringify(ids), record.id]);
        changed = true;
      }
      if (changed) { this.invalidateCache(); await this.persist(); }
    });
  }

  public dispose(): void {
    this.db?.close();
    this.db = undefined;
  }

  private migrate(): void {
    this.getDb().run(`
      CREATE TABLE IF NOT EXISTS knowledge (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
        source_advice_id TEXT,
        provider_id TEXT,
        model_id TEXT,
        model_label TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_knowledge_status_updated
        ON knowledge(status, updated_at);

      CREATE INDEX IF NOT EXISTS idx_knowledge_source_advice
        ON knowledge(source_advice_id);

      CREATE INDEX IF NOT EXISTS idx_knowledge_updated
        ON knowledge(updated_at DESC);
    `);

    this.ensureColumn("knowledge", "model_label", "TEXT");
    this.ensureColumn("knowledge", "provider_id", "TEXT");
    this.ensureColumn("knowledge", "model_id", "TEXT");
    this.ensureColumn("knowledge", "search_text", "TEXT");
    this.ensureColumn("knowledge", "reference_sources_json", "TEXT");
    this.ensureColumn("knowledge", "local_only", "INTEGER");
    this.backfillSearchText();
  }

  private selectAllRecords(): KnowledgeRecord[] {
    this.cachedRecords ??= this.selectRecords("SELECT * FROM knowledge ORDER BY updated_at DESC", []);
    // 呼び出し側での並べ替えなどでキャッシュを壊されないよう、配列はコピーで返す。
    return [...this.cachedRecords];
  }

  private invalidateCache(): void {
    this.cachedRecords = undefined;
  }

  private selectRecords(sql: string, params: SqlValue[]): KnowledgeRecord[] {
    const stmt = this.getDb().prepare(sql);
    const records: KnowledgeRecord[] = [];

    try {
      stmt.bind(params);
      while (stmt.step()) {
        records.push(this.fromRow(stmt.getAsObject()));
      }
    } finally {
      stmt.free();
    }

    return records;
  }

  private fromRow(row: Record<string, unknown>): KnowledgeRecord {
    let referenceSourceIds: string[] = [];
    try {
      if (row.reference_sources_json != null) referenceSourceIds = this.normalizeReferenceSources(JSON.parse(String(row.reference_sources_json)));
    } catch { referenceSourceIds = ["invalid-reference-provenance"]; }
    return {
      referenceSourceIds,
      localOnly: row.local_only === 1 || (row.local_only == null && (row.provider_id === "ollama" || row.provider_id === "lmStudio")),
      id: String(row.id),
      title: this.normalizeTitle(String(row.title)),
      summary: this.normalizeSummary(String(row.summary), String(row.body)),
      body: this.normalizeBody(String(row.body)),
      status: row.status === "disabled" ? "disabled" : "active",
      sourceAdviceId: this.normalizeOptionalText(row.source_advice_id, MAX_SOURCE_ADVICE_ID_LENGTH),
      providerId: row.provider_id === "ollama" || row.provider_id === "copilot" || row.provider_id === "lmStudio" || row.provider_id === "orcaRouter" ? row.provider_id : undefined,
      modelId: this.normalizeOptionalText(row.model_id, MAX_KNOWLEDGE_MODEL_FIELD_LENGTH),
      modelLabel: this.normalizeOptionalText(row.model_label, MAX_KNOWLEDGE_MODEL_FIELD_LENGTH),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  private normalizeReferenceSources(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 1000 || value.some(id => typeof id !== "string" || !id || id.length > 2000)) {
      throw new Error("ナレッジの参照元情報が不正です。");
    }
    return [...new Set(value as string[])];
  }

  private toSqlParams(record: KnowledgeRecord): SqlValue[] {
    return [
      record.id,
      record.title,
      record.summary,
      record.body,
      record.status,
      record.sourceAdviceId ?? null,
      record.providerId ?? null,
      record.modelId ?? null,
      record.modelLabel ?? null,
      record.createdAt,
      record.updatedAt
    ];
  }

  private toSearchText(record: Pick<KnowledgeRecord, "title" | "summary" | "body">): string {
    return normalizeKnowledgeSearchText(record.title, record.summary, record.body);
  }

  private backfillSearchText(): void {
    const stmt = this.getDb().prepare(
      "SELECT id, title, summary, body FROM knowledge WHERE search_text IS NULL"
    );
    const rows: Array<{ id: string; title: string; summary: string; body: string }> = [];

    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        rows.push({
          id: String(row.id),
          title: String(row.title),
          summary: String(row.summary),
          body: String(row.body)
        });
      }
    } finally {
      stmt.free();
    }

    for (const row of rows) {
      this.getDb().run(
        "UPDATE knowledge SET search_text = ? WHERE id = ?",
        [normalizeKnowledgeSearchText(row.title, row.summary, row.body), row.id]
      );
    }
  }

  private ensureColumn(tableName: string, columnName: string, definition: string): void {
    if (this.hasColumn(tableName, columnName)) {
      return;
    }

    this.getDb().run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    const stmt = this.getDb().prepare(`PRAGMA table_info(${tableName})`);

    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        if (String(row.name) === columnName) {
          return true;
        }
      }
      return false;
    } finally {
      stmt.free();
    }
  }

  /** 他ウィンドウの保存を取り込んでから変更する。失敗した変更はメモリにも残さない。 */
  private mutate<T>(task: () => Promise<T>): Promise<T> {
    return this.mutationQueue.run(() => withDatabaseFileLock(this.dbUri, async () => {
      if (this.dbUri) {
        const current = this.getDb();
        const Database = current.constructor as new (data?: Uint8Array) => SqlJsDatabase;
        this.db = await openDatabaseWithBackup(this.dbUri, Database);
        current.close();
        this.invalidateCache();
      }
      const db = this.getDb(), previous = db.export();
      try { return await task(); }
      catch (error) {
        const Database = db.constructor as new (data?: Uint8Array) => SqlJsDatabase;
        this.db = new Database(previous);
        db.close();
        this.invalidateCache();
        throw error;
      }
    }));
  }

  public refresh(): Promise<void> { return this.mutate(async () => {}); }

  private async persist(): Promise<void> {
    if (!this.dbUri) {
      throw new Error("KnowledgeStore is not initialized.");
    }

    await writeFileAtomically(this.dbUri, this.getDb().export());
  }

  private getDb(): SqlJsDatabase {
    if (!this.db) {
      throw new Error("KnowledgeStore is not initialized.");
    }

    return this.db;
  }

  private normalizeTitle(value: string): string {
    const normalized = value.replace(/\s+/g, " ").trim();
    return normalized.length > 0 ? this.truncate(normalized, 60) : "無題のナレッジ";
  }

  private normalizeSummary(summary: string, body: string): string {
    const normalized = summary.replace(/\s+/g, " ").trim() || body.replace(/\s+/g, " ").trim();
    return this.truncate(normalized, 160);
  }

  private normalizeBody(value: string): string {
    return this.truncate(value.replace(/\r\n/g, "\n").trim(), 50_000);
  }

  private normalizeOptionalText(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim();
    return normalized ? normalized.slice(0, maxLength) : undefined;
  }

  private extractContextKeywords(context: GuidanceContext): string[] {
    const rawValues = [
      context.activeFilePath ? path.basename(context.activeFilePath) : undefined,
      context.activeFileLanguage,
      context.selectedText,
      context.activeFileExcerpt,
      context.workspaceTree?.treeText,
      context.additionalContext,
      ...(context.referencedFiles ?? []).flatMap((file) => [
        path.basename(file.path),
        file.languageId,
        file.excerpt,
        ...file.diagnosticsSummary.map((item) => item.message),
        ...file.recentEditsSummary
      ]),
      ...context.relatedSymbols,
      ...context.diagnosticsSummary.map((item) => item.message)
    ];

    const keywords = new Set<string>();
    for (const rawValue of rawValues) {
      if (!rawValue) {
        continue;
      }

      for (const match of rawValue.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]{2,}/gu)) {
        keywords.add(match[0].toLowerCase());
        if (keywords.size >= 20) {
          return [...keywords];
        }
      }
    }

    return [...keywords];
  }

  private scoreRecord(record: KnowledgeRecord, keywords: string[]): number {
    const haystack = [
      record.title,
      record.summary,
      record.body
    ].join("\n").toLowerCase();

    return keywords.reduce((score, keyword) => score + (haystack.includes(keyword) ? 1 : 0), 0);
  }

  private truncate(value: string, maxLength: number): string {
    return value.length <= maxLength
      ? value
      : maxLength <= 3
        ? value.slice(0, maxLength)
        : `${value.slice(0, maxLength - 3)}...`;
  }

  private createId(): string {
    return randomUUID();
  }
}
