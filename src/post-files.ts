import { access, constants, stat } from "node:fs/promises";
import path from "node:path";
import { textResult } from "./types.js";

export interface PostedFiles<T> {
  posted: T[];
  failed?: { file: string; error: string };
  notTried?: string[];
}

// Post files one message each. A missing or unreadable file stops the run before anything is posted. A failure on
// a later file keeps the messages already in the chat, so that a repeat can leave those files out.
export async function postFiles<T>(filePaths: string[], post: (filePath: string) => Promise<T>): Promise<PostedFiles<T>> {
  for (const filePath of filePaths) {
    const absPath = path.resolve(filePath); // as the upload reads it
    await access(absPath, constants.R_OK);
    if (!(await stat(absPath)).isFile()) throw new Error(`Not a file: ${absPath}`);
  }
  const posted: T[] = [];
  for (const [index, filePath] of filePaths.entries()) {
    try {
      posted.push(await post(filePath));
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return { posted, failed: { file: filePath, error }, notTried: filePaths.slice(index + 1) };
    }
  }
  return { posted };
}

// The tool answer when a file failed: an error that still names what was posted.
export function partialPostResult(result: PostedFiles<unknown>) {
  const note = "Files in `posted` are already in the chat: repeat the call only with the failed and the not tried ones. " +
    "Read the chat first: the failed file may have arrived although its answer was lost.";
  return { ...textResult({ ok: false, ...result, note }), isError: true as const };
}
