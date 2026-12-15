import assert from "node:assert/strict";
import test from "node:test";
import { SerialTaskQueue } from "../src/services/SerialTaskQueue";

test("非同期タスクを登録順に実行する", async () => {
  const queue = new SerialTaskQueue();
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = queue.run(async () => {
    events.push("first:start");
    await firstGate;
    events.push("first:end");
  });
  const second = queue.run(async () => {
    events.push("second");
  });

  await Promise.resolve();
  assert.deepEqual(events, ["first:start"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first:start", "first:end", "second"]);
});

test("先行タスクの失敗後も後続タスクを実行する", async () => {
  const queue = new SerialTaskQueue();
  const failed = queue.run(async () => {
    throw new Error("expected");
  });
  const recovered = queue.run(async () => "ok");

  await assert.rejects(failed, /expected/);
  assert.equal(await recovered, "ok");
});

test("待機中のタスクは先行タスクの終了を待たず中断できる", { timeout: 1000 }, async () => {
  const queue = new SerialTaskQueue();
  let releaseFirst!: () => void;
  const first = queue.run(() => new Promise<void>(resolve => { releaseFirst = resolve; }));
  const controller = new AbortController();
  const pending = queue.run(async () => assert.fail("中断した処理が実行された"), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  releaseFirst();
  await first;
  assert.equal(await queue.run(async () => "ok"), "ok");
});
