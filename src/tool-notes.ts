import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Parse a notes file: each "## tool_a, tool_b" heading opens a text for the tools it names. A tool named by
// several headings gets their texts in file order; anything before the first heading is a comment. A line
// that looks like a tool heading but is not one is an error: its text would end up in the wrong place.
export function parseToolNotes(source: string): Map<string, string> {
  const notes = new Map<string, string>();
  const [comment = "", ...sections] = source.replace(/^\uFEFF/, "").split(/^##(?!#)/m);
  const stray = [comment, ...sections.map((s) => s.replace(/^.*/, ""))].join("\n").match(/^\s*#+[^\p{L}\p{N}\n]*(bitrix24_|kb_).*$/imu);
  if (stray) throw new Error(`tool notes: write "${stray[0].trim()}" as a "## tool_name" heading`);
  for (const section of sections) {
    const [heading = "", ...rest] = section.split("\n");
    const names = heading.split(",").map((n) => n.trim()).filter(Boolean);
    const text = rest.join("\n").trim();
    if (!names.length) throw new Error("tool notes: a ## heading names no tool");
    if (!text) throw new Error(`tool notes: no text under "## ${heading.trim()}"`);
    for (const name of names) {
      const earlier = notes.get(name);
      notes.set(name, earlier ? `${earlier} ${text}` : text);
    }
  }
  if (!notes.size) throw new Error('tool notes: the file has no "## tool_name" heading');
  return notes;
}

// Append the notes of BITRIX24_TOOL_NOTES_FILE to the descriptions of the tools registered from now on.
// Call the returned function once every tool is registered: it throws when a note names a tool that is
// not there, since a rule that silently reaches nobody is worse than a server that does not start.
export function addToolNotes(server: McpServer, isHidden: (name: string) => boolean): () => void {
  const file = process.env.BITRIX24_TOOL_NOTES_FILE;
  if (!file) return () => {};
  const notes = parseToolNotes(readFileSync(file, "utf-8"));
  const unused = new Set(notes.keys());
  const register = server.tool.bind(server) as unknown as (name: string, description: string, ...rest: unknown[]) => unknown;
  (server as unknown as { tool: unknown }).tool = (name: string, description: string, ...rest: unknown[]): unknown => {
    const note = notes.get(name);
    unused.delete(name);
    return register(name, note ? `${description} ${note}` : description, ...rest);
  };
  return () => {
    const unknown = [...unused].filter((name) => !isHidden(name));
    if (unknown.length) throw new Error(`tool notes: ${file} names tools this server does not have: ${unknown.join(", ")}`);
  };
}
