import { openWorldwalkDB } from './db';

export interface CacheStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

export class MemoryCache implements CacheStore {
  private readonly rows = new Map<string, { value: unknown; expires: number; bytes: number }>();
  private total = 0;
  constructor(private readonly maxEntries = 80, private readonly maxBytes = 24_000_000) {}
  async get<T>(key: string): Promise<T | undefined> {
    const row = this.rows.get(key);
    if (!row) return undefined;
    if (row.expires < Date.now()) {
      this.drop(key);
      return undefined;
    }
    this.rows.delete(key);
    this.rows.set(key, row); // most recently used last
    return row.value as T;
  }
  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    this.drop(key);
    const bytes = roughBytes(value);
    this.rows.set(key, { value, expires: Date.now() + ttlMs, bytes });
    this.total += bytes;
    while (this.rows.size > 1 && (this.rows.size > this.maxEntries || this.total > this.maxBytes)) this.drop(this.rows.keys().next().value!);
  }
  private drop(key: string): void {
    this.total -= this.rows.get(key)?.bytes ?? 0;
    this.rows.delete(key);
  }
  async clear(): Promise<void> {
    this.rows.clear();
    this.total = 0;
  }
  async size(): Promise<number> {
    return 0;
  }
}

function roughBytes(value: unknown): number {
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 100_000;
  }
}

const HOUR = 3_600_000;
/** Every so many writes the real total is read again, because another tab or worker writes too. */
const RECOUNT = 40;

/** IndexedDB cache with a byte budget. Falls back to memory when storage is blocked or full. */
export class IndexedDBCache implements CacheStore {
  private readonly memory = new MemoryCache();
  private broken = false;
  private total: number | null = null;
  private writes = 0;
  constructor(private readonly maxBytes = 150_000_000) {}

  async get<T>(key: string): Promise<T | undefined> {
    const inMemory = await this.memory.get<T>(key);
    if (inMemory !== undefined || this.broken) return inMemory;
    try {
      const db = await openWorldwalkDB();
      const tx = db.transaction(['cache', 'cacheMeta']);
      const [value, meta] = await Promise.all([tx.objectStore('cache').get(key), tx.objectStore('cacheMeta').get(key)]);
      if (!meta || value === undefined || meta.expires < Date.now()) return undefined;
      const now = Date.now();
      if (now - meta.used > HOUR) void db.put('cacheMeta', { ...meta, used: now }).catch(() => undefined);
      void this.memory.set(key, value, meta.expires - now);
      return value as T;
    } catch {
      this.broken = true;
      return undefined;
    }
  }

  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    await this.memory.set(key, value, ttlMs);
    if (this.broken) return;
    try {
      const db = await openWorldwalkDB();
      const now = Date.now();
      const bytes = roughBytes(value);
      const tx = db.transaction(['cache', 'cacheMeta'], 'readwrite');
      await Promise.all([tx.objectStore('cache').put(value, key), tx.objectStore('cacheMeta').put({ key, expires: now + ttlMs, used: now, bytes }), tx.done]);
      this.total = this.total === null || ++this.writes % RECOUNT === 0 ? await this.size() : this.total + bytes;
      if (this.total > this.maxBytes) await this.trim();
    } catch {
      this.broken = true; // private mode or quota: keep going from memory
    }
  }

  async clear(): Promise<void> {
    await this.memory.clear();
    try {
      const tx = (await openWorldwalkDB()).transaction(['cache', 'cacheMeta'], 'readwrite');
      await Promise.all([tx.objectStore('cache').clear(), tx.objectStore('cacheMeta').clear(), tx.done]);
      this.total = 0;
      this.broken = false;
    } catch {
      this.broken = true;
    }
  }

  async size(): Promise<number> {
    try {
      const rows = await (await openWorldwalkDB()).getAll('cacheMeta');
      return rows.reduce((s, r) => s + r.bytes, 0);
    } catch {
      return 0;
    }
  }

  /** Drops what was not used for longest until a fifth of the space is free. */
  private async trim(): Promise<void> {
    const tx = (await openWorldwalkDB()).transaction(['cache', 'cacheMeta'], 'readwrite');
    const metas = tx.objectStore('cacheMeta');
    let total = (await metas.getAll()).reduce((n, r) => n + r.bytes, 0);
    for (let cursor = await metas.index('used').openCursor(); cursor && total > this.maxBytes * 0.8; cursor = await cursor.continue()) {
      total -= cursor.value.bytes;
      void tx.objectStore('cache').delete(cursor.value.key);
      await cursor.delete();
    }
    await tx.done;
    this.total = total;
  }
}
