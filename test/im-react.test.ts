import { test } from "node:test";
import assert from "node:assert/strict";
import { registerImChatTools } from "../src/tools/im-chat.js";
import { captureTools, newClient, stubFetch, textOf } from "./support.js";

// Answer every reaction call with the given status and body, recording what was called.
function setup(answer: (method: string) => [number, unknown]) {
  const fx = stubFetch((method) => answer(method));
  const tool = captureTools(registerImChatTools, newClient())("bitrix24_im_message_react");
  return { tool, calls: fx.calls, restore: fx.restore };
}

const OK: [number, unknown] = [200, { result: { result: true } }];
const err = (code: string): [number, unknown] => [400, { error: code, error_description: code }];

test("im_message_react: sets a reaction through the v2 add method", async () => {
  const t = setup(() => OK);
  try {
    const r = await t.tool({ messageId: 101, reaction: "whiteHeavyCheckMark" });
    assert.equal(r.isError, undefined);
    assert.equal(textOf(r), "Set ✅ (whiteHeavyCheckMark)");
    assert.deepEqual(t.calls, [{ method: "im.v2.Chat.Message.Reaction.add", params: { messageId: 101, reaction: "whiteHeavyCheckMark" } }]);
  } finally { t.restore(); }
});

test("im_message_react: remove goes through the v2 delete method", async () => {
  const t = setup(() => OK);
  try {
    const r = await t.tool({ messageId: 101, reaction: "like", remove: true });
    assert.equal(textOf(r), "Removed 👍 (like)");
    assert.equal(t.calls[0].method, "im.v2.Chat.Message.Reaction.delete");
  } finally { t.restore(); }
});

test("im_message_react: a reaction already set is reported, not an error", async () => {
  const t = setup(() => err("REACTION_ALREADY_SET"));
  try {
    const r = await t.tool({ messageId: 101, reaction: "whiteHeavyCheckMark" });
    assert.equal(r.isError, undefined);
    assert.equal(textOf(r), "Already set: ✅ (whiteHeavyCheckMark)");
  } finally { t.restore(); }
});

test("im_message_react: REACTION_NOT_FOUND means 'not set' on remove and 'unknown code' on add", async () => {
  const t = setup(() => err("REACTION_NOT_FOUND"));
  try {
    const removed = await t.tool({ messageId: 101, reaction: "fire", remove: true });
    assert.equal(removed.isError, undefined);
    assert.equal(textOf(removed), "Not set, nothing removed: 🔥 (fire)");
    const mistyped = await t.tool({ messageId: 101, reaction: "checkMark", remove: true });
    assert.equal(mistyped.isError, true, "a mistyped code on remove is not reported as 'not set'");
    assert.match(textOf(mistyped), /«checkMark» is not a known reaction code/);
    const added = await t.tool({ messageId: 101, reaction: "noSuchCode" });
    assert.equal(added.isError, true);
    assert.match(textOf(added), /unknown reaction code «noSuchCode»/);
  } finally { t.restore(); }
});

test("im_message_react: other API errors and a non-true answer are errors", async () => {
  const missing = setup(() => err("MESSAGE_NOT_FOUND"));
  try {
    const r = await missing.tool({ messageId: 101, reaction: "like" });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /MESSAGE_NOT_FOUND/);
  } finally { missing.restore(); }
  const odd = setup(() => [200, { result: { result: false } }]);
  try {
    const r = await odd.tool({ messageId: 101, reaction: "like" });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /unexpected answer/);
  } finally { odd.restore(); }
});
