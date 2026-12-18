// Persistent id -> display name cache for Zalo groups and users, so the group
// log can show names without asking Zalo for the same ids again and again.
import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86400_000;

export class NameBook {
  constructor({ file, maxAgeMs = 7 * DAY_MS }) {
    this.file = file;
    this.maxAgeMs = maxAgeMs;
    this.entries = {};
    try {
      this.entries = JSON.parse(fs.readFileSync(file, "utf-8")) || {};
    } catch {
      this.entries = {};
    }
  }

  get(kind, id) {
    const e = this.entries[`${kind}:${id}`];
    return e ? e.name : "";
  }

  learn(kind, id, name, now = Date.now()) {
    if (!id || !name) return;
    const key = `${kind}:${id}`;
    const prev = this.entries[key];
    if (prev && prev.name === name && now - prev.ts < this.maxAgeMs / 2) return;
    this.entries[key] = { name: String(name), ts: now };
    this.dirty = true;
  }

  /** Ids with no name yet, or a name older than maxAgeMs. */
  missing(kind, ids, now = Date.now()) {
    return [...new Set(ids.map(String))].filter((id) => {
      const e = this.entries[`${kind}:${id}`];
      return id && (!e || now - e.ts > this.maxAgeMs);
    });
  }

  save() {
    if (!this.dirty) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.entries), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }
}
