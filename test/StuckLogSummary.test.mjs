import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { defaultLogRoots, formatSummary, parseStuckEntries, summarizeStuckEntries } from "../scripts/summarize-stuck-log.mjs";

const log = [
  '2026-12-01 11:25:30.123 [info] {"event":"activation","extensionPath":"C:\\\\secret\\\\path"}',
  '2026-12-01 11:30:00.000 [info] {"event":"stuck_assessment","topic":"diagnostic","topicId":"occ-1","language":"typescript","code":"2322","from":"Calm","to":"Watching","score":3,"groups":"AC","durationSec":95,"unexpected":"本文"}',
  '2026-12-01 11:31:00.000 [info] {"event":"stuck_assessment","topic":"diagnostic","topicId":"occ-1","language":"typescript","code":"2322","from":"Watching","to":"Struggling","score":5,"groups":"ABC","durationSec":155}',
  '2026-12-01 11:33:00.000 [info] {"event":"stuck_resolved","topicId":"occ-1","language":"typescript","code":"2322","lastState":"Struggling","durationSec":170}',
  '2026-12-01 11:34:00.000 [info] {"event":"stuck_reopened","topicId":"occ-1","language":"typescript","code":"2322"}',
  '2026-12-01 11:40:00.000 [info] {"event":"stuck_assessment","topic":"region","topicId":"region-2","from":"Watching","to":"Calm","score":2,"groups":"C","durationSec":300}',
  "壊れた行 {not json"
].join("\r\n");

test("stuck_* の記録だけを読み、校正に使う項目以外は残さない", () => {
  const entries = parseStuckEntries(log, "a.log");
  assert.deepEqual(entries.map(entry => entry.event), ["stuck_assessment", "stuck_assessment", "stuck_resolved", "stuck_reopened", "stuck_assessment"]);
  assert.equal(entries[0].time, "2026-12-01 11:30:00.000");
  assert.equal("unexpected" in entries[0], false);
  const output = formatSummary(summarizeStuckEntries(entries), 1);
  assert.doesNotMatch(output, /secret|activation|本文/);
});

test("Watching・Struggling への遷移を根拠ごとに数え、振り返り用の一覧に並べる", () => {
  const summary = summarizeStuckEntries(parseStuckEntries(log));
  assert.deepEqual(summary.byEvidence, [["Struggling: ABC", 1], ["Watching: AC", 1]]);
  assert.deepEqual(summary.resolvedByLastState, [["Struggling", 1]]);
  assert.equal(summary.reopened, 1);
  assert.deepEqual(summary.review.map(entry => entry.to), ["Watching", "Struggling"]);
  const output = formatSummary(summary, 1);
  assert.match(output, /\| 2026-12-01 11:30:00\.000 \| Calm → Watching \| AC \| 3 \| diagnostic \| typescript \| 2322 \| 95 \|  \|/);
});

test("記録がなければ、その旨を表示する", () => {
  assert.match(formatSummary(summarizeStuckEntries([]), 0), /Watching・Struggling への遷移はありません/);
});

test("VS Code の既定のログフォルダを OS ごとに返す", () => {
  assert.deepEqual(defaultLogRoots("win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "C:\\Users\\u"),
    [path.join("C:\\Users\\u\\AppData\\Roaming", "Code", "logs"), path.join("C:\\Users\\u\\AppData\\Roaming", "Code - Insiders", "logs")]);
  assert.equal(defaultLogRoots("darwin", {}, "/Users/u")[0], path.join("/Users/u", "Library", "Application Support", "Code", "logs"));
  assert.equal(defaultLogRoots("linux", {}, "/home/u")[0], path.join("/home/u", ".config", "Code", "logs"));
});
