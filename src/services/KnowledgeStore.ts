import { DatabaseLockBusyError, withDatabaseFileLock } from "./DatabaseFileLock";
import { conversationDestination } from "../shared/conversationTransmission";
import * as path from "path";
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { AiProviderId, GuidanceContext } from "../shared/types";
import { databaseChangeMarker, readDatabaseSnapshot, writeFileAtomically } from "./AtomicFileStorage";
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

/**
 * 添付資料を使った会話から作ったナレッジの送信許可（作成した時点）。
 * - permitted: すべて外部送信を許可済み / localOnly: ローカル限定の資料を含む（このPC上のローカルLLMだけで使う）
 * - unknown: 許可の記録がない旧データ
 */
export type ReferenceAccess = "permitted" | "localOnly" | "unknown";

export interface KnowledgeRecord {
  localOnly?: boolean;
  referenceSourceIds?: string[];
  referenceAccess?: ReferenceAccess;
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
  /** ローカル限定の参照資料を含む会話から作る */
  referenceLocalOnly?: boolean;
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

type DatabaseSnapshotSource = Awaited<ReturnType<typeof readDatabaseSnapshot>>["source"];

export const RESTORE_KNOWLEDGE_BACKUP_COMMAND = "aiPairNavigator.restoreKnowledgeBackup";

/** 正本を読めずバックアップを表示している間の変更。復元するまでナレッジを更新しない。 */
export class KnowledgeBackupInUseError extends Error {
  public constructor() {
    super("ナレッジDBの正本を読み込めないため、バックアップを表示しています。コマンド「NaviCom: ナレッジDBをバックアップから復元」で復元してから再試行してください。");
    this.name = "KnowledgeBackupInUseError";
  }
}

export class KnowledgeStore implements vscode.Disposable {
  private db?: SqlJsDatabase;
  private dbUri?: vscode.Uri;
  private readonly mutationQueue = new SerialTaskQueue();
  // 全件取得は ViewModel を組み直すたびに走る。書き込みまで結果を使い回す。
  private cachedRecords?: KnowledgeRecord[];
  private cachedRevocations?: Set<string>;
  /** バックアップから復元した後に、外部送信を許可し直した添付。復元していなければ undefined。 */
  private cachedReconfirmed?: Set<string>;
  private revocationsReadable = true;
  private backupInUse = false;

  public constructor(private readonly storageUri: vscode.Uri) {}

  public async initialize(): Promise<void> {
    await vscode.workspace.fs.createDirectory(this.storageUri);
    this.dbUri = vscode.Uri.joinPath(this.storageUri, "knowledge.sqlite");

    const SQL = await initSqlJs({
      locateFile: (file) => require.resolve(`sql.js/dist/${file}`)
    });

    const load = async (save: boolean) => {
      const snapshot = await this.readSnapshot(this.dbUri!, SQL.Database);
      this.db = snapshot.database;
      this.backupInUse = snapshot.source === "backup";
      this.revocationsReadable = save && !this.backupInUse;
      const loaded = databaseChangeMarker(this.db);
      this.migrate();
      this.invalidateCache();
      // 変更がなければ起動時に書き直さない（他のプログラムがファイルを開いていると失敗するため）
      if (this.revocationsReadable && databaseChangeMarker(this.db) !== loaded) await this.persist();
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
        localOnly: input.localOnly === true || input.referenceLocalOnly === true || Boolean(input.providerId && conversationDestination({ providerId: input.providerId, modelId: input.modelId ?? "" }).local),
        referenceSourceIds: this.normalizeReferenceSources(input.referenceSourceIds ?? []),
        referenceAccess: input.referenceLocalOnly ? "localOnly" : input.referenceSourceIds?.length ? "permitted" : undefined,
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
        (id, title, summary, body, status, source_advice_id, provider_id, model_id, model_label, created_at, updated_at, search_text, reference_sources_json, local_only, reference_access)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...this.toSqlParams(record), this.toSearchText(record), JSON.stringify(record.referenceSourceIds), record.localOnly ? 1 : 0, record.referenceAccess ?? null]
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

  /**
   * 許可を取り消した添付か。データベースを読めない間は判断できないため undefined。
   * バックアップから復元した後は、外部送信を許可し直すまで undefined（復元で取り消しが欠けた可能性があるため）。
   */
  public isReferenceSourceRevoked(sourceId: string): boolean | undefined {
    if (!this.db || !this.permissionsReadable) return undefined;
    if (!this.cachedRevocations) {
      this.cachedRevocations = this.selectSourceIds("SELECT source_id FROM revoked_reference_sources");
      this.cachedReconfirmed = this.permissionsWereReset() ? this.selectSourceIds("SELECT source_id FROM reconfirmed_reference_sources") : undefined;
    }
    if (this.cachedRevocations.has(sourceId)) return true;
    return this.cachedReconfirmed && !this.cachedReconfirmed.has(sourceId) ? undefined : false;
  }

  public async setReferenceSourceRevoked(sourceId: string, revoked: boolean): Promise<void> {
    const [id] = this.normalizeReferenceSources([sourceId]);
    await this.mutate(async () => {
      if (this.isReferenceSourceRevoked(id) === revoked) return;
      this.getDb().run(revoked ? "INSERT OR IGNORE INTO revoked_reference_sources (source_id) VALUES (?)"
        : "DELETE FROM revoked_reference_sources WHERE source_id = ?", [id]);
      if (!revoked && this.permissionsWereReset()) this.getDb().run("INSERT OR IGNORE INTO reconfirmed_reference_sources (source_id) VALUES (?)", [id]);
      this.invalidateCache();
      await this.persist();
    });
  }

  /** 正本を読めずバックアップを表示しているか（ナレッジの更新と取り消しの照合を止めている）。 */
  public get usingBackup(): boolean { return this.backupInUse; }

  /**
   * 正本を読めない場合に、バックアップを正本として保存し直す。バックアップには最後の取り消しが
   * 欠けている可能性があるため、取り消していない添付の外部送信許可はすべて未確認に戻す。
   * 正本を読めた場合は何もせず false を返す。
   */
  public restoreFromBackup(): Promise<boolean> {
    return this.mutate(async source => {
      if (source !== "backup") return false;
      const db = this.getDb();
      db.run("DELETE FROM reconfirmed_reference_sources");
      db.run("DELETE FROM reference_permission_reset");
      db.run("INSERT INTO reference_permission_reset (reset_at) VALUES (?)", [new Date().toISOString()]);
      this.invalidateCache();
      await this.persist();
      this.backupInUse = false;
      this.revocationsReadable = true;
      return true;
    }, undefined, true);
  }

  private permissionsWereReset(): boolean {
    const stmt = this.getDb().prepare("SELECT 1 FROM reference_permission_reset LIMIT 1");
    try { return stmt.step(); }
    finally { stmt.free(); }
  }

  private selectSourceIds(sql: string): Set<string> {
    const stmt = this.getDb().prepare(sql);
    const ids = new Set<string>();
    try { while (stmt.step()) ids.add(String(stmt.getAsObject().source_id)); }
    finally { stmt.free(); }
    return ids;
  }

  /** Adopt provenance (and, when it can be proven, the send permission) from older saved answers. */
  public async backfillReferenceSources(resolve: (adviceId: string) => readonly string[] | { ids: readonly string[]; access: ReferenceAccess }): Promise<void> {
    await this.mutate(async () => {
      let changed = false;
      for (const record of this.selectAllRecords()) {
        const adopted = Boolean(record.referenceSourceIds?.length);
        if (!record.sourceAdviceId || (adopted && record.referenceAccess !== "unknown")) continue;
        const resolved = resolve(record.sourceAdviceId);
        const { ids: rawIds, access } = "access" in resolved ? resolved : { ids: resolved, access: "unknown" as const };
        const ids = adopted ? record.referenceSourceIds! : this.normalizeReferenceSources([...rawIds]);
        if (!ids.length || (adopted && access === "unknown")) continue;
        this.getDb().run("UPDATE knowledge SET reference_sources_json = ?, reference_access = ? WHERE id = ?",
          [JSON.stringify(ids), access === "unknown" ? null : access, record.id]);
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
    this.ensureColumn("knowledge", "reference_access", "TEXT");
    this.getDb().run("CREATE TABLE IF NOT EXISTS revoked_reference_sources (source_id TEXT PRIMARY KEY)");
    // バックアップから復元した記録と、その後に外部送信を許可し直した添付。
    this.getDb().run("CREATE TABLE IF NOT EXISTS reference_permission_reset (reset_at TEXT NOT NULL)");
    this.getDb().run("CREATE TABLE IF NOT EXISTS reconfirmed_reference_sources (source_id TEXT PRIMARY KEY)");
    this.backfillSearchText();
  }

  private selectAllRecords(): KnowledgeRecord[] {
    this.cachedRecords ??= this.selectRecords("SELECT * FROM knowledge ORDER BY updated_at DESC", []);
    // 呼び出し側での並べ替えなどでキャッシュを壊されないよう、配列はコピーで返す。
    return [...this.cachedRecords];
  }

  private invalidateCache(): void {
    this.cachedRecords = undefined;
    this.cachedRevocations = undefined;
    this.cachedReconfirmed = undefined;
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
    let provenanceReadable = true;
    let referenceSourceIds: string[] = [];
    try {
      if (row.reference_sources_json != null) referenceSourceIds = this.normalizeReferenceSources(JSON.parse(String(row.reference_sources_json)));
    } catch { referenceSourceIds = ["invalid-reference-provenance"]; provenanceReadable = false; }
    return {
      referenceSourceIds,
      referenceAccess: row.reference_access === "localOnly" || (provenanceReadable && row.reference_access === "permitted") ? row.reference_access
        : referenceSourceIds.length ? "unknown" : undefined,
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
  private mutate<T>(task: (source?: DatabaseSnapshotSource) => Promise<T>, signal?: AbortSignal, restoringBackup = false): Promise<T> {
    return this.mutationQueue.run(() => withDatabaseFileLock(this.dbUri, async () => {
      let source: DatabaseSnapshotSource | undefined;
      if (this.dbUri) {
        const current = this.getDb();
        const Database = current.constructor as new (data?: Uint8Array) => SqlJsDatabase;
        this.revocationsReadable = false;
        const snapshot = await this.readSnapshot(this.dbUri, Database);
        this.db = snapshot.database;
        source = snapshot.source;
        this.backupInUse = source === "backup";
        current.close();
        this.invalidateCache();
        // 起動時に排他を取れず移行を保存できなかった場合も、列・表がそろった状態で変更する。
        this.migrate();
        // 保存すると古い許可が正本に昇格するため、復旧中はバックアップを表示にだけ使う。
        // 復元では、許可を未確認に戻して保存できるまで取り消しを確認済みにしない。
        if (this.backupInUse && !restoringBackup) throw new KnowledgeBackupInUseError();
        this.revocationsReadable = !this.backupInUse;
      }
      const db = this.getDb(), previous = db.export();
      try { return await task(source); }
      catch (error) {
        const Database = db.constructor as new (data?: Uint8Array) => SqlJsDatabase;
        this.db = new Database(previous);
        db.close();
        this.invalidateCache();
        throw error;
      }
    }, signal), signal);
  }

  private readSnapshot(uri: vscode.Uri, Database: new (data?: Uint8Array) => SqlJsDatabase) {
    return readDatabaseSnapshot(uri, data => {
      const db = new Database(data);
      try {
        // sql.js can defer parsing the database until the first query.
        db.run("PRAGMA schema_version");
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
  }

  /** 取り消しの記録を読めるか。最後の読み直しに失敗してから、次に読み込めるまでは false。 */
  public get permissionsReadable(): boolean { return Boolean(this.db) && this.revocationsReadable; }

  public async refresh(signal?: AbortSignal): Promise<void> {
    try {
      await this.mutate(async () => {}, signal);
      this.revocationsReadable = true;
    } catch (error) {
      // The previous in-memory database may predate a revocation in another window.
      // A cancelled wait read nothing; its caller sends nothing, and the next request reads again.
      if (!signal?.aborted) this.revocationsReadable = false;
      throw error;
    }
  }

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
