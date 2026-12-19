// groupLog.js — opt-in local log of every group message the account receives.
//
// The bridge sees every group message, but the adapter only turns the ones
// that address the bot into agent turns. This log keeps all of them so an
// agent (or a scheduled job) can read a group's conversation later without
// the bot replying in the group.
//
// Layout: <dir>/<threadId>/<YYYY-MM-DD>.jsonl (UTC day of the message), one
// JSON record per line. Day files older than the retention window are deleted (0 keeps everything).

import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86400_000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
// zca-js ThreadType.Group
const GROUP_THREAD_TYPE = 1;

function dayStr(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function syncedText(m) {
  if (m.msgType === 0) return m.content || "";
  try {
    const c = JSON.parse(m.content || "");
    if (c && typeof c === "object") return c.title || c.description || c.msg || "";
  } catch {
    /* not JSON */
  }
  const attach = (m.meta && m.meta.attachs && m.meta.attachs[0]) || {};
  return attach.title || attach.description || "";
}

/** Map one zca-js `syncMessages` message to a log entry. The sync data has no sender names. */
export function syncedToEntry(threadId, m, ownId = "", threadType = "group") {
  const meta = m.meta || {};
  return {
    ts: Number(m.ts) || 0,
    messageId: m.msgId && m.msgId !== "0" ? String(m.msgId) : String(m.cliMsgId || ""),
    threadId,
    threadType,
    senderId: m.uidFrom || "",
    senderName: "",
    text: syncedText(m),
    msgType: `sync:${m.msgType}`,
    mediaKind: "",
    mentions: (meta.mentions || []).map((x) => String(x.uid)),
    quotedMsgId: (meta.quote && meta.quote.globalMsgId) ? String(meta.quote.globalMsgId) : "",
    isSelf: !!ownId && m.uidFrom === String(ownId),
    source: "sync",
  };
}

/** Lowercase, without Vietnamese accents, so "hop dong" finds "hợp đồng". */
export function foldText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export class GroupLog {
  constructor({ dir, enabled = false, direct = false, threads = [], retentionDays = 30 }) {
    this.dir = dir;
    this.enabled = !!enabled;
    this.direct = !!direct;
    this.threads = new Set(threads.map(String));
    this.retentionDays = Number.isFinite(retentionDays) && retentionDays >= 0 ? retentionDays : 30;
  }

  accepts(threadId) {
    return this.enabled && SAFE_ID.test(threadId) && (!this.threads.size || this.threads.has(threadId));
  }

  _logsType(threadType) {
    return threadType === "group" || (this.direct && threadType === "user");
  }

  record(msg) {
    if (!msg || !this._logsType(msg.threadType)) return false;
    const threadId = String(msg.threadId || "");
    if (!this.accepts(threadId)) return false;
    return this._append({
      ts: Number(msg.ts) || Date.now(),
      messageId: msg.messageId || "",
      threadId,
      threadType: msg.threadType,
      senderId: msg.senderId || "",
      senderName: msg.senderName || "",
      text: msg.text || "",
      msgType: msg.msgType || "",
      mediaKind: (msg.media && msg.media.kind) || "",
      mentions: msg.mentions || [],
      quotedMsgId: (msg.quote && msg.quote.msgId && msg.quotedOwnerId) ? String(msg.quote.msgId) : "",
      isSelf: !!msg.isSelf,
    });
  }

  /**
   * Add the messages of a zca-js `syncMessages` result that this log keeps
   * (groups, plus direct chats when `direct` is on), skipping ones already
   * logged. Returns { conversations, added, skipped }.
   */
  backfill(conversations, ownId = "") {
    const stats = { conversations: 0, added: 0, skipped: 0 };
    for (const conv of conversations || []) {
      const threadId = String(conv.threadId || "");
      const threadType = conv.type === GROUP_THREAD_TYPE ? "group" : "user";
      if (!this._logsType(threadType) || !this.accepts(threadId)) continue;
      stats.conversations++;
      const known = this._messageIds(threadId);
      for (const m of conv.messages || []) {
        const entry = syncedToEntry(threadId, m, ownId, threadType);
        if (!entry.messageId || known.has(entry.messageId)) {
          stats.skipped++;
          continue;
        }
        known.add(entry.messageId);
        if (this._append(entry)) stats.added++;
      }
    }
    return stats;
  }

  _append(entry) {
    try {
      const threadDir = path.join(this.dir, entry.threadId);
      fs.mkdirSync(threadDir, { recursive: true });
      fs.appendFileSync(path.join(threadDir, `${dayStr(entry.ts)}.jsonl`), JSON.stringify(entry) + "\n");
      return true;
    } catch (e) {
      console.error("[group-log] write failed:", e.message);
      return false;
    }
  }

  _messageIds(threadId) {
    const ids = new Set();
    for (const { file } of this._dayFiles(threadId)) {
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          ids.add(JSON.parse(line).messageId);
        } catch {
          /* skip a torn line */
        }
      }
    }
    return ids;
  }

  _dayFiles(threadId) {
    const threadDir = path.join(this.dir, threadId);
    if (!fs.existsSync(threadDir)) return [];
    return fs
      .readdirSync(threadDir)
      .map((f) => f.match(DAY_FILE))
      .filter(Boolean)
      .map((m) => ({ day: m[1], file: path.join(threadDir, m[0]) }))
      .sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  /** Messages of one group with since <= ts < until, oldest first, keeping the newest `limit`. */
  read({ threadId, since = 0, until = Infinity, limit = 200 }) {
    threadId = String(threadId || "");
    if (!SAFE_ID.test(threadId)) throw new Error("invalid threadId");
    const fromDay = since > 0 ? dayStr(since) : "";
    const out = [];
    for (const { day, file } of this._dayFiles(threadId)) {
      if (day < fromDay) continue;
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e.ts >= since && e.ts < until) out.push(e);
        } catch {
          /* skip a torn line */
        }
      }
    }
    out.sort((a, b) => a.ts - b.ts);
    const seen = new Set();
    const unique = out.filter((e) => !e.messageId || (!seen.has(e.messageId) && seen.add(e.messageId)));
    return limit > 0 && unique.length > limit ? unique.slice(-limit) : unique;
  }

  /**
   * Messages in the window whose text (or sender name) contains every word of
   * the query, ignoring case and accents, across all chats or the given ones.
   * Returns the newest `limit` matches, newest first.
   */
  search({ query, threadIds, since = 0, until = Infinity, limit = 50 }) {
    const words = foldText(query).split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error("query required");
    const ids = threadIds && threadIds.length ? threadIds.map(String) : this._threadIds();
    const hits = [];
    for (const threadId of ids) {
      for (const e of this.read({ threadId, since, until, limit: 0 })) {
        const hay = foldText(`${e.text} ${e.senderName}`);
        if (words.every((w) => hay.includes(w))) hits.push(e);
      }
    }
    hits.sort((a, b) => b.ts - a.ts);
    return limit > 0 ? hits.slice(0, limit) : hits;
  }

  _threadIds() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter((id) => SAFE_ID.test(id));
  }

  /** Logged chats with their type, message count and last message time. */
  listThreads() {
    if (!fs.existsSync(this.dir)) return [];
    const result = [];
    for (const threadId of fs.readdirSync(this.dir)) {
      if (!SAFE_ID.test(threadId)) continue;
      const files = this._dayFiles(threadId);
      if (!files.length) continue;
      let count = 0;
      let lastTs = 0;
      let threadType = "group";
      for (const { file } of files) {
        for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
          if (!line.trim()) continue;
          count++;
          try {
            const e = JSON.parse(line);
            lastTs = Math.max(lastTs, e.ts || 0);
            if (e.threadType) threadType = e.threadType;
          } catch {
            /* skip */
          }
        }
      }
      result.push({ threadId, threadType, messages: count, firstDay: files[0].day, lastTs });
    }
    return result.sort((a, b) => b.lastTs - a.lastTs);
  }

  prune(now = Date.now()) {
    if (this.retentionDays === 0) return 0;
    const cutoff = dayStr(now - this.retentionDays * DAY_MS);
    let removed = 0;
    try {
      if (!fs.existsSync(this.dir)) return 0;
      for (const threadId of fs.readdirSync(this.dir)) {
        if (!SAFE_ID.test(threadId)) continue;
        for (const { day, file } of this._dayFiles(threadId)) {
          if (day < cutoff) {
            fs.rmSync(file, { force: true });
            removed++;
          }
        }
      }
    } catch (e) {
      console.error("[group-log] prune failed:", e.message);
    }
    return removed;
  }
}
