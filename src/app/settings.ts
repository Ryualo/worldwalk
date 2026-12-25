import type { BasemapId, MapKind } from '@/map/types';
import { BASEMAPS } from '@/map/types';
import type { QualityMode } from '@/quality/RenderingQualityManager';
import { DEFAULT_ASSUMPTIONS, type Assumptions } from '@/reconstruction/assumptions';

export interface Settings {
  quality: QualityMode;
  map: 'auto' | MapKind;
  basemap: BasemapId;
  terrain: boolean;
  buildings: boolean;
  labels: boolean;
  provider: 'overture' | 'overpass';
  sensitivity: number;
  invertY: boolean;
  autoDoors: boolean;
  joystick: 'auto' | 'on' | 'off';
  /** Optional, the user's own. Kept in this browser and sent only to Cesium ion. */
  ionToken: string;
  /** Optional, the user's own Google Map Tiles key. Kept in this browser and sent only to Google. */
  googleKey: string;
  /** What lies under the buildings of a 3D area. Auto takes aerial photos where sharp ones are open, else the map. */
  ground: 'auto' | 'map' | 'plain';
  assumptions: Assumptions;
}

export const DEFAULT_SETTINGS: Settings = {
  quality: 'auto', map: 'auto', basemap: 'map', terrain: true, buildings: true, labels: true, provider: 'overture', sensitivity: 1, invertY: false,
  autoDoors: typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches, joystick: 'auto', ionToken: '', googleKey: '', ground: 'auto', assumptions: DEFAULT_ASSUMPTIONS,
};

const KEY = 'worldwalk.settings';
/** Raised when a default changes in a way that people with stored settings should get too. */
const REVISION = 2;
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const pick = <T>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);
const flag = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);

/** Stored settings may be from an older version or damaged, so each one is checked. */
export function readSettings(store: Store | null = safeStorage()): Settings {
  const d = DEFAULT_SETTINGS;
  let raw: Partial<Settings> & { revision?: number } = {};
  try {
    raw = (JSON.parse(store?.getItem(KEY) ?? '{}') ?? {}) as typeof raw;
  } catch {
    return d;
  }
  return {
    quality: pick(raw.quality, ['auto', 'low', 'balanced', 'high'] as const, d.quality),
    map: pick(raw.map, ['auto', 'globe', 'flat', 'basic'] as const, d.map),
    // Night relief used to be the default, so finding it stored did not mean anyone chose it.
    basemap: raw.basemap === 'night' && (raw.revision ?? 1) < 2 ? d.basemap : pick(raw.basemap, Object.keys(BASEMAPS) as BasemapId[], d.basemap),
    terrain: flag(raw.terrain, d.terrain), buildings: flag(raw.buildings, d.buildings), labels: flag(raw.labels, d.labels),
    provider: pick(raw.provider, ['overture', 'overpass'] as const, d.provider),
    sensitivity: typeof raw.sensitivity === 'number' && raw.sensitivity >= 0.3 && raw.sensitivity <= 3 ? raw.sensitivity : d.sensitivity,
    invertY: flag(raw.invertY, d.invertY), autoDoors: flag(raw.autoDoors, d.autoDoors),
    joystick: pick(raw.joystick, ['auto', 'on', 'off'] as const, d.joystick),
    ionToken: typeof raw.ionToken === 'string' ? raw.ionToken : '', googleKey: typeof raw.googleKey === 'string' ? raw.googleKey : '',
    ground: pick(raw.ground, ['auto', 'map', 'plain'] as const, d.ground),
    assumptions: mergeAssumptions(raw.assumptions),
  };
}

function mergeAssumptions(raw: Partial<Assumptions> | undefined): Assumptions {
  const d = DEFAULT_ASSUMPTIONS;
  const within = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === 'number' && v >= lo && v <= hi ? v : fallback);
  const categories = { ...d.categories };
  for (const k of Object.keys(categories) as (keyof typeof categories)[]) {
    const c = raw?.categories?.[k];
    categories[k] = { ...d.categories[k], floorHeight: within(c?.floorHeight, 2.2, 12, d.categories[k].floorHeight), floors: Math.round(within(c?.floors, 1, 60, d.categories[k].floors)) };
  }
  return { ...d, roofPitchDeg: within(raw?.roofPitchDeg, 5, 60, d.roofPitchDeg), categories };
}

export function writeSettings(s: Settings, store: Store | null = safeStorage()): void {
  try {
    store?.setItem(KEY, JSON.stringify({ ...s, revision: REVISION }));
  } catch {
    // Storage blocked: settings last for this visit.
  }
}

/** True the first time it is asked on this device, so a hint is given once and not on every visit. */
export function firstTime(hint: string, store: Store | null = safeStorage()): boolean {
  try {
    if (!store || store.getItem(`${KEY}.told.${hint}`)) return false;
    store.setItem(`${KEY}.told.${hint}`, '1');
    return true;
  } catch {
    return false;
  }
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
