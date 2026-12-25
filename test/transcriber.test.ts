import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// A stand-in for Python: `-c` is the import check, anything else is the worker. `mode` says what a
// start does: `broken` cannot load the model, `killed` dies without a word, `one` loads it in the first
// worker only, `late` as well, but the others fail after a while, `ok` always. A loaded worker answers until its input ends or it has sat idle for a while.
const dir = mkdtempSync(path.join(os.tmpdir(), "transcriber-"));
const starts = path.join(dir, "starts");
const mode = path.join(dir, "mode");
const python = path.join(dir, "python");
writeFileSync(python, `#!/bin/bash
[ "$1" = "-c" ] && exit 0
echo start >> "${starts}"
mode=$(cat "${mode}")
[ "$mode" = killed ] && kill -9 $$
if [ "$mode" = broken ] || { [ "$mode" != ok ] && ! mkdir "${dir}/loaded-$mode" 2>/dev/null; }; then
  [ "$mode" = late ] && sleep 0.5
  sleep 0.05
  echo '{"fatal": "model load failed: no memory"}'
  exit 3
fi
echo '{"ready": true}'
while read -r -t 1 line; do sleep 0.02; echo '{"text": "ok", "segments": []}'; done
`);
chmodSync(python, 0o755);
const setMode = (value: string) => { writeFileSync(mode, value); writeFileSync(starts, ""); };
process.env.B24_TRANSCRIBE_PYTHON = python;
process.env.B24_TRANSCRIBE_CONCURRENCY = "2";
const { getTranscriberPool } = await import("../src/transcriber.js");
const startCount = () => readFileSync(starts, "utf8").split("\n").length - 1;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a model that does not load fails the waiting calls and is not started again and again", async () => {
  setMode("broken");
  const pool = getTranscriberPool();
  const results = await Promise.allSettled([pool.submit("/a.mp3"), pool.submit("/b.mp3"), pool.submit("/c.mp3")]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected"]);
  assert.match(String((results[0] as PromiseRejectedResult).reason), /model load failed/);
  await pause(300);
  assert.ok(startCount() <= 2, `started ${startCount()} times`);
});

test("calls that keep arriving do not postpone the error of the first ones", async () => {
  setMode("broken");
  const pool = getTranscriberPool();
  const begun = Date.now();
  let firstFailed = 0;
  const calls = [];
  for (let i = 0; i < 40; i++) {
    calls.push(pool.submit(`/${i}.mp3`).catch(() => { firstFailed ||= Date.now() - begun; }));
    await pause(20);
  }
  const lastCall = Date.now() - begun;
  await Promise.all(calls);
  assert.ok(firstFailed < lastCall / 2, `first error after ${firstFailed} ms, last call at ${lastCall} ms`);
});

test("a worker killed while loading says how it ended", async () => {
  setMode("killed");
  await assert.rejects(getTranscriberPool().submit("/k.mp3"), /whisper worker exited \(SIGKILL\)/);
});

test("one working worker does the whole queue without new starts of the failing one", async () => {
  setMode("one");
  const pool = getTranscriberPool();
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => pool.submit(`/${i}.mp3`)));
  assert.equal(answers.filter((a) => a.text === "ok").length, 10);
  assert.ok(startCount() <= 3, `started ${startCount()} times`);
});

test("a load failure after the queue has emptied does not hold back the next batch", async () => {
  await pause(1300); // the worker above has left
  setMode("late");
  const pool = getTranscriberPool();
  await Promise.all([pool.submit("/a.mp3"), pool.submit("/b.mp3")]);
  await pause(700); // the second worker has failed by now, the first one still waits
  setMode("ok");
  await Promise.all(Array.from({ length: 6 }, (_, i) => pool.submit(`/${i}.mp3`)));
  assert.equal(startCount(), 1);
});

test("a later call is answered again", async () => {
  await pause(1300); // the worker above has left
  setMode("ok");
  const answer = await getTranscriberPool().submit("/d.mp3");
  assert.equal(answer.text, "ok");
});
