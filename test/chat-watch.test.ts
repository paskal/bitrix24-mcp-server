import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatWatcher, webhookOwnerId } from "../src/chat-watch.js";
import { newClient, stubFetch, WEBHOOK } from "./support.js";

const OWNER = "1";

// reactions: code -> user ids, as the typed lookup reports them; the legacy read files them all under LIKE
interface Msg { id: number; author_id: number; text: string; date?: string; params?: Record<string, unknown>; reactions?: Record<string, number[]> }

// A message as im.dialog.messages.get answers it: every reaction's users under LIKE, whatever the type,
// and none on a deleted message, whose reactions getContext still lists.
function legacy(m: Msg): Omit<Msg, "reactions"> {
  const { reactions, ...rest } = m;
  const users = m.params?.IS_DELETED === "Y" ? [] : [...new Set(Object.values(reactions ?? {}).flat())];
  return users.length ? { ...rest, params: { ...rest.params, LIKE: users } } : rest;
}

// A fake dialog: im.dialog.messages.get honours FIRST_ID (newer than), LAST_ID (older than) and LIMIT.
// With neither, and more unread messages than LIMIT, it answers like Bitrix: from the first unread
// message plus one before it, so the newest message is missing from the response.
function setup(history: Msg[], unread = 0) {
  const chat = [...history];
  const events: Array<{ content: string; meta: Record<string, string> }> = [];
  // runs once, right after the next im.dialog.messages.get answers: a change landing between two reads
  let afterRead: (() => void) | null = null;
  // the typed reaction lookup: how often it was called, and whether it fails
  let contextCalls = 0;
  let contextDown = false;
  let cap = Infinity;
  const fx = stubFetch((method, params) => {
    if (method === "im.dialog.get") return [200, { result: { name: /^\d+$/.test(String(params.DIALOG_ID)) ? "" : "Объект Лесной" } }];
    if (method === "im.user.get" && String(params.ID) === "2") return [200, { result: { id: 2, name: "Мария" } }];
    if (method === "im.v2.Chat.Message.getContext") {
      contextCalls++;
      if (contextDown) return [500, { error: "INTERNAL", error_description: "down" }];
      const byId = [...chat].sort((a, b) => a.id - b.id);
      const at = byId.findIndex((m) => m.id === Number(params.id));
      const around = byId.slice(Math.max(0, at - Number(params.range)), at + Number(params.range) + 1);
      return [200, { result: {
        messages: around.map((m) => ({ id: m.id })),
        // like Bitrix past its display cap: the counters are full, the user lists cut to `cap`
        reactions: around.filter((m) => Object.keys(m.reactions ?? {}).length).map((m) => ({
          messageId: m.id,
          reactionCounters: Object.fromEntries(Object.entries(m.reactions ?? {}).map(([code, ids]) => [code, ids.length])),
          reactionUsers: Object.fromEntries(Object.entries(m.reactions ?? {}).map(([code, ids]) => [code, ids.slice(0, cap)])),
        })),
        users: [],
      } }];
    }
    if (method === "im.dialog.messages.get") {
      const hook = afterRead;
      afterRead = null;
      const answer = read(params);
      hook?.();
      return answer;
    }
    throw new Error(`unexpected method ${method}`);
  });
  function read(params: Record<string, unknown>): [number, unknown] {
    {
      const limit = Number(params.LIMIT ?? 20);
      const byId = [...chat].sort((a, b) => a.id - b.id);
      let msgs: Msg[];
      if (params.FIRST_ID !== undefined) msgs = byId.filter((m) => m.id > Number(params.FIRST_ID)).slice(0, limit);
      else if (params.LAST_ID !== undefined) msgs = byId.filter((m) => m.id < Number(params.LAST_ID)).slice(-limit);
      else if (unread > limit) msgs = byId.slice(-unread - 1, -unread + 1);
      else msgs = byId.slice(-limit);
      // a deep copy, so a later change to the chat does not reach into an answer already given
      return [200, { result: { messages: structuredClone(msgs.map(legacy)), users: [{ id: 2, name: "Мария" }, { id: 1, name: "Owner" }] } }];
    }
  }
  const notices: Array<{ content: string; meta: Record<string, string> }> = [];
  const watcher = new ChatWatcher(newClient(), async (content, meta) => {
    (meta.event === "subscribed" ? notices : events).push({ content, meta });
  }, OWNER, 3_600_000);
  return {
    chat, events, notices, watcher,
    afterNextRead: (fn: () => void) => { afterRead = fn; },
    contextCalls: () => contextCalls,
    setContextDown: (down: boolean) => { contextDown = down; },
    setCap: (n: number) => { cap = n; },
    done: () => { watcher.stop(); fx.restore(); },
  };
}

test("webhookOwnerId takes the user id from the webhook path", () => {
  assert.equal(webhookOwnerId(WEBHOOK), "1");
  assert.equal(webhookOwnerId("https://x.bitrix24.ru/rest/42/abc/"), "42");
  assert.equal(webhookOwnerId("https://x.bitrix24.ru/other/"), null);
});

test("subscribing does not replay history and sends one confirmation event", async () => {
  const { events, notices, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }, { id: 11, author_id: 2, text: "older still unread" }]);
  try {
    const sub = await watcher.subscribe("chat5");
    assert.equal(sub.lastId, 11);
    assert.equal(sub.title, "Объект Лесной");
    assert.deepEqual(notices.map((n) => n.meta), [{ event: "subscribed", dialog_id: "chat5", chat_title: "Объект Лесной" }]);
    await watcher.subscribe("chat5");
    assert.equal(notices.length, 1, "subscribing again sends no second confirmation");
    await watcher.poll();
    assert.equal(events.length, 0);
  } finally { done(); }
});

test("subscribing with an unread backlog starts after the newest message, not the first unread", async () => {
  const history = [10, 11, 12, 13, 14].map((id) => ({ id, author_id: 2, text: `m${id}` }));
  const { events, watcher, done } = setup(history, 3);
  try {
    assert.equal((await watcher.subscribe("chat5")).lastId, 14);
    await watcher.poll();
    assert.equal(events.length, 0);
  } finally { done(); }
});

test("a concurrent subscribe for the same dialog keeps the cursor a poll is advancing", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    const first = watcher.subscribe("chat5");
    const second = watcher.subscribe("chat5");
    await first;
    chat.push({ id: 11, author_id: 2, text: "new" });
    // the poll captures the first subscription while the second subscribe is still in flight
    const polled = watcher.poll();
    await Promise.all([second, polled]);
    await watcher.poll();
    assert.equal(events.length, 1, "the message is delivered once");
  } finally { done(); }
});

test("a new message arrives as one event for its dialog, in order, with markup stripped", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 12, author_id: 2, text: "[B]второе[/B]", params: { FILE_ID: [7] } });
    chat.push({ id: 11, author_id: 2, text: "первое" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].meta, { event: "messages", dialog_id: "chat5", chat_title: "Объект Лесной", first_message_id: "11", last_message_id: "12" });
    assert.match(events[0].content, /^#11 Мария, : первое\n#12 Мария, : второе \[1 file\(s\)\]$/);
    await watcher.poll();
    assert.equal(events.length, 1, "the same messages are not delivered twice");
  } finally { done(); }
});

test("the webhook owner's own messages are skipped but still advance the cursor", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 11, author_id: 1, text: "my own reply" });
    await watcher.poll();
    assert.equal(events.length, 0);
    assert.equal(watcher.list()[0].lastId, 11);
    chat.push({ id: 12, author_id: 2, text: "answer" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.equal(events[0].meta.first_message_id, "12");
  } finally { done(); }
});

test("an unsubscribed dialog is no longer polled", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    assert.equal(watcher.unsubscribe("chat5"), true);
    chat.push({ id: 11, author_id: 2, text: "new" });
    await watcher.poll();
    assert.equal(events.length, 0);
    assert.deepEqual(watcher.list(), []);
  } finally { done(); }
});

const changes = (events: Array<{ content: string; meta: Record<string, string> }>) => events.filter((e) => e.meta.event === "changes");

test("another person's reaction on the owner's message is reported; one already there at subscribe is not", async () => {
  const { chat, events, watcher, done } = setup([
    { id: 10, author_id: 1, text: "готово?", reactions: { like: [2] } },
    { id: 11, author_id: 1, text: "Исправили счётчик" },
  ]);
  try {
    await watcher.subscribe("chat5");
    await watcher.poll();
    assert.equal(events.length, 0, "a reaction present at subscribe is history");
    chat[1].reactions = { whiteHeavyCheckMark: [2] };
    await watcher.poll();
    const got = changes(events);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].meta, { event: "changes", dialog_id: "chat5", chat_title: "Объект Лесной", message_ids: "11" });
    assert.equal(got[0].content, "Мария added ✅ (whiteHeavyCheckMark) on #11 (your message): Исправили счётчик");
    await watcher.poll();
    assert.equal(changes(events).length, 1, "the same reaction is not reported twice");
    chat[1].reactions = {};
    await watcher.poll();
    assert.equal(changes(events)[1].content, "Мария removed ✅ (whiteHeavyCheckMark) on #11 (your message): Исправили счётчик");
  } finally { done(); }
});

test("the owner's own reactions and edits are skipped", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "вопрос" }, { id: 11, author_id: 1, text: "ответ" }]);
  try {
    await watcher.subscribe("chat5");
    chat[0].reactions = { like: [1] };
    chat[1].text = "ответ, исправленный";
    chat[1].params = { IS_EDITED: "Y" };
    await watcher.poll();
    assert.equal(events.length, 0);
  } finally { done(); }
});

test("an edit and a deletion by another person are reported with the text", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "цена 100" }, { id: 11, author_id: 2, text: "лишнее" }]);
  try {
    await watcher.subscribe("chat5");
    chat[0].text = "цена 120";
    chat[0].params = { IS_EDITED: "Y" };
    chat[1].text = "Это сообщение было удалено.";
    chat[1].params = { IS_DELETED: "Y" };
    await watcher.poll();
    const got = changes(events);
    assert.equal(got.length, 1);
    assert.equal(got[0].meta.message_ids, "10,11");
    assert.equal(got[0].content, "Мария edited #10, now: цена 120\nМария deleted #11, which read: лишнее");
  } finally { done(); }
});

test("a new message arrives once as a message, and only its reactions as a change", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 11, author_id: 2, text: "новое", reactions: { fire: [3] } });
    await watcher.poll();
    assert.deepEqual(events.map((e) => e.meta.event), ["messages", "changes"]);
    assert.match(changes(events)[0].content, /^user 3 added 🔥 \(fire\) on #11 \(Мария's message\): новое$/);
    chat[1].text = "новое!";
    await watcher.poll();
    assert.equal(changes(events).length, 2, "a later edit of the new message is a change");
  } finally { done(); }
});

test("an edit right after a message is delivered is reported, not lost", async () => {
  const { chat, events, watcher, afterNextRead, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 11, author_id: 2, text: "цена 100" });
    afterNextRead(() => { chat[1].text = "цена 120"; chat[1].params = { IS_EDITED: "Y" }; });
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(events.map((e) => [e.meta.event, e.content]), [
      ["messages", "#11 Мария, : цена 100"],
      ["changes", "Мария edited #11, now: цена 120"],
    ]);
  } finally { done(); }
});

test("a message posted and then edited between polls arrives once, with its latest text", async () => {
  const { chat, events, watcher, afterNextRead, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    afterNextRead(() => { chat.push({ id: 11, author_id: 2, text: "цена 100" }); });
    await watcher.poll();
    chat[1].text = "цена 120";
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(events.map((e) => [e.meta.event, e.content]), [["messages", "#11 Мария, : цена 120"]]);
  } finally { done(); }
});

test("a message removed outright is reported, and the older one sliding into view is not", async () => {
  const history = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, author_id: 2, text: `m${i + 1}`, reactions: i === 0 ? { like: [3] } : undefined }));
  const { chat, events, watcher, done } = setup(history);
  try {
    await watcher.subscribe("chat5");
    chat.splice(chat.findIndex((m) => m.id === 30), 1);
    await watcher.poll();
    assert.deepEqual(events.map((e) => [e.meta.event, e.content]), [["changes", "Мария's message #30 was removed, which read: m30"]]);
  } finally { done(); }
});

test("a deletion that clears reactions reports the deletion alone", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "вопрос", reactions: { like: [3] } }]);
  try {
    await watcher.subscribe("chat5");
    chat[0].text = "Это сообщение было удалено.";
    chat[0].params = { IS_DELETED: "Y" };
    chat[0].reactions = {};
    await watcher.poll();
    assert.deepEqual(events.map((e) => e.content), ["Мария deleted #10, which read: вопрос"]);
  } finally { done(); }
});

for (const [label, deletedAtSubscribe] of [["deleted while watched", false], ["already deleted at subscribe", true]] as const) test(`the reactions of a message ${label} are not reported as the typed lookup fails and recovers`, async () => {
  const { chat, events, watcher, setContextDown, done } = setup([
    { id: 10, author_id: 2, text: "вопрос", reactions: { like: [3] } },
    { id: 11, author_id: 1, text: "ответ", reactions: { like: [2] } },
  ]);
  const remove = () => {
    chat[0].text = "Это сообщение было удалено.";
    chat[0].params = { IS_DELETED: "Y" };
  };
  try {
    if (deletedAtSubscribe) remove();
    await watcher.subscribe("chat5");
    remove();
    await watcher.poll();
    for (const down of [true, false]) {
      setContextDown(down);
      await watcher.poll();
    }
    assert.deepEqual(events.map((e) => e.content), deletedAtSubscribe ? [] : ["Мария deleted #10, which read: вопрос"]);
  } finally { done(); }
});

test("a message posted, reacted to and deleted between polls reports no reactions", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 1, text: "ответ", reactions: { like: [2] } }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 11, author_id: 2, text: "Это сообщение было удалено.", params: { IS_DELETED: "Y" }, reactions: { like: [3] } });
    await watcher.poll();
    assert.deepEqual(events.map((e) => [e.meta.event, e.content]), [["messages", "#11 Мария, : Это сообщение было удалено."]]);
  } finally { done(); }
});

test("a deleted message that later leaves the chat is not reported again", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 2, text: "первое" }, { id: 11, author_id: 2, text: "лишнее" }]);
  try {
    await watcher.subscribe("chat5");
    chat[1].text = "Это сообщение было удалено.";
    chat[1].params = { IS_DELETED: "Y" };
    await watcher.poll();
    chat.splice(1, 1);
    await watcher.poll();
    assert.deepEqual(events.map((e) => e.content), ["Мария deleted #11, which read: лишнее"]);
  } finally { done(); }
});

for (const [label, history] of [["after an existing message", [{ id: 1, author_id: 2, text: "old" }]], ["into a chat empty at subscribe", []]] as const) test(`a burst larger than one read ${label} is delivered oldest first across polls, with nothing replayed`, async () => {
  const { chat, events, watcher, done } = setup([...history]);
  try {
    await watcher.subscribe("chat5");
    for (let id = history.length ? 2 : 1; id <= 61; id++) chat.push({ id, author_id: 2, text: `m${id}` });
    await watcher.poll();
    await watcher.poll();
    await watcher.poll();
    const delivered = events.filter((e) => e.meta.event === "messages").flatMap((e) => [...e.content.matchAll(/^#(\d+)/gm)].map((x) => Number(x[1])));
    assert.deepEqual(delivered, Array.from({ length: history.length ? 60 : 61 }, (_, i) => i + (history.length ? 2 : 1)));
    assert.match(events[0].content, /more messages follow/);
    assert.equal(changes(events).length, 0);
  } finally { done(); }
});

test("a 1-on-1 dialog is titled with the other user's name, not their id", async () => {
  const { watcher, notices, done } = setup([{ id: 10, author_id: 2, text: "привет" }]);
  try {
    const sub = await watcher.subscribe("2");
    assert.equal(sub.title, "Мария");
    assert.deepEqual(notices.map((n) => n.meta), [{ event: "subscribed", dialog_id: "2", chat_title: "Мария" }]);
    assert.match(notices[0].content, /^Subscribed to «Мария»/);
  } finally {
    done();
  }
});

test("a second reaction type from the same person is reported with its type, though the legacy read does not change", async () => {
  const { chat, events, watcher, done } = setup([{ id: 10, author_id: 1, text: "сделаете?", reactions: { eyes: [2] } }]);
  try {
    await watcher.subscribe("chat5");
    chat[0].reactions = { eyes: [2], whiteHeavyCheckMark: [2] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["Мария added ✅ (whiteHeavyCheckMark) on #10 (your message): сделаете?"]);
  } finally { done(); }
});

test("a window without reactions makes no typed lookup", async () => {
  const { chat, watcher, contextCalls, done } = setup([{ id: 10, author_id: 2, text: "без реакций" }]);
  try {
    await watcher.subscribe("chat5");
    chat.push({ id: 11, author_id: 2, text: "тоже" });
    await watcher.poll();
    assert.equal(contextCalls(), 0);
  } finally { done(); }
});

test("while the typed lookup fails, a new reaction is reported once without a type", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "готово?" }, { id: 11, author_id: 1, text: "проверьте" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { fire: [2] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["Мария added a reaction of unknown type on #11 (your message): проверьте"]);
    setContextDown(false);
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content).slice(1), ["Мария reacted with 🔥 (fire) on #11 (your message): проверьте"],
      "the recovered lookup names the type once");
  } finally { done(); }
});

test("a quiet outage keeps the typed state, so a reaction added after it is reported with its type", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "сделаете?", reactions: { eyes: [2] } }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    await watcher.poll();
    setContextDown(false);
    chat[0].reactions = { eyes: [2], whiteHeavyCheckMark: [2] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["Мария added ✅ (whiteHeavyCheckMark) on #10 (your message): сделаете?"]);
  } finally { done(); }
});

test("subscribing while the lookup fails still reports a later reaction on a message that had none", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([
    { id: 10, author_id: 1, text: "готово?", reactions: { like: [2] } },
    { id: 11, author_id: 1, text: "проверьте" },
  ]);
  try {
    setContextDown(true);
    await watcher.subscribe("chat5");
    setContextDown(false);
    // the reaction lands before the first poll that can read types
    chat[1].reactions = { whiteHeavyCheckMark: [2] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["Мария added ✅ (whiteHeavyCheckMark) on #11 (your message): проверьте"]);
  } finally { done(); }
});

test("a message delivered while the lookup fails reports its reactions without a type, then names it once", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 2, text: "old" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat.push({ id: 11, author_id: 2, text: "новое", reactions: { fire: [3] } });
    await watcher.poll();
    assert.deepEqual(events.map((e) => e.meta.event), ["messages", "changes"]);
    assert.equal(changes(events)[0].content, "user 3 added a reaction of unknown type on #11 (Мария's message): новое");
    setContextDown(false);
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content).slice(1), ["user 3 reacted with 🔥 (fire) on #11 (Мария's message): новое"]);
  } finally { done(); }
});

test("a deletion during an outage is reported once, with no reaction removal after recovery", async () => {
  // a second reacted message keeps the window's lookup running, so the outage is felt
  const { chat, events, watcher, setContextDown, done } = setup([
    { id: 10, author_id: 2, text: "вопрос", reactions: { like: [3] } },
    { id: 11, author_id: 1, text: "ответ", reactions: { like: [2] } },
  ]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[0].text = "Это сообщение было удалено.";
    chat[0].params = { IS_DELETED: "Y" };
    chat[0].reactions = {};
    await watcher.poll();
    setContextDown(false);
    await watcher.poll();
    assert.deepEqual(events.map((e) => e.content), ["Мария deleted #10, which read: вопрос"]);
  } finally { done(); }
});

test("a reaction added by someone else as the lookup recovers is reported, after one reported without a type", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "готово?", reactions: { like: [3] } }, { id: 11, author_id: 1, text: "проверьте" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { fire: [2] };
    await watcher.poll();
    setContextDown(false);
    chat[1].reactions = { fire: [2], like: [3] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), [
      "Мария added a reaction of unknown type on #11 (your message): проверьте",
      "Мария reacted with 🔥 (fire) on #11 (your message): проверьте\nuser 3 added 👍 (like) on #11 (your message): проверьте",
    ]);
  } finally { done(); }
});

test("a reaction added and taken back during an outage reports both", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "готово?", reactions: { like: [3] } }, { id: 11, author_id: 1, text: "проверьте" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { fire: [2] };
    await watcher.poll();
    chat[1].reactions = {};
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), [
      "Мария added a reaction of unknown type on #11 (your message): проверьте",
      "Мария removed their reactions on #11 (your message): проверьте",
    ]);
  } finally { done(); }
});

test("after subscribing during an outage, a new person's reaction on an already reacted message is reported", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "готово?", reactions: { like: [2] } }]);
  try {
    setContextDown(true);
    await watcher.subscribe("chat5");
    setContextDown(false);
    chat[0].reactions = { like: [2], whiteHeavyCheckMark: [3] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["user 3 added ✅ (whiteHeavyCheckMark) on #10 (your message): готово?"]);
  } finally { done(); }
});

test("the owner's reaction during an outage does not erase another person's known reactions", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "сделаете?", reactions: { eyes: [2] } }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[0].reactions = { eyes: [2], like: [1] };
    await watcher.poll();
    setContextDown(false);
    chat[0].reactions = { eyes: [2], like: [1], whiteHeavyCheckMark: [2] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["Мария added ✅ (whiteHeavyCheckMark) on #10 (your message): сделаете?"]);
  } finally { done(); }
});

test("past Bitrix's user cap the types are unknown, but who left is still reported", async () => {
  const { chat, events, watcher, setCap, done } = setup([{ id: 10, author_id: 1, text: "объявление", reactions: { like: [2, 3, 4] } }]);
  try {
    setCap(2);
    await watcher.subscribe("chat5");
    chat[0].reactions = { like: [2, 4] };
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["user 3 removed their reactions on #10 (your message): объявление"]);
  } finally { done(); }
});

test("a reaction seen with its type is not reported again when the next lookup fails", async () => {
  const { chat, events, watcher, setContextDown, afterNextRead, done } = setup([{ id: 10, author_id: 1, text: "готово?", reactions: { like: [2] } }]);
  try {
    await watcher.subscribe("chat5");
    // lands between the legacy read and the typed lookup of the same poll
    afterNextRead(() => { chat[0].reactions = { like: [2], fire: [3] }; });
    await watcher.poll();
    setContextDown(true);
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), ["user 3 added 🔥 (fire) on #10 (your message): готово?"]);
  } finally { done(); }
});

test("a second reaction added while the first one's type was unknown is reported once the types are known", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 10, author_id: 1, text: "готово?", reactions: { like: [3] } }, { id: 11, author_id: 1, text: "сделаете?" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { eyes: [2] };
    await watcher.poll();
    chat[1].reactions = { eyes: [2], whiteHeavyCheckMark: [2] };
    await watcher.poll();
    setContextDown(false);
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), [
      "Мария added a reaction of unknown type on #11 (your message): сделаете?",
      "Мария reacted with 👀 (eyes), ✅ (whiteHeavyCheckMark) on #11 (your message): сделаете?",
    ]);
  } finally { done(); }
});

test("a type named after an edit points at the text the reaction was made on", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 9, author_id: 1, text: "раньше", reactions: { like: [3] } }, { id: 10, author_id: 1, text: "Согласовать 100?" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { like: [2] };
    await watcher.poll();
    chat[1].text = "Согласовать 200?";
    await watcher.poll();
    setContextDown(false);
    await watcher.poll();
    assert.deepEqual(changes(events).map((e) => e.content), [
      "Мария added a reaction of unknown type on #10 (your message): Согласовать 100?",
      "Мария now has 👍 (like) on #10 (your message), edited since their first reaction; it read: Согласовать 100?; now: Согласовать 200?",
    ]);
  } finally { done(); }
});

test("after an edit, a reaction added later is not tied to the old wording", async () => {
  const { chat, events, watcher, setContextDown, done } = setup([{ id: 9, author_id: 1, text: "раньше", reactions: { like: [3] } }, { id: 10, author_id: 1, text: "Согласовать 100?" }]);
  try {
    await watcher.subscribe("chat5");
    setContextDown(true);
    chat[1].reactions = { eyes: [2] };
    await watcher.poll();
    chat[1].text = "Согласовать 200?";
    chat[1].reactions = { eyes: [2], like: [2] };
    await watcher.poll();
    setContextDown(false);
    await watcher.poll();
    const last = changes(events).map((e) => e.content).at(-1) ?? "";
    assert.equal(last, "Мария now has 👀 (eyes), 👍 (like) on #10 (your message), edited since their first reaction; it read: Согласовать 100?; now: Согласовать 200?");
    assert.doesNotMatch(last, /before it was edited/);
  } finally { done(); }
});
