import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { registerTaskTools } from "../src/tools/tasks.js";
import { captureTools, newClient, stubFetch, textOf } from "./support.js";

describe("upload folder of a task file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b24-folder-"));
    writeFileSync(join(dir, "a.txt"), "a");
    delete process.env.BITRIX24_UPLOAD_FOLDER_ID;
  });
  afterEach(() => { rmSync(dir, { recursive: true }); });

  // the folder the tool's upload request names, or its error text when it made no such request
  async function folderOf(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const file = join(dir, "a.txt");
    const stub = stubFetch((method) => method === "tasks.task.get"
      ? [200, { result: { task: { id: "5", chatId: 7 } } }]
      : [400, { error: "STOP", error_description: "no upload in this test" }]);
    try {
      const r = await captureTools(registerTaskTools, newClient())(tool)({ taskId: "5", filePath: file, filePaths: [file], message: "m", ...args });
      return stub.calls.find((c) => c.method === "disk.folder.uploadfile")?.params.id ?? textOf(r);
    } finally {
      stub.restore();
    }
  }

  for (const tool of ["bitrix24_task_attach_file", "bitrix24_task_post_image"]) {
    it(`${tool}: the call's folder, else the configured one, else an error`, async () => {
      assert.match(String(await folderOf(tool, {})), /folderId is required.*BITRIX24_UPLOAD_FOLDER_ID/);
      process.env.BITRIX24_UPLOAD_FOLDER_ID = "31";
      assert.equal(await folderOf(tool, {}), 31);
      assert.equal(await folderOf(tool, { folderId: 32 }), 32);
    });
  }

  it("refuses a default that is not a folder number", () => {
    for (const value of ["shared", "0", "12.5", "12 "]) {
      process.env.BITRIX24_UPLOAD_FOLDER_ID = value;
      assert.throws(() => captureTools(registerTaskTools, newClient()), /is not the number of a disk folder/, value);
    }
  });
});
