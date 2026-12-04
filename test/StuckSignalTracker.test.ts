import assert from "node:assert/strict";
import test from "node:test";
import {
  STUCK_HEURISTICS,
  StuckSignalTracker,
  diagnosticKindKey,
  tokenizeQuestion,
  type StuckDiagnosticInput,
  type StuckEditInput,
  type StuckEvent
} from "../src/services/StuckSignalTracker";

const DOC = "file:///workspace/user.ts";
const FOCUSED = { focused: true, debugging: false };
const S = 1000;
const KIND = diagnosticKindKey("ts", "2322", "Type 'string' is not assignable to type 'number'.");

function error(line: number, kindKey = KIND, code = "2322"): StuckDiagnosticInput {
  return { kindKey, code, severity: "error", startLine: line, endLine: line };
}

/** 1行の中での小さな変更（挿入または削除） */
function typing(line: number, inserted: number, deleted: number): StuckEditInput {
  return { startLine: line, endLine: line, insertedLineCount: 0, insertedChars: inserted, deletedChars: deleted };
}

function transitions(events: StuckEvent[]) {
  return events.filter((event): event is Extract<StuckEvent, { type: "transition" }> => event.type === "transition");
}

/** 同じ行で、挿入と削除を交互に繰り返す（正味の変化はほぼない） */
function backAndForth(tracker: StuckSignalTracker, line: number, startAt: number, count: number): void {
  for (let i = 0; i < count; i++) tracker.noteEdit(DOC, [typing(line, i % 2 === 0 ? 3 : 0, i % 2 === 0 ? 0 : 3)], startAt + i * 10 * S);
}

test("S1: 持続・往復・再発がそろうと Struggling になる", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  // 5秒〜55秒に6回の往復（挿入3文字と削除3文字を交互に）。95秒時点では停滞（45秒）に達していない
  backAndForth(tracker, 10, 5 * S, 6);
  const watching = transitions(tracker.evaluate(95 * S, FOCUSED));
  assert.equal(watching.at(-1)?.to, "Watching");
  assert.deepEqual(watching.at(-1)?.groups, ["A", "C"]);
  // 一度消えて、すぐに同じ近くへ再発
  tracker.noteDiagnostics(DOC, [], 100 * S);
  tracker.noteDiagnostics(DOC, [error(11)], 110 * S);
  const struggling = transitions(tracker.evaluate(111 * S, FOCUSED));
  assert.equal(struggling.at(-1)?.to, "Struggling");
  assert.equal(struggling.at(-1)?.kind, "diagnostic");
  assert.equal(struggling.at(-1)?.code, "2322");
});

/** 5秒ごとに評価しながら場面を再生し、その間の遷移・解決と最後の評価を返す */
function play(steps: [number, (tracker: StuckSignalTracker, now: number) => unknown][], until: number) {
  const tracker = new StuckSignalTracker(), events: StuckEvent[] = [];
  const queue = [...steps].sort((a, b) => a[0] - b[0]);
  for (let now = 0; now <= until; now += 1 * S) {
    while (queue.length && queue[0][0] <= now) {
      const result = queue.shift()![1](tracker, now);
      if (Array.isArray(result)) events.push(...result as StuckEvent[]);
    }
    events.push(...tracker.evaluate(now, FOCUSED));
  }
  return { tracker, events, reached: transitions(events).map(event => event.to), struggling: transitions(events).find(event => event.to === "Struggling") };
}
const shown = (...items: StuckDiagnosticInput[]) => (tracker: StuckSignalTracker, now: number) => tracker.noteDiagnostics(DOC, items, now);
const typed = (line: number, inserted: number, deleted: number) => (tracker: StuckSignalTracker, now: number) => tracker.noteEdit(DOC, [typing(line, inserted, deleted)], now);
const asked = (text: string) => (tracker: StuckSignalTracker, now: number) => tracker.noteQuestion(DOC, text, now);
type Steps = Parameters<typeof play>[0];

test("同じエラーに1分ごとに手を入れ続けて5分直らなければ、Struggling になり、取り組んでいる間は続く", () => {
  const steps: Steps = [[0, shown(error(10))]];
  for (let minute = 1; minute < 15; minute++) steps.push([minute * 60 * S, typed(10, 5, 1)]);
  const { struggling, reached, tracker } = play(steps, 15 * 60 * S);
  assert.equal(struggling?.durationMs, STUCK_HEURISTICS.prolongedAfterMs);
  assert.deepEqual(struggling?.groups.filter(group => group !== "E"), ["A", "F"]);
  assert.equal(reached.at(-1), "Struggling");
  // 離れて時間がたてば戻る
  assert.equal(transitions(tracker.evaluate(40 * 60 * S, { focused: false, debugging: false })).at(-1)?.to, "Calm");
});

test("同じエラーを直そうと書いては消すを5分続けると Struggling になる", () => {
  const steps: Steps = [[0, shown(error(10))]];
  for (let i = 1; i < 30; i++) steps.push([i * 10 * S, typed(10, i % 2 ? 8 : 0, i % 2 ? 0 : 8)]);
  const { struggling } = play(steps, 6 * 60 * S);
  assert.ok(struggling);
  assert.ok(struggling.durationMs <= STUCK_HEURISTICS.prolongedAfterMs);
});

test("持続するエラーに手を入れながら同じ質問を2回し、手が止まると、減衰で届かなくならず Struggling になる", () => {
  const steps: Steps = [[0, shown(error(10))]];
  for (const at of [60, 120, 180, 240]) steps.push([at * S, typed(10, 5, 1)]);
  steps.push([170 * S, asked("このエラーの直し方を教えて")], [200 * S, asked("このエラーの直し方を教えて")]);
  const { struggling, reached } = play(steps, 250 * S);
  assert.equal(reached[0], "Watching");
  assert.deepEqual(struggling?.groups, ["A", "D", "E"]);
  assert.equal(struggling?.score, STUCK_HEURISTICS.persistentPoints + STUCK_HEURISTICS.questionPoints + STUCK_HEURISTICS.idlePoints);
});

test("エラーの出ない論理の間違いでも、書いては消す往復と同じ質問の反復がそろえば Struggling になる", () => {
  const steps: Steps = [];
  for (let i = 0; i < 96; i++) steps.push([i * 5 * S, typed(20, i % 2 ? 0 : 12, i % 2 ? 12 : 0)]);
  steps.push([180 * S, asked("合計が合わない理由を教えて")]);
  assert.equal(play(steps, 480 * S).struggling, undefined, "往復だけでは Struggling にしない");
  steps.push([360 * S, asked("合計が合わない理由を教えて")]);
  const { struggling } = play(steps, 480 * S);
  assert.equal(struggling?.kind, "region");
  assert.deepEqual(struggling?.groups, ["C", "D"]);
});

test("入力中にエラーが点滅するだけでは、再発にも持続にも数えない", () => {
  for (const gap of [1, 2, 3, 6, 10]) {
    const steps: Steps = [];
    for (let i = 0; i < 12; i++) steps.push([i * gap * S, typed(10, 4, 0)], [i * gap * S, i % 2 ? shown() : shown(error(10))]);
    const { reached, events } = play(steps, 12 * gap * S + 200 * S);
    assert.deepEqual(reached, [], `${gap}秒間隔の点滅`);
    assert.deepEqual(events.filter(event => event.type === "resolved").map(event => event.type === "resolved" && event.lastState), ["Calm"]);
  }
});

test("診断が消えている間の編集は、持続の回数にも長期化の最終編集時刻にも使わない", () => {
  const { tracker } = play([[0, shown(error(10))], [89*S, shown()], [89*S, typed(10, 1, 0)],
    [90*S, typed(10, 1, 0)], [91*S, shown(error(10))]], 136*S);
  const topic = tracker.getAssessments().find(item => item.kind === "diagnostic");
  assert.equal(topic?.state, "Calm");
  assert.deepEqual(topic.groups, ["E"]);

  const steps: Steps = [[0, shown(error(10))], ...[1, 31, 61, 91].map((time): Steps[number] => [time*S, typed(10, 1, 0)]),
    [298*S, shown()], [299*S, typed(10, 1, 0)], [302*S, shown(error(10))]];
  assert.equal(play(steps, 304*S).struggling, undefined);
});

test("再発は、しばらく見えていたエラーが一度消えて戻った場合だけ数える", () => {
  const score = (visible: number, absent: number) => {
    const tracker = new StuckSignalTracker();
    tracker.noteDiagnostics(DOC, [error(10)], 0);
    tracker.noteDiagnostics(DOC, [], visible);
    tracker.noteDiagnostics(DOC, [error(10)], visible + absent);
    return tracker.snapshot(visible + absent)[0].score;
  };
  const { recurrenceMinVisibleMs: visible, recurrenceMinAbsentMs: absent, recurrencePoints } = STUCK_HEURISTICS;
  assert.equal(score(visible, absent), recurrencePoints);
  assert.equal(score(visible - 1, absent), 0);
  assert.equal(score(visible, absent - 1), 0);
});

test("見えている時間だけを持続に数え、消えている間は数えない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  backAndForth(tracker, 10, 1 * S, 2);
  tracker.noteDiagnostics(DOC, [], 50 * S);
  tracker.noteDiagnostics(DOC, [error(10)], 52 * S);
  tracker.evaluate(91 * S, FOCUSED);
  assert.equal(tracker.snapshot(91 * S)[0].score, 0, "見えていたのは89秒");
  tracker.evaluate(92 * S, FOCUSED);
  assert.equal(tracker.snapshot(92 * S)[0].score, STUCK_HEURISTICS.persistentPoints);
});

test("編集せずに残しているエラーや、以前に触ったきりのエラーは長期化とみなさない", () => {
  assert.deepEqual(play([[0, shown(error(10))], [1 * S, typed(10, 5, 0)]], 15 * 60 * S).reached, []);
  // 最初の2分だけ取り組み、その後は離れた行を編集している
  const steps: Steps = [[0, shown(error(10))]];
  for (let i = 1; i <= 8; i++) steps.push([i * 15 * S, typed(10, 5, 1)]);
  for (let i = 9; i <= 60; i++) steps.push([i * 15 * S, typed(200, 5, 1)]);
  assert.equal(play(steps, 15 * 60 * S).struggling, undefined);
});

test("S2: ファイル名の変更などの一括変更の直後は、往復に数えない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  tracker.noteBulkChange(0);
  backAndForth(tracker, 10, 5 * S, 6);
  const events = transitions(tracker.evaluate(95 * S, FOCUSED));
  // A（持続）だけなので Calm のまま（3点に届かない）
  assert.equal(events.length, 0);
});

test("S3: 貼り付け（大きな変更）は、周辺の編集にも往復にも数えない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  for (let i = 0; i < 5; i++) {
    tracker.noteEdit(DOC, [{ startLine: 10, endLine: 10, insertedLineCount: 40, insertedChars: 2000, deletedChars: 0 }], (5 + i * 10) * S);
  }
  assert.equal(transitions(tracker.evaluate(120 * S, FOCUSED)).length, 0);
});

test("S4: ウィンドウにフォーカスがない・デバッグ中は、停滞を加点しない", () => {
  const withIdle = new StuckSignalTracker();
  withIdle.noteDiagnostics(DOC, [error(10)], 0);
  backAndForth(withIdle, 10, 5 * S, 2);
  // 周辺の編集2回 → A。その後 45 秒以上操作なし
  const focused = transitions(withIdle.evaluate(100 * S, FOCUSED));
  assert.equal(focused.at(-1)?.to, "Watching");
  assert.ok(focused.at(-1)?.groups.includes("E"));
  for (const environment of [{ focused: false, debugging: false }, { focused: true, debugging: true }]) {
    const tracker = new StuckSignalTracker();
    tracker.noteDiagnostics(DOC, [error(10)], 0);
    backAndForth(tracker, 10, 5 * S, 2);
    assert.equal(transitions(tracker.evaluate(100 * S, environment)).length, 0);
  }
});

test("S5: 消えて60秒再出現しなければ Resolved。墓標は消滅から3分で消える", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  tracker.noteDiagnostics(DOC, [], 30 * S);
  assert.equal(tracker.evaluate(80 * S, FOCUSED).some((event) => event.type === "resolved"), false);
  const resolved = tracker.evaluate(91 * S, FOCUSED).find((event) => event.type === "resolved");
  assert.ok(resolved);
  assert.equal(tracker.hasTombstone(DOC, resolved.topicId), true);
  tracker.evaluate(30 * S + STUCK_HEURISTICS.recurrenceWindowMs + 1, FOCUSED);
  assert.equal(tracker.hasTombstone(DOC, resolved.topicId), false);
});

test("S6: 90秒に満たないエラー（書きかけ）は持続とみなさない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  backAndForth(tracker, 10, 1 * S, 3);
  assert.equal(tracker.snapshot(60 * S)[0].score, 0);
  tracker.evaluate(60 * S, FOCUSED);
  assert.equal(tracker.snapshot(60 * S)[0].score, 0);
});

test("S7: 質問の反復だけ（＋停滞）では群が1つなので Struggling にならない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  tracker.noteActivity(DOC, 5 * S);
  tracker.noteQuestion(DOC, "この型エラーはどうして出るの？", 10 * S);
  tracker.noteQuestion(DOC, "この型エラーがどうして出るのか知りたい", 20 * S);
  const events = transitions(tracker.evaluate(80 * S, FOCUSED));
  assert.equal(events.at(-1)?.to, "Watching");
  assert.deepEqual(events.at(-1)?.groups, ["D", "E"]);
  assert.equal(transitions(tracker.evaluate(200 * S, FOCUSED)).some((event) => event.to === "Struggling"), false);
});

test("S10: 同じ種類の診断が2か所あっても、片方の解決はその発生だけに作用する", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10), error(40)], 0);
  const [first, second] = tracker.snapshot(0).map((topic) => topic.topicId);
  tracker.noteDiagnostics(DOC, [error(40)], 30 * S);
  const resolved = tracker.evaluate(91 * S, FOCUSED).filter((event) => event.type === "resolved");
  assert.deepEqual(resolved.map((event) => event.topicId), [first]);
  assert.deepEqual(tracker.snapshot(91 * S).map((topic) => topic.topicId), [second]);
});

test("S12: 上に行を挿入して診断の位置がずれても、同じ発生として追随する", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  const [id] = tracker.snapshot(0).map((topic) => topic.topicId);
  tracker.noteEdit(DOC, [{ startLine: 0, endLine: 0, insertedLineCount: 5, insertedChars: 60, deletedChars: 0 }], 5 * S);
  tracker.noteDiagnostics(DOC, [error(15)], 6 * S);
  assert.deepEqual(tracker.snapshot(6 * S).map((topic) => topic.topicId), [id]);
  assert.equal(tracker.snapshot(6 * S)[0].durationMs, 6 * S);
});

test("S13: 診断のない編集の往復だけでは Struggling にならない（r2: 削除比率で二重加点しない）", () => {
  const tracker = new StuckSignalTracker();
  backAndForth(tracker, 20, 0, 8);
  const events = transitions(tracker.evaluate(75 * S, FOCUSED));
  assert.equal(events.some((event) => event.to === "Struggling"), false);
});

test("S19: 消えてから3分以内の再発は、墓標から同じ発生として復元する", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  const [id] = tracker.snapshot(0).map((topic) => topic.topicId);
  tracker.noteDiagnostics(DOC, [], 10 * S);
  tracker.evaluate(71 * S, FOCUSED); // Resolved（墓標へ）
  const events = tracker.noteDiagnostics(DOC, [error(11)], 130 * S);
  assert.deepEqual(events.map((event) => event.type === "reopened" && event.topicId), [id]);
  assert.equal(tracker.snapshot(130 * S)[0].topicId, id);
  assert.ok(tracker.snapshot(130 * S)[0].score >= 1.9);
});

test("S20: 消えてから3分を過ぎた再出現は、新しい発生になる", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  const [id] = tracker.snapshot(0).map((topic) => topic.topicId);
  tracker.noteDiagnostics(DOC, [], 10 * S);
  tracker.evaluate(71 * S, FOCUSED);
  tracker.evaluate(200 * S, FOCUSED);
  const events = tracker.noteDiagnostics(DOC, [error(10)], 250 * S);
  assert.equal(events.length, 0);
  assert.notEqual(tracker.snapshot(250 * S)[0].topicId, id);
  assert.equal(tracker.snapshot(250 * S)[0].score, 0);
});

for (const resolved of [false, true]) {
  test(`再評価タイマーが遅れても、期限切れの${resolved ? "墓標" : "消滅候補"}を復元しない`, () => {
    const tracker = new StuckSignalTracker();
    tracker.noteDiagnostics(DOC, [error(10)], 0);
    const id = tracker.snapshot(0)[0].topicId;
    tracker.noteDiagnostics(DOC, [], 10 * S);
    if (resolved) tracker.evaluate(71 * S, FOCUSED);
    const now = 10 * S + STUCK_HEURISTICS.recurrenceWindowMs;
    const events = tracker.noteDiagnostics(DOC, [error(10)], now);
    assert.ok(events.every(event => event.type !== "reopened"));
    assert.notEqual(tracker.snapshot(now)[0].topicId, id);
    assert.equal(tracker.snapshot(now)[0].score, 0);
    assert.ok(!tracker.getKnownTopicKeys().includes(JSON.stringify([DOC, id])));
  });
}

test("診断更新がなくても、タイマーで解決した墓標は上限以内に保つ", () => {
  const tracker = new StuckSignalTracker();
  const limit = STUCK_HEURISTICS.maxTombstonesPerDocument;
  const first = Array.from({ length: limit }, (_, i) => error(i * 10));
  const second = Array.from({ length: limit }, (_, i) => error(1000 + i * 10));
  tracker.noteDiagnostics(DOC, first, 0);
  tracker.noteDiagnostics(DOC, [], 10 * S);
  tracker.evaluate(71 * S, FOCUSED);
  tracker.noteDiagnostics(DOC, second, 72 * S);
  tracker.noteDiagnostics(DOC, [], 73 * S);
  tracker.evaluate(134 * S, FOCUSED);
  assert.equal(tracker.getKnownTopicKeys().length, limit);
});

test("診断が上限を超えても、追跡中の発生は入れ替えない（同じ一覧を繰り返し受け取っても ID と持続時間を保つ）", () => {
  const tracker = new StuckSignalTracker();
  const limit = STUCK_HEURISTICS.maxOccurrencesPerDocument;
  const many = Array.from({ length: 50 }, (_, i) => error(i * 10, diagnosticKindKey("ts", String(1000 + i), `kind ${i}`), String(1000 + i)));
  tracker.noteDiagnostics(DOC, many, 0);
  const first = tracker.snapshot(0).map((item) => item.topicId);
  assert.equal(first.length, limit);
  tracker.noteDiagnostics(DOC, many, 30 * S);
  tracker.noteDiagnostics(DOC, many, 60 * S);
  const later = tracker.snapshot(60 * S);
  assert.deepEqual(later.map((item) => item.topicId), first);
  assert.ok(later.every((item) => item.durationMs === 60 * S));
  // 追跡中のものが解決して枠が空けば、残りの診断を受け入れる
  const remaining = many.slice(5);
  tracker.noteDiagnostics(DOC, remaining, 70 * S);
  tracker.evaluate(131 * S, FOCUSED);
  tracker.noteDiagnostics(DOC, remaining, 132 * S);
  const refilled = tracker.snapshot(132 * S);
  assert.equal(refilled.length, limit);
  assert.equal(refilled.filter((item) => !first.includes(item.topicId)).length, 5);
});

test("周辺の編集は持続の判定に必要な回数だけ数え、長く編集しても溜まらない", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  for (let i = 0; i < 50_000; i++) tracker.noteEdit(DOC, [typing(10, 1, 0)], i);
  type Internals = { documents: Map<string, { occurrences: Map<string, { nearbyEdits: number }> }> };
  const occurrence = [...(tracker as unknown as Internals).documents.get(DOC)!.occurrences.values()][0];
  assert.equal(occurrence.nearbyEdits, STUCK_HEURISTICS.persistentMinEditsNearby);
  // 持続（A）は従来どおり成立する
  tracker.evaluate(95 * S, FOCUSED);
  assert.ok(tracker.snapshot(95 * S)[0].score >= STUCK_HEURISTICS.persistentPoints - 0.5);
});

test("警告・情報の診断は追跡しない（エラーだけ）", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [{ ...error(10), severity: "warning" }], 0);
  assert.equal(tracker.snapshot(0).length, 0);
});

test("次の期限: 追跡するものがなければタイマーを張らない。あれば最も早い期限", () => {
  const tracker = new StuckSignalTracker();
  assert.equal(tracker.nextDeadline(0), undefined);
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  assert.equal(tracker.nextDeadline(0), STUCK_HEURISTICS.persistentAfterMs);
  tracker.noteDiagnostics(DOC, [], 10 * S);
  assert.equal(tracker.nextDeadline(10 * S), 10 * S + STUCK_HEURISTICS.resolveAfterMs);
});

test("スコアは時間で減衰し、状態はヒステリシス付きで戻る", () => {
  const tracker = new StuckSignalTracker();
  tracker.noteDiagnostics(DOC, [error(10)], 0);
  backAndForth(tracker, 10, 5 * S, 6);
  assert.equal(transitions(tracker.evaluate(95 * S, FOCUSED)).at(-1)?.to, "Watching");
  // 往復の窓（2分）が過ぎ、A も半減期を重ねると Calm に戻る
  const later = transitions(tracker.evaluate(95 * S + 20 * 60 * S, { focused: false, debugging: false }));
  assert.equal(later.at(-1)?.to, "Calm");
});

test("診断の種類キーは位置・引用部・数値を含めず、メッセージ本文も残さない", () => {
  const a = diagnosticKindKey("ts", "2322", "Type 'string' is not assignable to type 'number'.");
  const b = diagnosticKindKey("ts", "2322", "Type 'boolean' is not assignable to type 'Date'.");
  assert.equal(a, b);
  assert.doesNotMatch(a, /assignable/);
  assert.notEqual(a, diagnosticKindKey("ts", "2345", "Type 'string' is not assignable to type 'number'."));
});

test("質問のトークンは日本語を2文字ずつに分け、上限で切る", () => {
  const tokens = tokenizeQuestion("Promiseの扱い");
  assert.ok(tokens.has("promise"));
  assert.ok(tokens.has("扱い"));
  assert.ok(tokenizeQuestion("あ".repeat(500) + "い".repeat(500)).size <= STUCK_HEURISTICS.questionMaxTokens);
});

test("処理量: 編集・診断の更新は軽い（1万回の通知と評価）", () => {
  const tracker = new StuckSignalTracker();
  const diagnostics = Array.from({ length: 20 }, (_, index) => error(index * 5));
  const startedAt = performance.now();
  for (let i = 0; i < 10_000; i++) {
    tracker.noteEdit(DOC, [typing(i % 100, 1, 0)], i * 50);
    if (i % 10 === 0) tracker.noteDiagnostics(DOC, diagnostics, i * 50);
    if (i % 100 === 0) tracker.evaluate(i * 50, FOCUSED);
  }
  const perEventMs = (performance.now() - startedAt) / 10_000;
  assert.ok(perEventMs < 1, `per event ${perEventMs.toFixed(3)}ms`);
});
