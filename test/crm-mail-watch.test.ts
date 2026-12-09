import { test } from "node:test";
import assert from "node:assert/strict";
import { CrmMailWatcher, mailText } from "../src/crm-mail-watch.js";
import { registerCrmActivityTools } from "../src/tools/crm-activities.js";
import { captureTools, newClient, stubFetch } from "./support.js";

const TYPE_ID: Record<string, number> = { lead: 1, deal: 2, contact: 3, company: 4 };

interface Mail {
  id: number;
  owner: [number, number];
  bindings: Array<[number, number]>;
  direction: 1 | 2;
  provider?: string;
  start?: string;
  subject: string;
  body?: string;
  from?: string;
  to?: string;
  files?: Array<{ id: number; name: string }>;
}

// A fake CRM: crm.activity.list honours BINDINGS, the primary owner, >ID, ID lists and the ID order; crm.<type>.get
// answers for the owners that exist; disk.file.get runs inside a batch for attachment names.
function setup(mails: Mail[], owners: string[] = ["lead:10", "deal:20"]) {
  const crm = [...mails];
  const events: Array<{ content: string; meta: Record<string, string> }> = [];
  const notices: Array<{ content: string; meta: Record<string, string> }> = [];
  // runs once, right after the next listing above an id answers: a change landing between two page requests
  let afterList: (() => void) | null = null;
  const fx = stubFetch((method, params) => {
    const get = /^crm\.(lead|deal|contact|company)\.get$/.exec(method);
    if (get) {
      if (!owners.includes(`${get[1]}:${String(params.id)}`)) return [400, { error: "", error_description: "Not found" }];
      return [200, { result: { TITLE: `${get[1]} title`, NAME: "Иван", LAST_NAME: "Петров" } }];
    }
    if (method === "batch") {
      const cmd = params.cmd as Record<string, string>;
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cmd)) {
        const id = Number(/id=(\d+)/.exec(v)?.[1]);
        const file = crm.flatMap((m) => m.files ?? []).find((f) => f.id === id);
        if (file) result[k] = { NAME: file.name, SIZE: 100 };
      }
      return [200, { result: { result } }];
    }
    if (method === "crm.activity.list") {
      const f = params.filter as Record<string, unknown>;
      let rows = [...crm];
      if (Array.isArray(f.BINDINGS)) {
        const [b] = f.BINDINGS as Array<{ OWNER_TYPE_ID: number; OWNER_ID: number }>;
        rows = rows.filter((m) => m.bindings.some(([t, o]) => t === b.OWNER_TYPE_ID && o === b.OWNER_ID));
      }
      // the primary owner only, as Bitrix matches OWNER_TYPE_ID and OWNER_ID
      if (f.OWNER_TYPE_ID !== undefined) rows = rows.filter((m) => m.owner[0] === Number(f.OWNER_TYPE_ID) && m.owner[1] === Number(f.OWNER_ID));
      if (f[">ID"] !== undefined) rows = rows.filter((m) => m.id > Number(f[">ID"]));
      if (Array.isArray(f.ID)) rows = rows.filter((m) => (f.ID as number[]).includes(m.id));
      if (f.PROVIDER_ID !== undefined) rows = rows.filter((m) => (m.provider ?? "CRM_EMAIL") === f.PROVIDER_ID);
      // without an order the rows come back as stored, which is not by id
      const order = (params.order as Record<string, string> | undefined)?.ID;
      if (order) rows.sort((a, b) => (order === "DESC" ? b.id - a.id : a.id - b.id));
      const start = Number(params.start ?? 0);
      const page = rows.slice(start, start + 50);
      const full = page.map((m): Record<string, unknown> => ({
        ID: String(m.id),
        OWNER_TYPE_ID: String(m.owner[0]),
        OWNER_ID: String(m.owner[1]),
        PROVIDER_ID: m.provider ?? "CRM_EMAIL",
        DIRECTION: String(m.direction),
        START_TIME: m.start ?? "2026-01-01T10:00:00+03:00",
        CREATED: "2026-01-02T09:00:00+03:00",
        SUBJECT: m.subject,
        DESCRIPTION: m.body ?? "",
        DESCRIPTION_TYPE: "3",
        SETTINGS: { EMAIL_META: { from: m.from ?? "", to: m.to ?? "", cc: "" } },
        FILES: (m.files ?? []).map((x) => ({ id: x.id, url: "https://portal.example/file" })),
      }));
      // only the selected fields come back, as from Bitrix
      const select = params.select as string[] | undefined;
      const result = select ? full.map((r) => Object.fromEntries(select.filter((k) => k in r).map((k) => [k, r[k]]))) : full;
      if (f[">ID"] !== undefined && afterList) {
        const hook = afterList;
        afterList = null;
        hook();
      }
      return [200, { result, total: rows.length, ...(start + 50 < rows.length ? { next: start + 50 } : {}) }];
    }
    throw new Error(`unexpected method ${method}`);
  });
  const watcher = new CrmMailWatcher(newClient(), async (content, meta) => {
    (meta.event === "subscribed" ? notices : events).push({ content, meta });
  }, 3_600_000);
  return {
    crm, events, notices, calls: fx.calls, watcher,
    afterNextList: (fn: () => void) => { afterList = fn; },
    done: () => { watcher.stop(); fx.restore(); },
  };
}

const lead: [number, number] = [TYPE_ID.lead, 10];
const deal: [number, number] = [TYPE_ID.deal, 20];

test("subscribing replays no history and sends one confirmation event", async () => {
  const { events, notices, watcher, done } = setup([{ id: 100, owner: deal, bindings: [deal], direction: 1, subject: "old" }]);
  try {
    const sub = await watcher.subscribe("deal", "20");
    assert.equal(sub.lastId, 100);
    assert.equal(sub.title, "deal title");
    assert.deepEqual(notices.map((n) => n.meta), [{ event: "subscribed", owner_type: "deal", owner_id: "20" }]);
    await watcher.subscribe("deal", "20");
    assert.equal(notices.length, 1, "subscribing again sends no second confirmation");
    await watcher.poll();
    assert.equal(events.length, 0);
  } finally { done(); }
});

test("subscribing starts above the newest e-mail even when there are more than a page", async () => {
  const history = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, owner: deal, bindings: [deal], direction: 1 as const, subject: `m${i + 1}` }));
  const { events, watcher, done } = setup(history);
  try {
    assert.equal((await watcher.subscribe("deal", "20")).lastId, 51);
    await watcher.poll();
    assert.equal(events.length, 0);
  } finally { done(); }
});

test("subscribing to an owner that does not exist fails", async () => {
  const { watcher, done } = setup([]);
  try {
    await assert.rejects(watcher.subscribe("deal", "99"), /Not found/);
    assert.deepEqual(watcher.list(), []);
  } finally { done(); }
});

test("new incoming and outgoing e-mails arrive as one event with addresses, attachments and text", async () => {
  const { crm, events, watcher, done } = setup([{ id: 100, owner: deal, bindings: [deal], direction: 1, subject: "old" }]);
  try {
    await watcher.subscribe("deal", "20");
    crm.push({
      id: 102, owner: deal, bindings: [deal], direction: 2, subject: "Вопросы", from: "Мы <we@example.com>", to: "Юрист <law@example.com>",
      body: "<p>Кто&nbsp;платит?</p><style>p{}</style>", files: [{ id: 7, name: "Договор.pdf" }, { id: 8, name: "image001.png" }],
    });
    crm.push({ id: 101, owner: deal, bindings: [deal], direction: 1, subject: "Ответ", from: "Юрист <law@example.com>", body: "Здравствуйте &laquo;А&raquo; &#8470;5" });
    // a call on the same deal is not an e-mail
    crm.push({ id: 103, owner: deal, bindings: [deal], direction: 1, subject: "Входящий звонок", provider: "VOXIMPLANT_CALL" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].meta, { event: "crm_mail", owner_type: "deal", owner_id: "20", activity_ids: "101,102" });
    const c = events[0].content;
    assert.match(c, /^Deal 20 «deal title»: 2 new e-mail\(s\)/);
    assert.match(c, /#101 incoming, 2026-01-01T10:00:00\+03:00, filed on deal 20\nFrom: Юрист <law@example.com>\nSubject: Ответ\nText: Здравствуйте «А» №5/);
    assert.match(c, /#102 outgoing, .*\nFrom: Мы <we@example.com> \| To: Юрист <law@example.com>\nSubject: Вопросы\nAttachments: Договор.pdf; 1 signature image\(s\) left out\nText: Кто платит\?$/);
    assert.ok(c.indexOf("#101") < c.indexOf("#102"), "e-mails are in id order");
    await watcher.poll();
    assert.equal(events.length, 1, "the same e-mails are not delivered twice");
    assert.equal(watcher.list()[0].lastId, 102);
  } finally { done(); }
});

test("an e-mail filed on the owner after a newer one arrived is still delivered", async () => {
  const { crm, events, watcher, done } = setup([{ id: 100, owner: deal, bindings: [deal], direction: 1, subject: "old" }]);
  try {
    await watcher.subscribe("deal", "20");
    // 101 arrives on the lead, 102 on the deal; then 101 is moved onto the deal as well
    crm.push({ id: 101, owner: lead, bindings: [lead], direction: 1, subject: "landed on the lead" });
    crm.push({ id: 102, owner: deal, bindings: [deal], direction: 1, subject: "on the deal" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.equal(events[0].meta.activity_ids, "102");
    crm[1].owner = deal;
    crm[1].bindings.push(deal);
    await watcher.poll();
    assert.equal(events.length, 2, "an id below the newest delivered one is not skipped");
    assert.equal(events[1].meta.activity_ids, "101");
    assert.match(events[1].content, /#101 incoming, .*, filed on deal 20/);
  } finally { done(); }
});

test("an e-mail filed on a lead and its deal arrives once with both subscribed", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("lead", "10");
    await watcher.subscribe("deal", "20");
    crm.push({ id: 101, owner: deal, bindings: [lead, deal], direction: 1, subject: "both" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.equal(events[0].meta.owner_type, "lead");
    await watcher.poll();
    assert.equal(events.length, 1);
  } finally { done(); }
});

test("an e-mail whose primary owner is elsewhere is found through its binding", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("lead", "10");
    crm.push({ id: 101, owner: deal, bindings: [lead, deal], direction: 1, subject: "primary on the deal" });
    await watcher.poll();
    assert.equal(events.length, 1);
    assert.match(events[0].content, /filed on deal 20/);
  } finally { done(); }
});

test("an e-mail whose primary owner is another kind of CRM record names its type number and id", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("deal", "20");
    crm.push({ id: 101, owner: [31, 9], bindings: [[31, 9], deal], direction: 1, subject: "invoice" });
    await watcher.poll();
    assert.match(events[0].content, /#101 incoming, .*, filed on CRM record type 31 id 9\n/);
  } finally { done(); }
});

test("an e-mail with an empty start time shows when it was created", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("deal", "20");
    crm.push({ id: 101, owner: deal, bindings: [deal], direction: 1, subject: "added through REST", start: "" });
    await watcher.poll();
    assert.match(events[0].content, /#101 incoming, 2026-01-02T09:00:00\+03:00, filed on deal 20/);
  } finally { done(); }
});

test("a burst larger than one event is split across passes without loss", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("deal", "20");
    for (let id = 101; id <= 172; id++) crm.push({ id, owner: deal, bindings: [deal], direction: 1, subject: `m${id}` });
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      await watcher.poll();
    }
    for (const e of events) seen.push(...e.meta.activity_ids.split(","));
    assert.equal(seen.length, 72);
    assert.equal(new Set(seen).size, 72, "no e-mail is delivered twice");
    assert.match(events[0].content, /more e-mails follow in the next event/);
    assert.doesNotMatch(events[events.length - 1].content, /more e-mails follow/);
  } finally { done(); }
});

test("an e-mail deleted between two page requests does not hide one on the next page", async () => {
  const { crm, events, watcher, afterNextList, done } = setup([]);
  const delivered = () => events.flatMap((e) => e.meta.activity_ids.split(","));
  try {
    await watcher.subscribe("deal", "20");
    for (let id = 1; id <= 50; id++) crm.push({ id, owner: deal, bindings: [deal], direction: 1, subject: `m${id}` });
    for (let i = 0; i < 5; i++) await watcher.poll();
    assert.equal(delivered().length, 50);
    for (let id = 101; id <= 152; id++) crm.push({ id, owner: deal, bindings: [deal], direction: 1, subject: `m${id}` });
    // a delivered e-mail on the first page is deleted before the second page is read
    afterNextList(() => { crm.splice(crm.findIndex((m) => m.id === 3), 1); });
    for (let i = 0; i < 10; i++) await watcher.poll();
    const got = new Set(delivered());
    const lost = Array.from({ length: 52 }, (_, i) => String(101 + i)).filter((id) => !got.has(id));
    assert.deepEqual(lost, [], "every new e-mail is delivered");
  } finally { done(); }
});

test("an idle owner with a full page of e-mails above the floor costs one request a pass", async () => {
  const { crm, events, calls, watcher, done } = setup([]);
  try {
    await watcher.subscribe("deal", "20");
    for (let id = 1; id <= 50; id++) crm.push({ id, owner: deal, bindings: [deal], direction: 1, subject: `m${id}` });
    for (let i = 0; i < 5; i++) await watcher.poll();
    assert.equal(events.length, 5);
    const before = calls.length;
    await watcher.poll();
    assert.equal(calls.length - before, 1);
  } finally { done(); }
});

test("unsubscribing stops delivery", async () => {
  const { crm, events, watcher, done } = setup([]);
  try {
    await watcher.subscribe("deal", "20");
    assert.equal(watcher.unsubscribe("deal", "20"), true);
    crm.push({ id: 101, owner: deal, bindings: [deal], direction: 1, subject: "late" });
    await watcher.poll();
    assert.equal(events.length, 0);
    assert.deepEqual(watcher.list(), []);
  } finally { done(); }
});

test("mailText takes linear time on markup that never closes", () => {
  const nasty = [
    "<p" + " a = 'x'".repeat(16) + " <",
    "<p" + ' a="1"'.repeat(22) + " <",
    "<!--".repeat(20000),
    "<style>".repeat(20000),
    "<head>".repeat(60000),
    "[a=".repeat(20000),
  ];
  for (const s of nasty) {
    const started = Date.now();
    mailText(s, s.startsWith("[") ? "2" : "3");
    assert.ok(Date.now() - started < 250, `${s.slice(0, 20)}… took ${Date.now() - started} ms`);
  }
});

test("mailText turns HTML, BB-code and plain bodies into one line of text", () => {
  assert.equal(mailText("<div>a<br>b</div><script>x()</script>&lt;c&gt; &#x41;", "3"), "a b <c> A");
  assert.equal(mailText('<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0//EN" "x.dtd"><?xml version="1.0"?><html><head><title>t</title></head><body>Hi</body></html>', "3"), "Hi");
  assert.equal(mailText("<p><![if !supportLists]>1. <![endif]>Deliver by Friday.</p>", "3"), "1. Deliver by Friday.");
  assert.equal(mailText("<style>p{}</style><STYLE>q{}</STYLE>text", "3"), "text");
  assert.equal(mailText("<head><title>İİİİİİİİİİİİ</title><style>p{}</style></head><p>Fiyat 95 TL</p>", "3"), "Fiyat 95 TL");
  assert.equal(mailText("<html><head><title>Invoice</title><body><p>Payment due Friday.</p></body></html>", "3"), "Payment due Friday.");
  assert.equal(mailText("<html><head><title>Notice</title><p>Dear client,</p><header>Logo</header><p>Payment due Friday.</p>", "3"), "Notice Dear client, Logo Payment due Friday.");
  assert.equal(mailText("<constructor>a</constructor><toString>b", "3"), "ab");
  assert.equal(mailText("<body><style-guide>Payment due Friday.</style-guide>Thank you.</body>", "3"), "Payment due Friday.Thank you.");
  assert.equal(mailText("<style.guide-note>Payment due.</style.guide-note>Thank you.", "3"), "Payment due.Thank you.");
  assert.equal(mailText("<style>p{}</style-x>q{}</style >Kept &constructor; here", "3"), "Kept &constructor; here");
  assert.equal(mailText("<script>a()</script.x>b()</script>Kept", "3"), "Kept");
  assert.equal(mailText("<head><title>t</title></head-x>hidden</head>Kept", "3"), "Kept");
  assert.equal(mailText(`[URL=https://x.example/${"a".repeat(600)}]Download[/URL] Payment due.`, "2"), "Download Payment due.");
  assert.equal(mailText("<img alt=Don't src=x.png>Hello it's me <b>bold</b>", "3"), "Hello it's me bold");
  assert.equal(mailText('<td width=50%" >cell</td> 1 < 2 and 3 > 2', "3"), "cell 1 < 2 and 3 > 2");
  assert.equal(mailText('Счёт INV-<b>2041</b>, <span title="limit > 500">Иван</span>,<td>a</td><td>b</td>', "3"), "Счёт INV-2041, Иван, a b");
  assert.equal(mailText("<!-- <p>old 75</p> --><p>new 95</p><!--[if mso]><b>x</b><![endif]-->", "3"), "new 95");
  assert.equal(mailText("[B]жирный[/B] [URL=https://x]ссылка[/URL]", "2"), "жирный ссылка");
  assert.equal(mailText("plain  <b>kept</b>", "1"), "plain <b>kept</b>");
});

// Sessions read a subscribed owner's e-mail with this tool, so it must see what the watcher sees: every
// activity bound to the owner, not only those whose primary owner it is.
test("bitrix24_crm_activity_list lists activities by binding to the owner, with the extra filter merged", async () => {
  const fx = stubFetch(() => [200, { result: [] }]);
  try {
    const tool = captureTools(registerCrmActivityTools, newClient());
    await tool("bitrix24_crm_activity_list")({ ownerType: "lead", ownerId: "10", filter: { ID: 101 }, resolveFiles: false });
    assert.deepEqual(fx.calls[0].params.filter, { BINDINGS: [{ OWNER_TYPE_ID: 1, OWNER_ID: 10 }], ID: 101 });
  } finally { fx.restore(); }
});

test("bitrix24_crm_activity_list lists by the filter's primary owner instead, reaching other record types", async () => {
  const fx = stubFetch(() => [200, { result: [] }]);
  try {
    const tool = captureTools(registerCrmActivityTools, newClient());
    await tool("bitrix24_crm_activity_list")({ ownerType: "deal", ownerId: "20", filter: { ID: 101, OWNER_TYPE_ID: 31, OWNER_ID: 9 }, resolveFiles: false });
    assert.deepEqual(fx.calls[0].params.filter, { OWNER_TYPE_ID: 31, OWNER_ID: 9, ID: 101 });
  } finally { fx.restore(); }
});
