// 极简持久化：仅用 Node 内置模块的事件日志（JSONL，追加写）。
// 事件带稳定 id，重复来件 / 重连重放按 id 幂等去重；重启后整表重放即可复原。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function makeId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
}

function assignSeq(events) {
  return events.reduce((max, e) => Math.max(max, Number(e.seq) || 0), 0) + 1;
}

export class MemoryStore {
  constructor() {
    this.events = [];
    this._byId = new Map();
  }

  append(event) {
    const id = event.id ?? makeId('evt');
    const existing = this._byId.get(id);
    if (existing) return { event: existing, duplicated: true };
    const stored = {
      seq: assignSeq(this.events),
      ts: event.ts ?? new Date().toISOString(),
      ...event,
      id,
    };
    this.events.push(stored);
    this._byId.set(id, stored);
    return { event: stored, duplicated: false };
  }

  read() {
    return this.events.slice();
  }
}

export class JsonlStore {
  constructor(file) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.events = [];
    this._byId = new Map();
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const event = JSON.parse(trimmed);
        this.events.push(event);
        if (event.id) this._byId.set(event.id, event);
      }
    }
  }

  append(event) {
    const id = event.id ?? makeId('evt');
    const existing = this._byId.get(id);
    if (existing) return { event: existing, duplicated: true };
    const stored = {
      seq: assignSeq(this.events),
      ts: event.ts ?? new Date().toISOString(),
      ...event,
      id,
    };
    appendFileSync(this.file, `${JSON.stringify(stored)}\n`, 'utf8');
    this.events.push(stored);
    this._byId.set(id, stored);
    return { event: stored, duplicated: false };
  }

  read() {
    return this.events.slice();
  }
}

export function openStore(dataDir) {
  if (!dataDir || dataDir === ':memory:') return new MemoryStore();
  return new JsonlStore(join(dataDir, 'events.jsonl'));
}

export function readJsonSidecar(dataDir, name, fallback) {
  const file = join(dataDir, name);
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSidecar(dataDir, name, value) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
