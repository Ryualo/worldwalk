import type { VectorTileLayer } from '@mapbox/vector-tile';
import type { TileId } from '@/core/geo';

export interface Name {
  kind: 'road' | 'green' | 'water';
  text: string;
  font: string;
  /** Centre in pixels of the tile asked for, and the direction the text runs in. */
  x: number;
  y: number;
  angle: number;
  width: number;
}
type Layers = Record<string, VectorTileLayer>;
type Source = { tile: TileId; layers: Layers };
type Measure = (text: string, font: string) => number;

/** From which zoom each class of street is named, the most important first. */
const NAMED: [string, number, number][] = [['motorway', 13, 13], ['trunk', 13, 13], ['primary', 13, 13], ['secondary', 14, 12.5], ['tertiary', 14, 12], ['residential', 15, 12], ['living_street', 15, 12], ['unclassified', 15, 12], ['pedestrian', 15, 12], ['service', 17, 11], ['footway', 17, 11]];
const GREEN = /park|garden|forest|wood|cemetery|golf|nature|square/;
const FAMILY = 'system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

const placed = new Map<string, Name[]>();

/**
 * Chooses names for a whole source tile at once and remembers them, so that neighbouring tiles cut
 * from it agree on where each name goes and a name running over a tile edge continues on the other side.
 * Positions are relative to the source tile here.
 */
function layout(z: number, size: number, base: Source | undefined, roads: Source | undefined, measure: Measure): Name[] {
  const home = (roads ?? base)!.tile;
  const key = `${home.z}/${home.x}/${home.y}/${z}/${size}/${!!base}/${!!roads}`;
  const known = placed.get(key);
  if (known) return known;
  const unit = size / 512;
  const full = size * 2 ** (z - home.z);
  const out: Name[] = [];
  const cells = new Map<string, [number, number][]>();
  const gap = 15 * unit;
  /** The space a name needs, as points along its line. False when another name is in the way or the edge is. */
  const claim = (n: Name): boolean => {
    const pts: [number, number][] = [];
    const steps = Math.ceil(n.width / gap);
    for (let i = 0; i <= steps; i++) {
      const d = (i / steps - 0.5) * n.width;
      const p: [number, number] = [n.x + Math.cos(n.angle) * d, n.y + Math.sin(n.angle) * d];
      // The next source tile knows nothing of this one's names.
      if (p[0] < gap || p[1] < gap || p[0] > full - gap || p[1] > full - gap) return false;
      pts.push(p);
    }
    const cell = (p: [number, number], dx = 0, dy = 0) => `${Math.floor(p[0] / gap) + dx},${Math.floor(p[1] / gap) + dy}`;
    for (const p of pts) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (cells.get(cell(p, dx, dy))?.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < gap)) return false;
    for (const p of pts) {
      const c = cell(p);
      const list = cells.get(c);
      if (list) list.push(p);
      else cells.set(c, [p]);
    }
    out.push(n);
    return true;
  };

  if (base) {
    const k = 2 ** (home.z - base.tile.z);
    for (const [layer, kind] of [['water', 'water'], ['land_use', 'green'], ['land', 'green']] as const) {
      const l = base.layers[layer];
      for (let i = 0; l && i < l.length; i++) {
        const f = l.feature(i);
        const text = f.properties['@name'];
        if (f.type !== 3 || typeof text !== 'string' || (kind === 'green' && !GREEN.test(`${String(f.properties.subtype)} ${String(f.properties.class)}`))) continue;
        const [x0, y0, x1, y1] = f.bbox();
        const s = (full * k) / f.extent;
        const font = `italic 500 ${12 * unit}px ${FAMILY}`;
        const width = measure(text, font);
        if ((x1 - x0) * s < width * 0.8 || (y1 - y0) * s < 26 * unit) continue;
        claim({ kind, text, font, width, angle: 0, x: ((x0 + x1) / 2) * s - (home.x - base.tile.x * k) * full, y: ((y0 + y1) / 2) * s - (home.y - base.tile.y * k) * full });
      }
    }
  }

  const layer = roads?.layers.segment;
  if (layer) {
    const pieces = new Map<string, [number, number][][]>();
    const lines = new Map<string, { text: string; pts: [number, number][]; length: number }[]>();
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const text = f.properties['@name'];
      const c = String(f.properties.class ?? '');
      if (typeof text !== 'string' || f.type !== 2 || !NAMED.some(([n, from]) => n === c && z >= from)) continue;
      const key = `${c}|${text}`;
      const list = pieces.get(key) ?? [];
      for (const ring of f.loadGeometry()) list.push(ring.map((p): [number, number] => [(p.x * full) / f.extent, (p.y * full) / f.extent]));
      pieces.set(key, list);
    }
    for (const [key, list] of pieces) {
      const cut = key.indexOf('|');
      const c = key.slice(0, cut);
      const joined = join(list).map((pts) => {
        let length = 0;
        for (let j = 1; j < pts.length; j++) length += Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]);
        return { text: key.slice(cut + 1), pts, length };
      });
      lines.set(c, [...(lines.get(c) ?? []), ...joined]);
    }
    for (const [c, , px] of NAMED) {
      const font = `500 ${px * unit}px ${FAMILY}`;
      const spots = new Map<string, [number, number][]>();
      for (const { text, pts, length } of (lines.get(c) ?? []).sort((a, b) => b.length - a.length)) {
        const width = measure(text, font);
        if (length < width * 1.1) continue;
        const often = Math.max(1, Math.floor(length / (520 * unit)));
        for (let r = 0; r < often; r++) {
          const mid = ((r + 0.5) / often) * length;
          const a = along(pts, mid - width / 2);
          const b = along(pts, mid + width / 2);
          // Only where the street runs straight enough for the text to stay on it.
          if (Math.hypot(b[0] - a[0], b[1] - a[1]) < width * 0.96) continue;
          let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
          if (angle > Math.PI / 2 || angle <= -Math.PI / 2) angle += angle > 0 ? -Math.PI : Math.PI;
          const [x, y] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const mine = spots.get(text) ?? [];
          if (mine.some((q) => Math.hypot(q[0] - x, q[1] - y) < 320 * unit)) continue;
          if (claim({ kind: 'road', text, font, width, angle, x, y })) spots.set(text, [...mine, [x, y]]);
        }
      }
    }
  }
  placed.set(key, out);
  while (placed.size > 24) placed.delete(placed.keys().next().value!);
  return out;
}

/** Streets come cut at every crossing. Puts pieces of one street that meet end to end back together. */
export function join(pieces: [number, number][][]): [number, number][][] {
  const at = (p: [number, number]) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  const ends = new Map<string, number[]>();
  pieces.forEach((p, i) => {
    for (const e of [at(p[0]), at(p[p.length - 1])]) ends.set(e, [...(ends.get(e) ?? []), i]);
  });
  const used = new Set<number>();
  const out: [number, number][][] = [];
  pieces.forEach((piece, i) => {
    if (used.has(i)) return;
    used.add(i);
    let line = piece;
    for (let side = 0; side < 2; side++) {
      for (;;) {
        const end = at(line[line.length - 1]);
        const next = ends.get(end)?.find((k) => !used.has(k));
        if (next === undefined) break;
        used.add(next);
        const p = pieces[next];
        line = [...line, ...(at(p[0]) === end ? p : [...p].reverse()).slice(1)];
      }
      line = [...line].reverse();
    }
    out.push(line);
  });
  return out;
}

function along(pts: [number, number][], d: number): [number, number] {
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (d <= l || i === pts.length - 1) {
      const t = l ? Math.max(0, Math.min(1, d / l)) : 0;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    }
    d -= l;
  }
  return pts[0];
}

/** Names that touch one tile, in that tile's pixels. */
export function placeNames(tile: TileId, size: number, base: Source | undefined, roads: Source | undefined, measure: Measure): Name[] {
  const home = (roads ?? base)?.tile;
  if (!home) return [];
  const k = 2 ** (tile.z - home.z);
  const dx = (tile.x - home.x * k) * size;
  const dy = (tile.y - home.y * k) * size;
  return layout(tile.z, size, base, roads, measure)
    .map((n) => ({ ...n, x: n.x - dx, y: n.y - dy }))
    .filter((n) => Math.abs(n.x - size / 2) < size / 2 + n.width / 2 + 12 && Math.abs(n.y - size / 2) < size / 2 + n.width / 2 + 12);
}
