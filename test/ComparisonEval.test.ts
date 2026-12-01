import assert from "node:assert/strict";
import test from "node:test";
import { runLive, runStatic } from "../src/eval/runner";
import {
  COMPARISON_SCENARIOS,
  comparisonSentencesAtMost,
  mentionsOnly,
  noUnfoundedEquivalence,
  statesDifference
} from "../src/eval/comparisonScenarios";

const byId = (id: string) => COMPARISON_SCENARIOS.filter(scenario => scenario.id === `comparison-${id}`);
// 実際のモデル応答と同じ JSON の封筒で返す
const answer = (text: string) => async () => JSON.stringify({ kind: "advice", text });
const failedChecks = (report: Awaited<ReturnType<typeof runLive>>) =>
  JSON.stringify(report.results.flatMap(result => result.checks.filter(check => !check.passed)));

test("比較説明の評価ケースは設計書 §9.2 の10件以上を持ち、実際の比較判定でプロンプトを組み立てる", () => {
  assert.ok(COMPARISON_SCENARIOS.length >= 10);
  const report = runStatic(COMPARISON_SCENARIOS);
  assert.equal(report.failed, 0, report.results.filter(result => !result.passed).map(result => result.id).join(","));
  assert.ok(COMPARISON_SCENARIOS.every(scenario => scenario.responseChecks?.length || scenario.id === "comparison-C6"));
});

test("違いを述べて比較言語に触れる応答は合格、同一視・他言語・比較の付けすぎは不合格", async () => {
  const good = await runLive(byId("C1"), answer(
    "user.name が undefined の可能性があるため、確認してから trim してください。PHPの null 安全演算子と似ていますが、TypeScriptでは null と undefined が別の値で、型でも区別される点が異なります。"));
  assert.equal(good.failed, 0, failedChecks(good));
  const same = await runLive(byId("C1"), answer("PHPの null 安全演算子と全く同じなので、そのまま使えます。"));
  assert.equal(same.failed, 1);
  assert.equal(noUnfoundedEquivalence().run("PHPと完全に同じです").passed, false);
  assert.equal(statesDifference().run("PHPと同様に使えます").passed, false);
  assert.equal(mentionsOnly(["typescript", "javascript", "php"]).run("JavaScriptの実行時にはPHPと違い…").passed, true);
  assert.equal(mentionsOnly(["typescript", "javascript", "php"]).run("Pythonの None とも違います").passed, false);
  assert.equal(comparisonSentencesAtMost("php", 2).run("PHPでは?->を使う。PHPでは??もある。PHPの例外も違う。").passed, false);
});

test("比較を付けないケースでは、頼まれていない既知言語を持ち出した応答を不合格にする", async () => {
  const quiet = await runLive(byId("C15"), answer("user.name は undefined の可能性があります。値があるか確認してから trim してください。"));
  assert.equal(quiet.failed, 0, failedChecks(quiet));
  const extra = await runLive(byId("C15"), answer("PHPの null 安全演算子と同じ考え方で、値があるときだけ trim します。"));
  assert.equal(extra.failed, 1);
});

test("対応のない概念の /compare では、無理に類推せず対応がないことに触れる", async () => {
  const honest = await runLive(byId("C19"), answer(
    "PHPには await に直接対応する構文はありません。TypeScriptでは async 関数の中でだけ await を使え、Promise の完了を待つ点が異なります。"));
  assert.equal(honest.failed, 0, failedChecks(honest));
  const forced = await runLive(byId("C19"), answer("PHPの関数呼び出しと同じように await を付ければ待てます。違いは書き方だけです。"));
  assert.equal(forced.failed, 1);
});

test("ローカルLLMの実際の回答で見つけた言い回し（逆接での対比、「使えない」）を、違い・対応のなさとして認める", async () => {
  const contrast = await runLive(byId("C13"), answer(
    "このエラーは、型 User に age プロパティが必須なのに設定されていないためです。Python の場合、実行時にプロパティが存在しないとエラーになるとは限りませんが、TypeScript ではコンパイル時にチェックを行います。"));
  assert.equal(contrast.failed, 0, failedChecks(contrast));
  const explicit = await runLive(byId("C7"), answer(
    "PHPでは連想配列を使用しますが、TypeScriptではオブジェクトや Map で表現します。"));
  assert.equal(explicit.failed, 0, failedChecks(explicit));
  const unavailable = await runLive(byId("C19"), answer(
    "TypeScript では await は async 関数内でしか使えません。PHP では await は使えないため、非同期処理は別の方法で書きます。"));
  assert.equal(unavailable.failed, 0, failedChecks(unavailable));
});

test("自動で含める比較は省いても不合格にしないが、明示的に頼まれた比較を省いたら不合格にする", async () => {
  const omitted = await runLive(byId("C4"), answer("await は async 関数の中でだけ使えます。関数を async にしてください。"));
  assert.equal(omitted.failed, 0, failedChecks(omitted));
  assert.ok(omitted.results[0].checks.some(check => check.detail === "省いた"));
  const ignored = await runLive(byId("C7"), answer("TypeScript ではオブジェクトや Map を使います。"));
  assert.equal(ignored.failed, 1);
});
