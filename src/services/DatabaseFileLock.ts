import { open, readFile, stat, unlink } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import type * as vscode from "vscode";

/** 所有者は保持中にこの間隔でロックの更新時刻を進める。 */
const LOCK_HEARTBEAT_MS = 2_000;
/**
 * 更新時刻がこれより古いロックは、所有者が終了・停止したものとして回収する（PIDの再利用に左右されない）。
 * 待機の上限（10秒）より短くし、残ったロックは1回の待機の中で回収できるようにする。
 */
export const LOCK_STALE_MS = 8_000;
/** 回収処理は数ミリ秒で終わる。これより古い回収用ファイルは、回収中の異常終了の残骸として消す。 */
export const RECOVERY_STALE_MS = 5_000;

/**
 * sql.js の読込→変更→全体保存を、拡張ホストをまたいで直列化する。
 * Windowsは名前付きパイプ、Linuxは抽象UNIXソケットで排他する。
 * どちらもプロセス終了でOSが解放し、処理中は時間だけで奪わない。他OSはファイル方式を使う。
 * signal は排他を待つ間だけ中断する（始めた読み書きは最後まで行う）。
 */
export async function withDatabaseFileLock<T>(uri: vscode.Uri | undefined, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const fsPath = localDatabasePath(uri);
  // ディスクを持たないストア（テスト等）や、ローカルのパスを持たない保存領域では排他せずに実行する
  // （起動を止めない。排他を導入する前と同じ動作）。
  if (!uri || !fsPath) return task();
  if (process.platform !== "win32" && process.platform !== "linux") return withLeasedDatabaseFileLock(uri, task, signal);
  // OSがプロセス終了時に解放するIPCエンドポイントを排他に使う。
  // GC・デバッガ停止・スリープで更新が止まっても、実行中の所有者から奪わない。
  const endpoint = await databaseLockEndpoint(fsPath);
  const deadline = Date.now() + 10_000;
  while (true) {
    const server = createServer(socket => socket.destroy());
    const acquired = await new Promise<boolean>((accept, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? accept(false) : reject(error));
      server.listen({ path: endpoint, exclusive: true }, () => accept(true));
    });
    if (acquired) {
      try { return await task(); }
      finally { await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept())); }
    }
    if (Date.now() >= deadline) throw new DatabaseLockBusyError();
    await new Promise(accept => setTimeout(accept, 25));
    signal?.throwIfAborted();
  }
}

/** 待機の上限（10秒）までに排他を取れなかった（他のウィンドウが保存中、デバッガで停止中など） */
export class DatabaseLockBusyError extends Error {
  public constructor() { super("共有データの保存が使用中です。しばらく待って再実行してください。"); this.name = "DatabaseLockBusyError"; }
}

/**
 * 排他に使うローカルのパス。VS Code は拡張機能の保存領域（globalStorageUri）を
 * `vscode-userdata` スキームで渡すことがあり、その実体はローカルのファイルなので同じく扱う。
 * それ以外のスキーム（仮想ファイルシステム等）はローカルのパスを持たないため undefined。
 */
export function localDatabasePath(uri: Pick<vscode.Uri, "scheme" | "fsPath"> | undefined): string | undefined {
  return uri && (uri.scheme === "file" || uri.scheme === "vscode-userdata") ? uri.fsPath : undefined;
}

/** 利用者だけが読める鍵ファイル。名前付きパイプ・抽象ソケットの名前はマシン全体で共有されるため、パスだけから推測されないようにする。 */
export const LOCK_KEY_FILE = ".navicom-lock-key";
/** 作成途中で異常終了した鍵ファイル（空・不正）を作り直すまでの時間 */
const LOCK_KEY_STALE_MS = 5_000;

/**
 * データベースごとの排他用エンドポイント名。保存先のパスと、保存先フォルダの鍵（ランダム256ビット）から作る。
 * 鍵を知らない他のユーザーは同じ名前を先に使えない（共有ホストで保存を妨げられない）。
 */
export async function databaseLockEndpoint(fsPath: string): Promise<string> {
  const file = resolve(fsPath);
  const secret = await readOrCreateLockKey(dirname(file));
  const key = createHash("sha256").update(secret).update("\n").update(process.platform === "win32" ? file.toLowerCase() : file).digest("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\navicom-db-${key}` : `\0navicom-db-${key}`;
}

async function readOrCreateLockKey(directory: string): Promise<string> {
  const path = join(directory, LOCK_KEY_FILE);
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        const secret = randomBytes(32).toString("hex");
        await handle.writeFile(secret);
        return secret;
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const secret = (await readFile(path, "utf8").catch(() => "")).trim();
    if (/^[0-9a-f]{64}$/.test(secret)) return secret;
    // 作成途中の異常終了で空・不正なまま残った鍵は作り直す。書き込み中の他プロセスの分は待つ。
    if (await isOlderThan(path, LOCK_KEY_STALE_MS)) await unlink(path).catch(() => undefined);
    if (Date.now() >= deadline) throw new Error("共有データの排他用の鍵を準備できません。");
    await new Promise(accept => setTimeout(accept, 25));
  }
}

/** Windows・Linux以外で使うファイル方式（更新時刻で生存を示し、終了・停止した所有者のロックを回収する）。テストでは全OSで直接呼ぶ。 */
export async function withLeasedDatabaseFileLock<T>(uri: vscode.Uri | undefined, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!uri) return task(); // ディスクを持たないストア（テスト等）
  const fsPath = localDatabasePath(uri);
  if (!fsPath) return task();
  const path = `${fsPath}.lock`, token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + 10_000;
  while (true) {
    let handle;
    try { handle = await open(path, "wx"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await recoverAbandonedLock(path);
      if (Date.now() >= deadline) throw new DatabaseLockBusyError();
      await new Promise(resolve => setTimeout(resolve, 25));
      signal?.throwIfAborted();
      continue;
    }
    const owned = handle;
    const heartbeat = setInterval(() => {
      const now = new Date();
      void owned.utimes(now, now).catch(() => undefined);
    }, LOCK_HEARTBEAT_MS);
    try {
      await owned.writeFile(token);
      return await task();
    } finally {
      clearInterval(heartbeat);
      await owned.close();
      // 回収済み（長時間停止した後など）で既に無い・他の所有者に替わっている場合は消さない。
      const owner = await readFile(path, "utf8").catch(() => undefined);
      if (owner === token) await unlink(path).catch(() => undefined);
    }
  }
}

/** 終了したプロセス、または更新が止まったロックを回収する。内容不明・権限不足でも、更新が止まっていれば回収する。 */
async function recoverAbandonedLock(path: string): Promise<void> {
  const recoveryPath = `${path}.recovery`;
  if (await isOlderThan(recoveryPath, RECOVERY_STALE_MS)) await unlink(recoveryPath).catch(() => undefined);
  let recovery;
  try {
    // 回復処理同士の競合で、新しい所有者のロックを消さないようにする。
    recovery = await open(recoveryPath, "wx");
    const owner = await readFile(path, "utf8"), pid = Number(owner.split(":")[0]);
    let ownerExited = false;
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (check) { ownerExited = (check as NodeJS.ErrnoException).code === "ESRCH"; }
    }
    if (ownerExited || await isOlderThan(path, LOCK_STALE_MS)) await unlink(path);
  } catch { /* 別の所有者による解放・更新を次の試行で確認する */ }
  finally { if (recovery) { await recovery.close(); await unlink(recoveryPath).catch(() => undefined); } }
}

async function isOlderThan(path: string, ageMs: number): Promise<boolean> {
  try { return Date.now() - (await stat(path)).mtimeMs >= ageMs; }
  catch { return false; }
}
