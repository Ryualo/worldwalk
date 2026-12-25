import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Contribution } from '@/io/contributions';
import type { Project } from './projects';

export interface CacheMeta {
  key: string;
  expires: number;
  used: number;
  bytes: number;
}

export interface WorldwalkDB extends DBSchema {
  cache: { key: string; value: unknown };
  /** Sizes and dates, apart from the data: housekeeping must never load megabytes of tiles. */
  cacheMeta: { key: string; value: CacheMeta; indexes: { used: number } };
  projects: { key: string; value: Project };
  contributions: { key: string; value: Contribution };
  /** Raw uploads, kept apart so listing contributions stays cheap. */
  files: { key: string; value: Blob };
}

let opening: Promise<IDBPDatabase<WorldwalkDB>> | null = null;

export function openWorldwalkDB(): Promise<IDBPDatabase<WorldwalkDB>> {
  opening ??= openDB<WorldwalkDB>('worldwalk', 2, {
    upgrade(db, from) {
      if (from < 1) {
        db.createObjectStore('projects', { keyPath: 'id' });
        db.createObjectStore('contributions', { keyPath: 'id' });
        db.createObjectStore('files');
      } else db.deleteObjectStore('cache'); // only downloaded map data, which is fetched again
      db.createObjectStore('cache');
      db.createObjectStore('cacheMeta', { keyPath: 'key' }).createIndex('used', 'used');
    },
    blocking(_current, _blocked, event) {
      // A newer tab wants to upgrade: let go rather than block it.
      (event.target as IDBDatabase).close();
      opening = null;
    },
    terminated() {
      opening = null;
    },
  }).catch((error) => {
    opening = null;
    throw error;
  });
  return opening;
}

export async function closeWorldwalkDB(): Promise<void> {
  const db = await opening?.catch(() => null);
  db?.close();
  opening = null;
}
