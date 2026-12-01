/** 本文・パスを持たない、ローカルの学習支援履歴。 */
export interface LearningComparison { target: string; concept: string; language: string }
export interface LearningHistorySummary { reactions: number; resolved: number; totalDurationSec: number }
/** 繰り返し発生した診断: 解決したつまずきを診断コードごとに集計したもの */
export interface LearningWeakArea { code: string; count: number; averageDurationSec: number }
interface Statement {
  bind(values: (string | number | null)[]): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}
interface Database {
  run(sql: string, params?: (string | number | null)[]): unknown;
  prepare(sql: string): Statement;
}
export class LearningHistory {
  public constructor(private readonly db: () => Database, private readonly mutate: (task: () => void) => Promise<void>) {}
  public initializeSchema(): void {
    this.db().run(`CREATE TABLE IF NOT EXISTS learning_reactions (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, concept TEXT NOT NULL, language TEXT NOT NULL, reaction TEXT NOT NULL, observed_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS learning_answers (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, concept TEXT NOT NULL, language TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS learning_resolutions (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, code TEXT, duration_sec INTEGER NOT NULL);`);
    if (!this.rows("PRAGMA table_info(learning_reactions)").some(row => row.name === "observed_at")) {
      this.db().run("ALTER TABLE learning_reactions ADD COLUMN observed_at INTEGER NOT NULL DEFAULT 0");
    }
  }
  public recordReaction(id: string, key: LearningComparison, reaction: "click" | "dismiss" | "good" | "bad"): Promise<void> {
    return this.mutate(() => {
      this.db().run("INSERT OR REPLACE INTO learning_reactions VALUES (?, ?, ?, ?, ?, ?)", [id, key.target, key.concept, key.language, reaction, Date.now()]);
      this.trim("learning_reactions");
    });
  }
  public recordAnswer(id: string, key: LearningComparison): Promise<void> {
    return this.mutate(() => {
      this.db().run("INSERT OR REPLACE INTO learning_answers VALUES (?, ?, ?, ?)", [id, key.target, key.concept, key.language]);
      this.trim("learning_answers");
    });
  }
  public hasComparisonAnswer(id: string): boolean {
    return this.rows("SELECT id FROM learning_answers WHERE id = ?", [id]).length > 0;
  }
  public async rateAnswer(id: string, rating: "good" | "bad", comparisonRelevant = false): Promise<void> {
    // メタデータの保存と評価を同じキューで順序付ける。
    await this.mutate(() => {
      const key = this.rows("SELECT target, concept, language FROM learning_answers WHERE id = ?", [id])[0];
      if (!key) return;
      this.db().run("INSERT OR REPLACE INTO learning_reactions VALUES (?, ?, ?, ?, ?, ?)",
        [`rating:${id}`, String(key.target), String(key.concept), String(key.language), comparisonRelevant ? `comparison_${rating}` : rating, Date.now()]);
      this.trim("learning_reactions");
    });
  }
  public resolve(id: string, kind: "diagnostic" | "region", code: string | undefined, durationMs: number): Promise<void> {
    return this.mutate(() => {
      this.db().run("INSERT OR REPLACE INTO learning_resolutions VALUES (?, ?, ?, ?)", [id, kind, code ?? null, Math.max(0, Math.round(durationMs / 1000))]);
      this.trim("learning_resolutions");
    });
  }
  public reopen(id: string): Promise<void> {
    return this.mutate(() => { this.db().run("DELETE FROM learning_resolutions WHERE id = ?", [id]); });
  }
  public clear(): Promise<void> {
    return this.mutate(() => { this.db().run("DELETE FROM learning_reactions; DELETE FROM learning_answers; DELETE FROM learning_resolutions;"); });
  }
  public summary(): LearningHistorySummary {
    const row = this.rows(`SELECT (SELECT COUNT(*) FROM learning_reactions) AS reactions,
      COUNT(*) AS resolved, COALESCE(SUM(duration_sec), 0) AS duration FROM learning_resolutions`)[0];
    return { reactions: Number(row.reactions), resolved: Number(row.resolved), totalDurationSec: Number(row.duration) };
  }
  /** 2回以上解決した診断コードを、回数・平均所要時間の多い順に返す。コードのない診断は数えない。 */
  public weakAreas(limit = 5): LearningWeakArea[] {
    return this.rows(`SELECT code, COUNT(*) AS count, AVG(duration_sec) AS average FROM learning_resolutions
      WHERE kind = 'diagnostic' AND code IS NOT NULL GROUP BY code HAVING COUNT(*) >= 2
      ORDER BY count DESC, average DESC, code LIMIT ?`, [limit])
      .map(row => ({ code: String(row.code), count: Number(row.count), averageDurationSec: Math.round(Number(row.average)) }));
  }
  public comparisonIntervals(): Map<string, number> {
    const result = new Map<string, number>();
    const recent = this.rows(`SELECT target, concept, language, reaction FROM learning_reactions
      WHERE observed_at >= ? AND reaction IN ('dismiss', 'comparison_good', 'comparison_bad') ORDER BY rowid DESC`,
      [Date.now() - 30 * 24 * 60 * 60_000]);
    const groups = new Map<string, number[]>();
    for (const row of recent) {
      const key = `${row.target}:${row.concept}:${row.language}`, scores = groups.get(key) ?? [];
      if (scores.length < 10) scores.push(row.reaction === "comparison_good" ? 1 : row.reaction === "comparison_bad" ? -6 : -2);
      groups.set(key, scores);
    }
    for (const [key, scores] of groups) {
      if (scores.length < 3) continue;
      const minutes = Math.max(15, Math.min(120, 30 - scores.reduce((a, b) => a + b, 0) / scores.length * 15));
      result.set(key, minutes * 60_000);
    }
    return result;
  }
  private trim(table: "learning_reactions" | "learning_answers" | "learning_resolutions"): void {
    this.db().run(`DELETE FROM ${table} WHERE rowid NOT IN (SELECT rowid FROM ${table} ORDER BY rowid DESC LIMIT 1000)`);
  }
  private rows(sql: string, params: (string | number | null)[] = []): Record<string, unknown>[] {
    const statement = this.db().prepare(sql), rows: Record<string, unknown>[] = [];
    try { statement.bind(params); while (statement.step()) rows.push(statement.getAsObject()); }
    finally { statement.free(); }
    return rows;
  }
}
