// つまずき検知の閾値を校正するため、NaviCom Diagnostics のログから stuck_* の記録だけを集計する（docs/19「3b へ進む前の確認」）。
//
// 使い方:
//   node scripts/summarize-stuck-log.mjs                 VS Code の既定のログフォルダから探す
//   node scripts/summarize-stuck-log.mjs <ファイル|フォルダ>...   保存しておいたログを指定する
//
// 出力は Markdown。Watching / Struggling への遷移を時刻順に並べ、「当たり・外れ」を書き込める表にする。
// stuck_* 以外の行の内容は出力しない。VS Code は古いログのフォルダを消すため、校正に使うログは早めに別の場所へ写しておく。
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LOG_FILE_PATTERN = /NaviCom Diagnostics\.log$/i;

/** 1行 = 「時刻 [レベル] {JSON}」。stuck_* の記録だけを返す */
export function parseStuckEntries(text, source = "") {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const start = line.indexOf("{");
    if (start < 0) continue;
    let entry;
    try { entry = JSON.parse(line.slice(start)); } catch { continue; }
    if (typeof entry?.event !== "string" || !entry.event.startsWith("stuck_")) continue;
    entries.push({ ...pick(entry), time: line.slice(0, start).replace(/\[[a-z]+\]/i, "").trim(), source });
  }
  return entries;
}

/** 記録の項目のうち、校正に使うものだけを残す（ログに想定外の項目があっても出力しない） */
function pick(entry) {
  const keys = ["event", "topic", "topicId", "language", "code", "from", "to", "score", "groups", "durationSec", "lastState", "enabled"];
  return Object.fromEntries(keys.filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));
}

export function summarizeStuckEntries(entries) {
  const count = (list, key) => [...list.reduce((map, item) => map.set(key(item), (map.get(key(item)) ?? 0) + 1), new Map())]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const transitions = entries.filter(entry => entry.event === "stuck_assessment");
  const rising = transitions.filter(entry => entry.to === "Struggling" || (entry.from === "Calm" && entry.to === "Watching"));
  const resolved = entries.filter(entry => entry.event === "stuck_resolved");
  return {
    total: entries.length,
    byEvent: count(entries, entry => entry.event),
    byTransition: count(transitions, entry => `${entry.topic}: ${entry.from} → ${entry.to}`),
    byEvidence: count(rising, entry => `${entry.to}: ${entry.groups || "（なし）"}`),
    resolvedByLastState: count(resolved, entry => entry.lastState),
    reopened: entries.filter(entry => entry.event === "stuck_reopened").length,
    review: rising
  };
}

export function formatSummary(summary, fileCount) {
  const table = (rows, header) => rows.length ? [`| ${header} | 件数 |`, "|---|---|", ...rows.map(([key, value]) => `| ${key} | ${value} |`)].join("\n") : "（なし）";
  const lines = [
    "# つまずき検知の記録の集計", "",
    `対象のログ: ${fileCount}ファイル / stuck_* の記録: ${summary.total}件 / 墓標からの再発: ${summary.reopened}件`, "",
    "## 記録の種類", table(summary.byEvent, "記録"), "",
    "## 状態の遷移", table(summary.byTransition, "遷移"), "",
    "## Watching・Struggling になったときの根拠（A 持続・B 再発・C 往復・D 質問の反復・E 停滞・F 長期化）", table(summary.byEvidence, "状態: 根拠"), "",
    "## 解決時の状態", table(summary.resolvedByLastState, "状態"), "",
    "## 振り返り用の一覧",
    "その時刻に実際につまずいていたかを「判定」に書き込む（当たり / 外れ）。外れの多い根拠の閾値を `STUCK_HEURISTICS` で調整する。", ""
  ];
  if (!summary.review.length) lines.push("（Watching・Struggling への遷移はありません）");
  else {
    lines.push("| 時刻 | 状態 | 根拠 | 点数 | 論題 | 言語 | 診断コード | 開始からの秒数 | 判定 |", "|---|---|---|---|---|---|---|---|---|");
    for (const entry of summary.review) {
      lines.push(`| ${entry.time} | ${entry.from} → ${entry.to} | ${entry.groups ?? ""} | ${entry.score ?? ""} | ${entry.topic ?? ""} | ${entry.language ?? ""} | ${entry.code ?? ""} | ${entry.durationSec ?? ""} |  |`);
    }
  }
  return lines.join("\n");
}

/** VS Code（安定版・Insiders）の既定のログフォルダ */
export function defaultLogRoots(platform = process.platform, env = process.env, home = os.homedir()) {
  const base = platform === "win32" ? env.APPDATA ?? path.join(home, "AppData", "Roaming")
    : platform === "darwin" ? path.join(home, "Library", "Application Support")
      : env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return ["Code", "Code - Insiders"].map(name => path.join(base, name, "logs"));
}

async function collectLogFiles(target) {
  const info = await stat(target).catch(() => undefined);
  if (!info) return [];
  if (info.isFile()) return [target];
  const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.map(entry => {
    const child = path.join(target, entry.name);
    return entry.isDirectory() ? collectLogFiles(child) : LOG_FILE_PATTERN.test(entry.name) ? [child] : [];
  }));
  return nested.flat();
}

async function main(args) {
  const targets = args.length ? args : defaultLogRoots();
  const files = [...new Set((await Promise.all(targets.map(collectLogFiles))).flat())].sort();
  const entries = [];
  for (const file of files) entries.push(...parseStuckEntries(await readFile(file, "utf8"), file));
  entries.sort((a, b) => a.time.localeCompare(b.time));
  console.log(formatSummary(summarizeStuckEntries(entries), files.length));
  if (!files.length) console.error(`NaviCom Diagnostics のログが見つかりません。探した場所: ${targets.join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
