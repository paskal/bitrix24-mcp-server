import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerImChatTools } from "../src/tools/im-chat.js";
import { registerTaskTools } from "../src/tools/tasks.js";
import { captureTools, newClient, stubFetch, textOf } from "./support.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "post-files-"));
const file = (name: string) => {
  const p = path.join(dir, name);
  writeFileSync(p, name);
  return p;
};
const [ONE, TWO, THREE] = [file("one.txt"), file("two.txt"), file("three.txt")];
const MISSING = path.join(dir, "missing.txt");

// Uploads always work; the n-th message fails for the numbers in `failAt`.
function setup(failAt: number[]) {
  const client = newClient();
  let uploads = 0;
  client.uploadFileToFolder = async (_folder: number, p: string) => ({ diskFileId: 100 + ++uploads, name: path.basename(p) }) as never;
  let messages = 0;
  const post = (field: string): [number, unknown] => {
    messages++;
    return failAt.includes(messages) ? [400, { error: "ERR", error_description: "refused" }] : [200, { result: field ? { [field]: 500 + messages } : 500 + messages }];
  };
  const fx = stubFetch((method) => {
    if (method === "im.disk.folder.get") return [200, { result: { ID: 7 } }];
    if (method === "im.disk.file.commit") return post("MESSAGE_ID");
    if (method === "tasks.task.get") return [200, { result: { task: { id: 1, chatId: 9 } } }];
    if (method === "im.message.add") return post("");
    throw new Error(`unexpected method ${method}`);
  });
  return { client, messages: () => messages, uploads: () => uploads, restore: fx.restore };
}

test("im_post_file: a failure on the second file reports the first message and what was not tried", async () => {
  const t = setup([2]);
  try {
    const r = await captureTools(registerImChatTools, t.client)("bitrix24_im_post_file")({ dialogId: "chat5", filePaths: [ONE, TWO, THREE] });
    const answer = JSON.parse(textOf(r));
    assert.equal(r.isError, true);
    assert.deepEqual(answer.posted, [{ file: ONE, messageId: 501, diskFileId: 101 }]);
    assert.equal(answer.failed.file, TWO);
    assert.match(answer.failed.error, /refused/);
    assert.deepEqual(answer.notTried, [THREE]);
  } finally { t.restore(); }
});

test("im_post_file: nothing is posted when a file is missing", async () => {
  const t = setup([]);
  try {
    const r = await captureTools(registerImChatTools, t.client)("bitrix24_im_post_file")({ dialogId: "chat5", filePaths: [ONE, MISSING] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /missing\.txt/);
    assert.deepEqual([t.uploads(), t.messages()], [0, 0]);
  } finally { t.restore(); }
});

test("im_post_file: a folder in the list stops the run, a path that only reads oddly does not", async () => {
  const t = setup([]);
  try {
    const tool = captureTools(registerImChatTools, t.client)("bitrix24_im_post_file");
    const refused = await tool({ dialogId: "chat5", filePaths: [ONE, dir] });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /Not a file/);
    assert.deepEqual([t.uploads(), t.messages()], [0, 0]);
    const posted = await tool({ dialogId: "chat5", filePaths: [`${dir}/gone/../one.txt`] });
    assert.equal(posted.isError, undefined);
    assert.equal(t.messages(), 1);
  } finally { t.restore(); }
});

test("im_post_file: the answer of a full success is unchanged", async () => {
  const t = setup([]);
  try {
    const r = await captureTools(registerImChatTools, t.client)("bitrix24_im_post_file")({ dialogId: "chat5", filePaths: [ONE, TWO] });
    assert.equal(r.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(r)), {
      posted: 2,
      messages: [{ file: ONE, messageId: 501, diskFileId: 101 }, { file: TWO, messageId: 502, diskFileId: 102 }],
    });
  } finally { t.restore(); }
});

test("task_post_image: a failure on the second image reports the first message", async () => {
  const t = setup([2]);
  try {
    const r = await captureTools(registerTaskTools, t.client)("bitrix24_task_post_image")({ taskId: "1", folderId: 3, message: "x", filePaths: [ONE, TWO] });
    const answer = JSON.parse(textOf(r));
    assert.equal(r.isError, true);
    assert.deepEqual(answer.posted, [{ messageId: 501, diskFileId: 101, name: "one.txt" }]);
    assert.deepEqual([answer.failed.file, answer.notTried], [TWO, []]);
  } finally { t.restore(); }
});
