import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GroupLog, syncedToEntry, foldText } from "../groupLog.js";

const DAY = 86400_000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "group-log-"));
const msg = (over = {}) => ({
  messageId: "m1", threadId: "g1", threadType: "group", senderId: "u1",
  senderName: "An", text: "hello", msgType: "webchat", ts: String(Date.now()),
  mentions: [], quotedOwnerId: "", quote: {}, ...over,
});

test("records nothing while disabled", () => {
  const log = new GroupLog({ dir: tmp() });
  assert.equal(log.record(msg()), false);
});

test("records group messages but not direct messages", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  assert.equal(log.record(msg()), true);
  assert.equal(log.record(msg({ threadType: "user", threadId: "u9" })), false);
  const got = log.read({ threadId: "g1" });
  assert.equal(got.length, 1);
  assert.equal(got[0].text, "hello");
  assert.equal(got[0].senderName, "An");
});

test("logs only the listed groups when a thread list is set", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, threads: ["g2"] });
  assert.equal(log.record(msg({ threadId: "g1" })), false);
  assert.equal(log.record(msg({ threadId: "g2" })), true);
});

test("rejects thread ids that could escape the log directory", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  assert.equal(log.record(msg({ threadId: "../etc" })), false);
  assert.throws(() => log.read({ threadId: "../etc" }), /invalid threadId/);
});

test("reads a time window across day files, oldest first, newest `limit` kept", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  const now = Date.now();
  log.record(msg({ messageId: "old", ts: String(now - 3 * DAY) }));
  log.record(msg({ messageId: "b", ts: String(now - DAY) }));
  log.record(msg({ messageId: "c", ts: String(now - 1000) }));
  assert.deepEqual(log.read({ threadId: "g1", since: now - 2 * DAY }).map((e) => e.messageId), ["b", "c"]);
  assert.deepEqual(log.read({ threadId: "g1", limit: 1 }).map((e) => e.messageId), ["c"]);
});

test("keeps the quoted message id only for replies", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  log.record(msg({ messageId: "r", quotedOwnerId: "u2", quote: { msgId: "q1" } }));
  log.record(msg({ messageId: "n", quote: { msgId: "self" } }));
  const [reply, plain] = log.read({ threadId: "g1" });
  assert.equal(reply.quotedMsgId, "q1");
  assert.equal(plain.quotedMsgId, "");
});

test("lists logged groups, most recently active first", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  const now = Date.now();
  log.record(msg({ threadId: "g1", ts: String(now - DAY) }));
  log.record(msg({ threadId: "g2", ts: String(now) }));
  log.record(msg({ threadId: "g2", ts: String(now) }));
  const threads = log.listThreads();
  assert.deepEqual(threads.map((t) => [t.threadId, t.messages]), [["g2", 2], ["g1", 1]]);
});

test("prune deletes day files older than the retention window", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, retentionDays: 2 });
  const now = Date.now();
  log.record(msg({ messageId: "old", ts: String(now - 5 * DAY) }));
  log.record(msg({ messageId: "new", ts: String(now) }));
  assert.equal(log.prune(now), 1);
  assert.deepEqual(log.read({ threadId: "g1" }).map((e) => e.messageId), ["new"]);
});

test("retention 0 keeps every day file", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, retentionDays: 0 });
  const now = Date.now();
  log.record(msg({ messageId: "old", ts: String(now - 400 * DAY) }));
  log.record(msg({ messageId: "new", ts: String(now) }));
  assert.equal(log.prune(now), 0);
  assert.equal(log._dayFiles("g1").length, 2);
});

const synced = (over = {}) => ({
  msgId: "s1", cliMsgId: "c1", uidFrom: "u1", ts: Date.now(), msgType: 0,
  status: 0, content: "from the phone", meta: { attachs: [], mentions: [] }, ...over,
});

test("maps a synced message, using cliMsgId when the phone has no global id", () => {
  const e = syncedToEntry("g1", synced({
    msgId: "0", cliMsgId: "c9", uidFrom: "me",
    meta: { attachs: [], mentions: [{ uid: "u2", pos: 0, len: 3, type: 0 }], quote: { globalMsgId: "q7" } },
  }), "me");
  assert.equal(e.messageId, "c9");
  assert.equal(e.text, "from the phone");
  assert.deepEqual(e.mentions, ["u2"]);
  assert.equal(e.quotedMsgId, "q7");
  assert.equal(e.isSelf, true);
  assert.equal(e.msgType, "sync:0");
  assert.equal(e.source, "sync");
});

test("takes the text of a non-text synced message from its content or attachment", () => {
  assert.equal(syncedToEntry("g1", synced({ msgType: 6, content: JSON.stringify({ title: "a link" }) })).text, "a link");
  assert.equal(syncedToEntry("g1", synced({ msgType: 4, content: "", meta: { attachs: [{ title: "photo.jpg" }], mentions: [] } })).text, "photo.jpg");
});

test("backfill adds only group messages that are not logged yet", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  log.record(msg({ messageId: "s1" }));
  const stats = log.backfill([
    { threadId: "g1", type: 1, messages: [synced({ msgId: "s1" }), synced({ msgId: "s2" }), synced({ msgId: "s2" })] },
    { threadId: "u5", type: 0, messages: [synced({ msgId: "d1" })] },
  ]);
  assert.deepEqual(stats, { conversations: 1, added: 1, skipped: 2 });
  assert.deepEqual(log.read({ threadId: "g1" }).map((e) => e.messageId).sort(), ["s1", "s2"]);
  assert.deepEqual(log.listThreads().map((t) => t.threadId), ["g1"]);
});

test("backfill respects the thread list", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, threads: ["g2"] });
  const stats = log.backfill([{ threadId: "g1", type: 1, messages: [synced()] }]);
  assert.deepEqual(stats, { conversations: 0, added: 0, skipped: 0 });
});

test("read returns one copy of a message logged twice", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true });
  log.record(msg({ messageId: "dup" }));
  log.record(msg({ messageId: "dup" }));
  assert.equal(log.read({ threadId: "g1" }).length, 1);
});

test("logs direct chats only when direct is on", () => {
  const off = new GroupLog({ dir: tmp(), enabled: true });
  assert.equal(off.record(msg({ threadType: "user", threadId: "u9" })), false);
  const on = new GroupLog({ dir: tmp(), enabled: true, direct: true });
  assert.equal(on.record(msg({ threadType: "user", threadId: "u9" })), true);
  assert.equal(on.record(msg({ threadId: "g1" })), true);
  assert.deepEqual(on.listThreads().map((t) => [t.threadId, t.threadType]).sort(), [["g1", "group"], ["u9", "user"]]);
});

test("backfill keeps direct chats when direct is on", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, direct: true });
  const stats = log.backfill([
    { threadId: "g1", type: 1, messages: [synced({ msgId: "a" })] },
    { threadId: "u5", type: 0, messages: [synced({ msgId: "b" })] },
  ]);
  assert.deepEqual(stats, { conversations: 2, added: 2, skipped: 0 });
  assert.equal(log.read({ threadId: "u5" })[0].threadType, "user");
});

test("name book keeps names, reports missing and stale ids, and persists", async () => {
  const { NameBook } = await import("../nameBook.js");
  const file = path.join(tmp(), "names.json");
  const book = new NameBook({ file, maxAgeMs: 1000 });
  book.learn("group", "g1", "Team", 0);
  book.learn("user", "u1", "An", 0);
  assert.equal(book.get("group", "g1"), "Team");
  assert.deepEqual(book.missing("group", ["g1", "g2", "g2"], 500), ["g2"]);
  assert.deepEqual(book.missing("user", ["u1"], 5000), ["u1"]);
  book.save();
  assert.equal(new NameBook({ file }).get("user", "u1"), "An");
});

test("search matches every word, ignoring case and Vietnamese accents", () => {
  const log = new GroupLog({ dir: tmp(), enabled: true, direct: true });
  const now = Date.now();
  log.record(msg({ messageId: "a", text: "Gửi anh HỢP ĐỒNG thuê nhà", ts: now - 3000 }));
  log.record(msg({ messageId: "b", text: "hợp tác nhé", ts: now - 2000 }));
  log.record(msg({ messageId: "c", threadType: "user", threadId: "u9", text: "hop dong ky chua", ts: now - 1000 }));
  assert.equal(foldText("Đồng Ý"), "dong y");
  assert.deepEqual(log.search({ query: "hợp đồng" }).map((e) => e.messageId), ["c", "a"]);
  assert.deepEqual(log.search({ query: "hop", threadIds: ["g1"] }).map((e) => e.messageId), ["b", "a"]);
  assert.deepEqual(log.search({ query: "hop", limit: 1 }).map((e) => e.messageId), ["c"]);
  assert.deepEqual(log.search({ query: "hop", since: now - 1500 }).map((e) => e.messageId), ["c"]);
  assert.throws(() => log.search({ query: "  " }), /query required/);
});
