import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { addToolNotes, parseToolNotes } from "../src/tool-notes.js";
import type { KbClient } from "../src/kb-client.js";
import { isHiddenTool, KB_TOOLS, registerAllTools } from "../src/tools/index.js";
import { registerKbTools } from "../src/tools/kb-articles.js";
import { newClient } from "./support.js";

describe("tool notes", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b24-notes-"));
    delete process.env.BITRIX24_TOOL_NOTES_FILE;
    delete process.env.READONLY_MODE;
  });
  afterEach(() => { rmSync(dir, { recursive: true }); });

  // descriptions of all tools as registered with the given notes file, by tool name
  function describeTools(notes?: string): Map<string, string> {
    if (notes !== undefined) {
      process.env.BITRIX24_TOOL_NOTES_FILE = join(dir, "notes.md");
      writeFileSync(process.env.BITRIX24_TOOL_NOTES_FILE, notes);
    }
    const tools = new Map<string, string>();
    const server = { tool: (name: string, description: string) => { tools.set(name, description); } } as unknown as McpServer;
    const check = addToolNotes(server, (name) => isHiddenTool(name, false));
    registerAllTools(server, newClient());
    check();
    return tools;
  }

  it("adds each text to the tools its heading names, in file order, and leaves the others alone", () => {
    const plain = describeTools();
    const noted = describeTools("a comment\n\n## bitrix24_im_message_send, bitrix24_task_comment_add\nRule one.\nLine two.\n\n## bitrix24_im_message_send\nRule two.\n");
    assert.equal(noted.get("bitrix24_im_message_send"), `${plain.get("bitrix24_im_message_send")} Rule one.\nLine two. Rule two.`);
    assert.equal(noted.get("bitrix24_task_comment_add"), `${plain.get("bitrix24_task_comment_add")} Rule one.\nLine two.`);
    assert.deepEqual([...noted.keys()].filter((n) => noted.get(n) !== plain.get(n)), ["bitrix24_task_comment_add", "bitrix24_im_message_send"]);
  });

  it("refuses a tool that does not exist", () => {
    assert.throws(() => describeTools("## bitrix24_im_mesage_send\nRule.\n"), /does not have: bitrix24_im_mesage_send/);
  });

  it("accepts notes for tools the session hides, and only for those", () => {
    process.env.READONLY_MODE = "1";
    assert.equal(describeTools("## bitrix24_im_message_send, kb_article_get\nRule.\n").has("bitrix24_im_message_send"), false);
    assert.throws(() => describeTools("## bitrix24_task_lst\nRule.\n"), /bitrix24_task_lst/);
    assert.throws(() => describeTools("## kb_artcle_get\nRule.\n"), /kb_artcle_get/);
  });

  it("knows every Knowledge Base tool by name", () => {
    const names: string[] = [];
    registerKbTools({ tool: (name: string) => { names.push(name); } } as unknown as McpServer, {} as KbClient);
    assert.deepEqual(new Set(names), KB_TOOLS);
  });

  it("reads a byte order mark, any space after the marks and a subheading inside a text", () => {
    assert.deepEqual([...parseToolNotes("\uFEFF## bitrix24_task_get\nOne.\n##\tbitrix24_task_list\nTwo.\n### See bitrix24_task_get first\nThree.\n##kb_gpt_ask\nFour.")],
      [["bitrix24_task_get", "One."], ["bitrix24_task_list", "Two.\n### See bitrix24_task_get first\nThree."], ["kb_gpt_ask", "Four."]]);
  });

  it("refuses a heading whose text would be lost or reach another tool", () => {
    for (const heading of ["# bitrix24_task_list", "### bitrix24_task_list", " ## bitrix24_task_list", "\u00a0## bitrix24_task_list", "### `bitrix24_task_list`", "### **Bitrix24_task_list**"]) {
      assert.throws(() => parseToolNotes(`## bitrix24_task_get\nOne.\n${heading}\nTwo.`), /as a "## tool_name" heading/, heading);
      assert.throws(() => parseToolNotes(`${heading}\nTwo.\n## bitrix24_task_get\nOne.`), /as a "## tool_name" heading/, heading);
    }
    for (const heading of ["## ,", "##"]) {
      assert.throws(() => parseToolNotes(`## bitrix24_task_get\nOne.\n${heading}\nTwo.`), /names no tool/, heading);
    }
    for (const heading of ["##`bitrix24_task_list`", "##bitrx24_task_list"]) {
      assert.throws(() => describeTools(`## bitrix24_task_get\nOne.\n${heading}\nTwo.`), /does not have/, heading);
    }
  });

  it("refuses a missing file and a file without usable notes", () => {
    process.env.BITRIX24_TOOL_NOTES_FILE = join(dir, "absent.md");
    assert.throws(() => describeTools(), /ENOENT/);
    assert.throws(() => parseToolNotes("only a comment"), /no "## tool_name" heading/);
    assert.throws(() => parseToolNotes("## bitrix24_task_list\n\n## bitrix24_task_get\nRule."), /no text under "## bitrix24_task_list"/);
  });

  // a client of the server started as an agent starts it, with the given notes file
  async function start(notes: string): Promise<Client> {
    const file = join(dir, "notes.md");
    writeFileSync(file, notes);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))],
      env: { PATH: process.env.PATH ?? "", BITRIX24_WEBHOOK_URL: "https://portal.example/rest/1/token/", BITRIX24_TOOL_NOTES_FILE: file },
      stderr: "ignore",
    }));
    return client;
  }

  it("reaches the agent, a tool of the last module included, and a wrong name stops the server", async () => {
    const client = await start("## bitrix24_task_get, bitrix24_crm_mail_watch_subscribe\nRule.\n");
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.filter((t) => t.description?.endsWith(" Rule.")).map((t) => t.name), ["bitrix24_task_get", "bitrix24_crm_mail_watch_subscribe"]);
    } finally {
      await client.close();
    }
    // a server that starts after all is closed, or it would keep the test run open
    await assert.rejects(start("## bitrix24_task_gte\nRule.\n").then((c) => c.close()), /Connection closed/);
  });
});
