import { test } from "node:test";
import assert from "node:assert/strict";
import { registerImChatTools } from "../src/tools/im-chat.js";
import { registerTaskCommentTools } from "../src/tools/task-comments.js";
import { captureTools, newClient, stubFetch, textOf } from "./support.js";

// Two messages as im.dialog.messages.get answers them: both reactions filed under LIKE.
const LEGACY = {
  messages: [
    { id: 21, author_id: 2, date: "d", text: "второе", params: { LIKE: [3] } },
    { id: 20, author_id: 3, date: "d", text: "первое", params: { LIKE: [2] } },
  ],
  users: [{ id: 2, name: "Мария" }, { id: 3, name: "Пётр" }],
};

function setup(context: (params: Record<string, unknown>) => [number, unknown]) {
  const fx = stubFetch((method, params) => {
    if (method === "im.dialog.messages.get") return [200, { result: structuredClone(LEGACY) }];
    if (method === "im.v2.Chat.Message.getContext") return context(params);
    throw new Error(`unexpected method ${method}`);
  });
  const tool = captureTools(registerImChatTools, newClient())("bitrix24_im_chat_messages");
  return { tool, calls: fx.calls, restore: fx.restore };
}

const reactionsOf = (text: string) => Object.fromEntries((JSON.parse(text) as Array<{ id: number; reactions?: unknown }>).map((m) => [m.id, m.reactions]));

test("chat_messages: reactions carry their real type from one typed lookup", async () => {
  const t = setup(() => [200, { result: {
    messages: [{ id: 20 }, { id: 21 }],
    reactions: [
      { messageId: 20, reactionUsers: { whiteHeavyCheckMark: [2] } },
      { messageId: 21, reactionUsers: { fire: [3], like: [4] } },
    ],
    users: [{ id: 4, name: "Анна" }],
  } }]);
  try {
    const r = await t.tool({ dialogId: "chat5", includeImages: false });
    assert.deepEqual(reactionsOf(textOf(r)), {
      20: { "✅ (whiteHeavyCheckMark)": ["Мария"] },
      21: { "🔥 (fire)": ["Пётр"], "👍 (like)": ["Анна"] },
    });
    const lookups = t.calls.filter((c) => c.method === "im.v2.Chat.Message.getContext");
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].params.id, 21, "centred on the newest reacted message");
    assert.ok(Number(lookups[0].params.range) >= 1, "reaches back to the older reacted message");
  } finally { t.restore(); }
});

test("chat_messages: a failed typed lookup shows the reactions as of unknown type, never as LIKE", async () => {
  const t = setup(() => [500, { error: "INTERNAL", error_description: "down" }]);
  try {
    const r = await t.tool({ dialogId: "chat5", includeImages: false });
    assert.equal(r.isError, undefined);
    assert.deepEqual(reactionsOf(textOf(r)), { 20: { "type unknown": ["Мария"] }, 21: { "type unknown": ["Пётр"] } });
  } finally { t.restore(); }
});

test("task_comment_list: task chat messages carry typed reactions", async () => {
  const fx = stubFetch((method) => {
    if (method === "tasks.task.get") return [200, { result: { task: { id: "7", chatId: 5 } } }];
    if (method === "im.dialog.messages.get") return [200, { result: structuredClone(LEGACY) }];
    if (method === "im.v2.Chat.Message.getContext") {
      return [200, { result: { messages: [{ id: 20 }, { id: 21 }], reactions: [{ messageId: 20, reactionUsers: { whiteHeavyCheckMark: [2] } }], users: [] } }];
    }
    throw new Error(`unexpected method ${method}`);
  });
  try {
    const tool = captureTools(registerTaskCommentTools, newClient())("bitrix24_task_comment_list");
    const r = await tool({ taskId: "7" });
    // 21 has a legacy mark but no typed reaction in the answer: it is not passed off as any type
    assert.deepEqual(reactionsOf(textOf(r)), { 20: { "✅ (whiteHeavyCheckMark)": ["Мария"] }, 21: { "type unknown": ["Пётр"] } });
  } finally { fx.restore(); }
});

test("chat_messages: a reaction whose users Bitrix lists only in part reads as of unknown type", async () => {
  const t = setup(() => [200, { result: {
    messages: [{ id: 20 }, { id: 21 }],
    reactions: [
      { messageId: 20, reactionCounters: { whiteHeavyCheckMark: 1 }, reactionUsers: { whiteHeavyCheckMark: [2] } },
      { messageId: 21, reactionCounters: { like: 7 }, reactionUsers: { like: [3, 4, 5, 6, 7] } },
    ],
    users: [],
  } }]);
  try {
    const r = await t.tool({ dialogId: "chat5", includeImages: false });
    assert.deepEqual(reactionsOf(textOf(r)), { 20: { "✅ (whiteHeavyCheckMark)": ["Мария"] }, 21: { "type unknown": ["Пётр"] } });
  } finally { t.restore(); }
});
