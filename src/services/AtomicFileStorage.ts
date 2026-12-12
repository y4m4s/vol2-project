import * as vscode from "vscode";

export function isFileNotFound(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === "FileNotFound";
}

export async function readFileIfExists(uri: vscode.Uri): Promise<Uint8Array | undefined> {
  try {
    return await vscode.workspace.fs.readFile(uri);
  } catch (error) {
    if (isFileNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

export async function openDatabaseWithBackup<T>(
  uri: vscode.Uri,
  Database: new (data?: Uint8Array) => T
): Promise<T> {
  return (await readDatabaseSnapshot(uri, data => new Database(data))).database;
}

/** Report when the snapshot came from the previous version of the database. */
export async function readDatabaseSnapshot<T>(uri: vscode.Uri, open: (data?: Uint8Array) => T): Promise<{
  database: T;
  source: "primary" | "backup" | "new";
}> {
  const backupUri = uri.with({ path: `${uri.path}.bak` });
  const primary = await readFileIfExists(uri);
  if (!primary) {
    const backup = await readFileIfExists(backupUri);
    if (backup) {
      console.warn(`Restoring missing database from ${backupUri.toString()}.`);
      return { database: open(backup), source: "backup" };
    }
    return { database: open(), source: "new" };
  }

  try {
    return { database: open(primary), source: "primary" };
  } catch (primaryError) {
    const backup = await readFileIfExists(backupUri);
    if (!backup) throw primaryError;
    console.warn(`Restoring unreadable database from ${backupUri.toString()}.`, primaryError);
    return { database: open(backup), source: "backup" };
  }
}

/**
 * Writes beside the destination and atomically replaces it. The immediately
 * preceding valid file is retained as `<name>.bak` for crash recovery.
 *
 * 以前は既存ファイルを読み直して `.bak` へ書き写していたため、1 回の保存で
 * 「本体サイズの読み込み 1 回 + 書き込み 2 回」が発生していた。現在は既存ファイルを
 * rename で `.bak` へ退避するだけなので、書き込みは新しい内容の 1 回で済む。
 *
 * クラッシュ耐性は変わらない。一時ファイルは 2 つの rename より前に書き終えており、
 * rename の合間に落ちた場合は本体が欠けた状態になるが、openDatabaseWithBackup が
 * `.bak` から復旧する。
 */
export async function writeFileAtomically(uri: vscode.Uri, bytes: Uint8Array): Promise<void> {
  const temporaryUri = uri.with({ path: `${uri.path}.${process.pid}.${Date.now()}.tmp` });
  const backupUri = uri.with({ path: `${uri.path}.bak` });

  try {
    await retryTransient(() => vscode.workspace.fs.writeFile(temporaryUri, bytes));
    await retryTransient(() => renameIfExists(uri, backupUri));
    await retryTransient(() => vscode.workspace.fs.rename(temporaryUri, uri, { overwrite: true }));
  } catch (error) {
    await deleteIfExists(temporaryUri);
    throw error;
  }
}

/** ウイルス対策・検索インデックス等が一時的にファイルを開いているときの失敗（Windows の EBUSY・EPERM 等） */
export function isTransientFileError(error: unknown): boolean {
  if (isFileNotFound(error)) return false;
  const code = (error as { code?: unknown })?.code;
  return ["EBUSY", "EPERM", "EACCES", "NoPermissions", "Unavailable"].includes(String(code)) ||
    /\b(EBUSY|EPERM|EACCES)\b/.test(error instanceof Error ? error.message : String(error));
}

/** 一時的な失敗だけを、短い間隔で数回やり直す（合計およそ1.5秒）。それ以外の失敗はすぐに返す */
export async function retryTransient<T>(operation: () => PromiseLike<T>, delaysMs: readonly number[] = [50, 100, 200, 400, 800]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= delaysMs.length || !isTransientFileError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, delaysMs[attempt]));
    }
  }
}

interface ChangeProbeDatabase {
  prepare(sql: string): { step(): boolean; getAsObject(): Record<string, unknown>; free(): void };
}

/**
 * 起動時の移行で内容が変わったかを調べる目印（テーブル等の定義・user_version・行の変更数）。
 * 移行の前後で同じなら、起動のたびにファイルを書き直さない（書き直しは他のプログラムが
 * ファイルを開いている瞬間と重なると失敗し、起動できない原因になっていた）。
 */
export function databaseChangeMarker(db: ChangeProbeDatabase): string {
  const read = (sql: string): string => {
    const stmt = db.prepare(sql);
    try { return stmt.step() ? JSON.stringify(Object.values(stmt.getAsObject())) : ""; }
    finally { stmt.free(); }
  };
  // schema_version は「IF NOT EXISTS」で何も作らなくても進むことがあるため、定義そのもの（sqlite_master）を比べる。
  return [read("SELECT group_concat(type || ':' || name || ':' || coalesce(sql, ''), char(10)) FROM (SELECT * FROM sqlite_master ORDER BY type, name)"),
    read("PRAGMA user_version"), read("SELECT total_changes()")].join("|");
}

async function renameIfExists(source: vscode.Uri, destination: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.rename(source, destination, { overwrite: true });
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw error;
    }
  }
}

async function deleteIfExists(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri);
  } catch (error) {
    if (!isFileNotFound(error)) {
      console.warn(`Failed to remove temporary file ${uri.toString()}`, error);
    }
  }
}
