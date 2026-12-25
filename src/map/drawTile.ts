import { VectorTile, type VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { TileId } from '@/core/geo';
import type { LonLat } from '@/core/types';
import { placeNames, type Name } from './names';

/** Vector data covering a tile, possibly from a lower zoom. */
export interface VectorSource {
  tile: TileId;
  data: ArrayBuffer;
}

export type Style = 'night' | 'map';

export interface TileInput {
  style: Style;
  tile: TileId;
  size: number;
  /** (grid × grid) elevations covering the tile edge to edge, or null when terrain is unavailable. */
  heights: Float32Array | null;
  grid: number;
  /** Coastlines and borders near the tile. */
  land: LonLat[][];
  borders: LonLat[][];
  base?: VectorSource;
  /** Streets with their classes and names, from neighbourhood scale on. */
  roads?: VectorSource;
  /** Coarser road tiles for wider views, the most detailed first. */
  network?: VectorSource[];
  buildings?: VectorSource;
}

type Rgb = [number, number, number];
type Ramp = [number, Rgb][];
interface Look {
  sea: Rgb;
  deep: Rgb;
  /** What sunlit slopes of the sea floor turn towards. */
  seaLight: Rgb;
  /** Land tints by elevation: 3 numbers for every 10 m from -50 m up. */
  tint: Float32Array;
  /** Strength of hill shading. */
  shade: number;
  contour: { colour: Rgb; strong: number; weak: number } | null;
  border: string;
  coast: string;
  green: string;
  water: string;
  stream: string;
  building: { fill: string; line: string } | null;
  rail: string;
  /** Fill, and the edge drawn around it, by class. */
  road: Record<string, [string, string?]>;
}
export const CONTOUR_STEP = [2000, 2000, 1000, 1000, 1000, 500, 500, 500, 200, 200, 100, 100, 50, 20, 20, 10, 10, 10, 10, 10];

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** One entry per 10 m keeps the pixel loop free of searches. */
function table(ramp: Ramp): Float32Array {
  const out: number[] = [];
  for (let h = -50; h <= 6500; h += 10) {
    let i = 0;
    while (i < ramp.length - 2 && h > ramp[i + 1][0]) i++;
    const [h0, a] = ramp[i];
    const [h1, b] = ramp[i + 1];
    out.push(...mix(a, b, (h - h0) / (h1 - h0)));
  }
  return new Float32Array(out);
}
const TINTS = 656;
/** Where the colour of an elevation starts in a tint table. */
const tint = (h: number): number => Math.max(0, Math.min(TINTS - 1, Math.round((h + 50) / 10))) * 3;

const same = (classes: string, look: [string, string?]) => Object.fromEntries(classes.split(' ').map((c) => [c, look]));
const LOOKS: Record<Style, Look> = {
  night: {
    sea: [13, 29, 36], deep: [7, 14, 18], seaLight: [40, 70, 82],
    tint: table([[-50, [24, 33, 31]], [80, [28, 38, 34]], [500, [38, 45, 37]], [1400, [54, 53, 42]], [2800, [78, 69, 55]], [4600, [120, 110, 96]], [6500, [160, 154, 145]]]),
    shade: 0.85, contour: { colour: [217, 142, 95], strong: 0.5, weak: 0.27 }, border: 'rgba(236,232,223,.26)', coast: 'rgba(217,142,95,.45)',
    green: 'rgba(147,184,120,.14)', water: '#12303b', stream: '#173a47', building: null, rail: '#4a3f3d',
    road: {
      motorway: ['#7d5f45'], trunk: ['#75593f'], primary: ['#6a5542'], secondary: ['#5c5144'], tertiary: ['#524c43'], ...same('residential living_street unclassified', ['#434442']), pedestrian: ['#4b4a44'], service: ['#393d3b'],
      track: ['#3b3e37'], footway: ['#3f4542'], path: ['#3f4540'], cycleway: ['#3d4745'], steps: ['#4a4a43'],
    },
  },
  map: {
    sea: [170, 211, 229], deep: [139, 188, 212], seaLight: [198, 226, 238],
    tint: table([[-50, [238, 240, 231]], [80, [243, 241, 235]], [500, [240, 237, 226]], [1400, [233, 226, 211]], [2800, [222, 213, 198]], [4600, [240, 238, 235]], [6500, [252, 252, 252]]]),
    shade: 0.34, contour: null, border: 'rgba(110,100,120,.6)', coast: 'rgba(96,150,178,.8)',
    green: '#cde5bb', water: '#a5d1e6', stream: '#a5d1e6', building: { fill: '#e2dcd1', line: '#cdc5b7' }, rail: '#b6b0ab',
    road: {
      motorway: ['#f3a95f', '#cf8237'], trunk: ['#f7be76', '#d3954a'], primary: ['#fbd983', '#d5b04f'], secondary: ['#fdf0ba', '#d6c583'], ...same('tertiary residential living_street unclassified', ['#ffffff', '#cfcac0']),
      pedestrian: ['#f1ebf4', '#d3cbd8'], service: ['#ffffff', '#dcd8d0'], track: ['#d8c8a6'], footway: ['#d9ccc0'], path: ['#d3c7b2'], cycleway: ['#c0cfe6'], steps: ['#d6b9aa'],
    },
  },
};

const mercatorY = (lat: number) => (1 - Math.asinh(Math.tan((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180)) / Math.PI) / 2;

/** Relief with contour lines. `mask` is non-zero on land. Runs per pixel, so it allocates nothing inside the loop. */
export function paintRelief(px: Uint8ClampedArray, size: number, tile: TileId, heights: Float32Array | null, grid: number, mask: Uint8ClampedArray, style: Style = 'night'): void {
  const { sea, deep: abyss, seaLight, tint: TINT, contour } = LOOKS[style];
  // Close up, elevation data shows roofs and quays as hills, which only makes a street map look dirty.
  const shade = LOOKS[style].shade * (style === 'map' ? Math.max(0.15, Math.min(1, (15 - tile.z) / 4)) : 1);
  const cells = grid - 1;
  const cell = new Int32Array(size + 1);
  const part = new Float32Array(size + 1);
  for (let x = 0; x <= size; x++) {
    const g = Math.min(cells - 1e-4, (x / size) * cells);
    cell[x] = Math.floor(g);
    part[x] = g - cell[x];
  }
  const fill = (row: Float32Array, y: number) => {
    const h = heights!;
    const top = cell[y] * grid;
    const fy = part[y];
    for (let x = 0; x <= size; x++) {
      const k = top + cell[x];
      const fx = part[x];
      const a = h[k] + (h[k + 1] - h[k]) * fx;
      const b = h[k + grid] + (h[k + grid + 1] - h[k + grid]) * fx;
      row[x] = a + (b - a) * fy;
    }
  };
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 0.5)) / 2 ** tile.z)));
  const metres = (40075017 * Math.cos(lat)) / 2 ** tile.z / size;
  const step = CONTOUR_STEP[tile.z] ?? 10;
  // Relief at small scales needs exaggeration to read at all.
  const relief = Math.min(9, Math.max(1.1, metres / 260)) * 0.9;
  const flat = tint(60);
  let row = new Float32Array(size + 1);
  let next = new Float32Array(size + 1);
  if (heights) fill(next, 0);
  for (let y = 0; y < size; y++) {
    [row, next] = [next, row];
    if (heights) fill(next, y + 1);
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const land = mask[i + 3] / 255;
      const h = heights ? row[x] : 0;
      let r: number;
      let g: number;
      let b: number;
      if (land < 0.5 && h <= 0.5) {
        const deep = heights ? Math.min(1, Math.sqrt(Math.max(0, -h) / 5000)) : 1;
        r = sea[0] + (abyss[0] - sea[0]) * deep;
        g = sea[1] + (abyss[1] - sea[1]) * deep;
        b = sea[2] + (abyss[2] - sea[2]) * deep;
        if (heights) {
          if (tile.z < 9) {
            const light = Math.min(0.5, ((row[x + 1] - h + next[x] - h) / metres) * relief * 0.5);
            if (light > 0) {
              r += (seaLight[0] - r) * light;
              g += (seaLight[1] - g) * light;
              b += (seaLight[2] - b) * light;
            }
          }
        } else if (land > 0) {
          r += (TINT[flat] - r) * land;
          g += (TINT[flat + 1] - g) * land;
          b += (TINT[flat + 2] - b) * land;
        }
      } else {
        const t = heights ? tint(h) : flat;
        r = TINT[t];
        g = TINT[t + 1];
        b = TINT[t + 2];
        if (heights) {
          const dx = row[x + 1] - h;
          const dy = next[x] - h;
          // Light from the north-west, as on printed maps.
          const k = 1 + Math.max(-0.75, Math.min(0.85, ((dx + dy) / metres) * relief)) * shade;
          r *= k;
          g *= k;
          b *= k;
          const slope = contour ? Math.sqrt(dx * dx + dy * dy) / step : 0;
          if (contour && slope > 0.004 && slope < 0.42) {
            const f = h / step;
            const line = Math.round(f);
            const a = Math.min(1, Math.max(0, 1.15 - Math.abs(f - line) / slope) * (line % 5 === 0 ? contour.strong : contour.weak) * Math.min(1, slope / 0.02) * Math.min(1, (0.42 - slope) / 0.15));
            if (a > 0 && line !== 0) {
              r += (contour.colour[0] - r) * a;
              g += (contour.colour[1] - g) * a;
              b += (contour.colour[2] - b) * a;
            }
          }
        }
      }
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = 255;
    }
  }
}

const parsed = new Map<string, VectorTile>();
/** Neighbouring tiles share one parent, so its parsed form is kept for a while. */
function vectorTile(kind: string, s: VectorSource): VectorTile {
  const key = `${kind}/${s.tile.z}/${s.tile.x}/${s.tile.y}`;
  let v = parsed.get(key);
  if (!v) {
    v = new VectorTile(new PbfReader(new Uint8Array(s.data)));
    parsed.set(key, v);
    while (parsed.size > 10) parsed.delete(parsed.keys().next().value!);
  }
  return v;
}

const GREEN = /park|grass|garden|forest|wood|meadow|cemetery|golf|pitch|playground|orchard|recreation|nature/;
/** Drawn width in metres. */
const WIDTH: Record<string, number> = {
  motorway: 12, trunk: 11, primary: 10, secondary: 8, tertiary: 7, residential: 5.5, living_street: 5, unclassified: 5, pedestrian: 4.5, service: 3, track: 2.2, footway: 1.5, path: 1.4, cycleway: 1.8, steps: 1.8,
};
const ORDER = ['track', 'path', 'footway', 'cycleway', 'steps', 'service', 'pedestrian', 'living_street', 'unclassified', 'residential', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway'];

const chosen = new WeakMap<VectorTileLayer, number[]>();
/** The areas of a layer worth drawing. A dense tile holds tens of thousands of trees and signs between them. */
function areas(layer: VectorTileLayer, green: boolean): number[] {
  let list = chosen.get(layer);
  if (!list) {
    list = [];
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      if (f.type === 3 && (!green || GREEN.test(`${String(f.properties.subtype ?? '')} ${String(f.properties.class ?? '')}`))) list.push(i);
    }
    chosen.set(layer, list);
  }
  return list;
}

interface Lines {
  /** Bounds of each line, four numbers, in tile units. */
  boxes: Float32Array;
  /** Where each line starts in xy; one more entry marks the end. */
  starts: Uint32Array;
  xy: Float32Array;
}
const networks = new Map<string, Lines>();

/** All roads of a coarse tile. Dozens of finer tiles draw from the same one, so it is unpacked once. */
function network(s: VectorSource): Lines {
  const key = `${s.tile.z}/${s.tile.x}/${s.tile.y}`;
  const known = networks.get(key);
  if (known) return known;
  const boxes: number[] = [];
  const starts: number[] = [0];
  const xy: number[] = [];
  const layer = new VectorTile(new PbfReader(new Uint8Array(s.data))).layers.segment;
  for (let i = 0; layer && i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 2 || (f.properties.subtype && f.properties.subtype !== 'road')) continue;
    for (const line of f.loadGeometry()) {
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of line) {
        const [x, y] = [p.x / f.extent, p.y / f.extent];
        xy.push(x, y);
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      boxes.push(x0, y0, x1, y1);
      starts.push(xy.length);
    }
  }
  const out = { boxes: new Float32Array(boxes), starts: new Uint32Array(starts), xy: new Float32Array(xy) };
  networks.set(key, out);
  while (networks.size > 8) networks.delete(networks.keys().next().value!);
  return out;
}

/** Line widths in pixels of a 512-pixel tile, by zoom: other roads, primary roads, motorways. */
const NETWORK_WIDTH: Record<number, [number, number, number]> = {
  6: [0, 0, 0.9], 7: [0, 0, 1.3], 8: [0, 0.8, 1.6], 9: [0, 1.1, 2.2], 10: [0.7, 1.7, 2.6], 11: [0.9, 2, 3], 12: [1.3, 2.8, 4], 13: [2.6, 4.4, 5.6],
};

/** Which lines of a tile run along one of a coarser tile's lines, whose points are rounded to `reach`. */
function runsAlong(own: Lines, tile: TileId, coarse: Lines, from: TileId, reach: number): Uint8Array {
  const k = 2 ** (from.z - tile.z);
  const [ox, oy] = [tile.x * k - from.x, tile.y * k - from.y];
  const cells = new Map<number, number[]>();
  const cellOf = (x: number, y: number) => Math.floor(x / reach) * 100_003 + Math.floor(y / reach);
  for (let n = 0; n < coarse.starts.length - 1; n++) {
    const b = n * 4;
    if (coarse.boxes[b + 2] < ox - reach || coarse.boxes[b] > ox + k + reach || coarse.boxes[b + 3] < oy - reach || coarse.boxes[b + 1] > oy + k + reach) continue;
    for (let j = coarse.starts[n] + 2; j < coarse.starts[n + 1]; j += 2) {
      const [ax, ay, bx, by] = [coarse.xy[j - 2], coarse.xy[j - 1], coarse.xy[j], coarse.xy[j + 1]];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / reach));
      let last = NaN;
      for (let i = 0; i <= steps; i++) {
        const c = cellOf(ax + ((bx - ax) * i) / steps, ay + ((by - ay) * i) / steps);
        if (c === last) continue;
        last = c;
        const list = cells.get(c);
        if (list) list.push(j);
        else cells.set(c, [j]);
      }
    }
  }
  const near = (x: number, y: number, dx: number, dy: number): boolean => {
    for (let cx = -1; cx <= 1; cx++) {
      for (let cy = -1; cy <= 1; cy++) {
        for (const j of cells.get(cellOf(x + cx * reach, y + cy * reach)) ?? []) {
          const [ax, ay] = [coarse.xy[j - 2], coarse.xy[j - 1]];
          const [ex, ey] = [coarse.xy[j] - ax, coarse.xy[j + 1] - ay];
          const length = Math.hypot(ex, ey);
          if (!length || Math.abs(ex * dy - ey * dx) > 0.42 * length) continue; // more than 25 degrees apart
          const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (length * length)));
          if (Math.hypot(x - ax - ex * t, y - ay - ey * t) < reach) return true;
        }
      }
    }
    return false;
  };
  const out = new Uint8Array(own.starts.length - 1);
  for (let n = 0; n < out.length; n++) {
    const pieces = (own.starts[n + 1] - own.starts[n]) / 2 - 1;
    const step = Math.max(1, Math.floor(pieces / 6));
    let [hits, tries] = [0, 0];
    for (let i = 0; i < pieces; i += step) {
      const j = own.starts[n] + i * 2;
      const [ax, ay, bx, by] = [own.xy[j], own.xy[j + 1], own.xy[j + 2], own.xy[j + 3]];
      const length = Math.hypot(bx - ax, by - ay);
      if (!length) continue;
      tries++;
      if (near(ox + ((ax + bx) / 2) * k, oy + ((ay + by) / 2) * k, (bx - ax) / length, (by - ay) / length)) hits++;
    }
    out[n] = tries > 0 && hits >= tries * 0.75 ? 1 : 0;
  }
  return out;
}

/**
 * Roads on views wider than a neighbourhood. Overture's coarse tiles merge roads and drop their class, but
 * each class enters at a fixed zoom: motorways by 6, primary roads at 7. So the zoom of the tile a line is
 * in tells how important it is. From 8 on railways are mixed in unmarked, so the rest gets one plain colour.
 */
function drawNetwork(g: OffscreenCanvasRenderingContext2D, input: TileInput): void {
  const { tile, size } = input;
  const look = LOOKS[input.style];
  const [main, ...coarser] = input.network!;
  const paths = [new Path2D(), new Path2D(), new Path2D()];
  const rankOf = (s: TileId) => (s.z <= 6 ? 2 : s.z <= 7 ? 1 : 0);
  const add = (s: VectorSource, rank: (line: number) => number) => {
    const lines = network(s);
    const k = 2 ** (tile.z - s.tile.z);
    const [dx, dy] = [(s.tile.x * k - tile.x) * size, (s.tile.y * k - tile.y) * size];
    const full = size * k;
    for (let n = 0; n < lines.starts.length - 1; n++) {
      const b = n * 4;
      if (lines.boxes[b + 2] * full + dx < -8 || lines.boxes[b] * full + dx > size + 8 || lines.boxes[b + 3] * full + dy < -8 || lines.boxes[b + 1] * full + dy > size + 8) continue;
      const path = paths[rank(n)];
      for (let j = lines.starts[n]; j < lines.starts[n + 1]; j += 2) {
        const [x, y] = [lines.xy[j] * full + dx, lines.xy[j + 1] * full + dy];
        if (j === lines.starts[n]) path.moveTo(x, y);
        else path.lineTo(x, y);
      }
    }
  };
  if (main.tile.z === tile.z && tile.z >= 11) {
    // Here the coarse lines are too rough to draw, but good enough to recognise the same road by.
    const own = network(main);
    const along = coarser.map((c) => ({ rank: rankOf(c.tile), lines: runsAlong(own, tile, network(c), c.tile, (c.tile.z === 9 ? 1.3 : 0.8) / 4096) }));
    // Side streets next to a main road would pass too, but the zoom 9 tile, where there is one, doesn't have them.
    const [sharp, rough] = [along.filter((a) => a.rank === 0), along.filter((a) => a.rank > 0)];
    add(main, (n) => (sharp.every((a) => a.lines[n]) ? rough.reduce((best, a) => (a.lines[n] ? Math.max(best, a.rank) : best), 0) : 0));
  } else for (const s of input.network!) add(s, () => rankOf(s.tile));

  g.lineCap = g.lineJoin = 'round';
  const colours = [look.road.tertiary, look.road.primary, look.road.motorway];
  const widths = NETWORK_WIDTH[tile.z].map((w) => (w * size) / 512);
  for (const edge of [true, false]) {
    paths.forEach((path, i) => {
      const colour = colours[i][edge ? 1 : 0];
      if (!colour || !widths[i]) return;
      g.strokeStyle = colour;
      g.lineWidth = widths[i] + (edge ? size / 400 : 0);
      g.stroke(path);
    });
  }
}

function drawVectors(g: OffscreenCanvasRenderingContext2D, input: TileInput): void {
  const { tile, size } = input;
  const look = LOOKS[input.style];
  const frame = (s: TileId, extent: number) => {
    const k = 2 ** (tile.z - s.z);
    const scale = (size * k) / extent;
    return { scale, dx: (s.x * k - tile.x) * size, dy: (s.y * k - tile.y) * size };
  };
  const trace = (layer: VectorTileLayer, i: number, s: TileId): boolean => {
    const f = layer.feature(i);
    const { scale, dx, dy } = frame(s, f.extent);
    const [x0, y0, x1, y1] = f.bbox();
    if (x1 * scale + dx < -20 || x0 * scale + dx > size + 20 || y1 * scale + dy < -20 || y0 * scale + dy > size + 20) return false;
    for (const ring of f.loadGeometry()) ring.forEach((p, k) => (k ? g.lineTo(p.x * scale + dx, p.y * scale + dy) : g.moveTo(p.x * scale + dx, p.y * scale + dy)));
    return true;
  };
  if (input.base) {
    const v = vectorTile('base', input.base);
    const fill = (name: string, colour: string, green: boolean) => {
      const layer = v.layers[name];
      if (!layer) return;
      g.beginPath();
      let any = false;
      for (const i of areas(layer, green)) any = trace(layer, i, input.base!.tile) || any;
      if (any) {
        g.fillStyle = colour;
        g.fill('nonzero');
      }
    };
    fill('land_use', look.green, true);
    fill('land', look.green, true);
    fill('water', look.water, false);
    const water = v.layers.water;
    if (water) {
      g.beginPath();
      for (let i = 0; i < water.length; i++) if (water.feature(i).type === 2) trace(water, i, input.base.tile);
      g.strokeStyle = look.stream;
      g.lineWidth = Math.max(1, size / 300);
      g.stroke();
    }
  }
  if (input.buildings && look.building) {
    const layer = vectorTile('buildings', input.buildings).layers.building;
    g.beginPath();
    let any = false;
    for (let i = 0; layer && i < layer.length; i++) if (layer.feature(i).type === 3 && !layer.feature(i).properties.is_underground) any = trace(layer, i, input.buildings.tile) || any;
    if (any) {
      g.fillStyle = look.building.fill;
      g.fill('nonzero');
      g.strokeStyle = look.building.line;
      g.lineWidth = size / 512;
      g.stroke();
    }
  }
  if (input.network?.length) drawNetwork(g, input);
  if (input.roads) {
    const layer = vectorTile('roads', input.roads).layers.segment;
    if (!layer) return;
    const byClass = new Map<string, number[]>();
    for (let i = 0; i < layer.length; i++) {
      const p = layer.feature(i).properties;
      const c = p.subtype === 'rail' ? 'rail' : String(p.class ?? '');
      if (p.class === 'subway' || /tunnel/.test(String(p.road_flags ?? '')) || (p.subtype && p.subtype !== 'road' && p.subtype !== 'rail')) continue;
      const same = byClass.get(c);
      if (same) same.push(i);
      else byClass.set(c, [i]);
    }
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 0.5)) / 2 ** tile.z)));
    const perMetre = (size * 2 ** tile.z) / (40075017 * Math.cos(lat));
    g.lineCap = g.lineJoin = 'round';
    const shown = ['rail', ...ORDER].filter((c) => byClass.has(c) && (tile.z > 14 || (WIDTH[c] ?? 3) >= 3)); // paths only clutter wider views
    const width = (metres: number) => Math.max((metres > 9 ? 3 : metres > 6 ? 2 : 1.2) * (size / 512), metres * perMetre);
    const line = (c: string, colour: string, wide: number) => {
      g.beginPath();
      for (const i of byClass.get(c)!) trace(layer, i, input.roads!.tile);
      g.strokeStyle = colour;
      g.lineWidth = wide;
      g.stroke();
    };
    // All edges first, so streets join instead of crossing each other's outlines.
    for (const c of shown) {
      const edge = look.road[c]?.[1];
      if (edge) line(c, edge, width(WIDTH[c]) + size / 300);
    }
    for (const c of shown) line(c, c === 'rail' ? look.rail : look.road[c][0], width(WIDTH[c] ?? 1.6));
  }
}

/** Draws one map tile: relief, coast, and from street scale on, water, green, buildings, roads and names. */
export function drawTile(input: TileInput): OffscreenCanvas {
  const { tile, size } = input;
  const canvas = new OffscreenCanvas(size, size);
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const n = 2 ** tile.z;
  const x = (lon: number) => (((lon + 180) / 360) * n - tile.x) * size;
  const y = (lat: number) => (mercatorY(lat) * n - tile.y) * size;
  const line = (pts: LonLat[]) => pts.forEach((p, i) => (i ? g.lineTo(x(p[0]), y(p[1])) : g.moveTo(x(p[0]), y(p[1]))));
  g.fillStyle = '#fff';
  g.beginPath();
  for (const ring of input.land) line(ring);
  g.fill('evenodd');
  const image = g.getImageData(0, 0, size, size);
  paintRelief(image.data, size, tile, input.heights, input.grid, new Uint8ClampedArray(image.data), input.style);
  g.putImageData(image, 0, 0);
  if (input.borders.length) {
    g.beginPath();
    for (const b of input.borders) line(b);
    g.strokeStyle = LOOKS[input.style].border;
    g.lineWidth = Math.max(1, size / 256);
    if (input.style === 'night') g.setLineDash([size / 64, size / 85]);
    g.stroke();
    g.setLineDash([]);
  }
  if (!input.heights && tile.z < 9) {
    g.beginPath();
    for (const ring of input.land) line(ring);
    g.strokeStyle = LOOKS[input.style].coast;
    g.lineWidth = Math.max(1, size / 300);
    g.stroke();
  }
  drawVectors(g, input);
  drawNames(g, input);
  return canvas;
}

const INK: Record<Style | 'photo', Record<Name['kind'], [string, string]>> = {
  map: { road: ['#57534c', 'rgba(255,255,255,.95)'], green: ['#4f7a3a', 'rgba(236,246,228,.9)'], water: ['#3f7d9b', 'rgba(214,236,245,.9)'] },
  night: { road: ['#b9b2a3', 'rgba(13,18,17,.9)'], green: ['#8fae7a', 'rgba(13,18,17,.9)'], water: ['#6fa3b8', 'rgba(9,22,28,.9)'] },
  photo: { road: ['#ffffff', 'rgba(10,14,14,.75)'], green: ['#e4f4d5', 'rgba(10,14,14,.75)'], water: ['#d5edf7', 'rgba(10,14,14,.75)'] },
};

/** Street, park and water names. */
export function drawNames(g: OffscreenCanvasRenderingContext2D, input: Pick<TileInput, 'tile' | 'size' | 'base' | 'roads'> & { style: Style | 'photo' }): void {
  const { tile, size } = input;
  if (tile.z < 13) return;
  const base = input.base && { tile: input.base.tile, layers: vectorTile('base', input.base).layers };
  const roads = input.roads && { tile: input.roads.tile, layers: vectorTile('roads', input.roads).layers };
  const names = placeNames(tile, size, base, roads, (text, font) => ((g.font = font), g.measureText(text).width));
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  for (const n of names) {
    const [ink, halo] = INK[input.style][n.kind];
    g.save();
    g.translate(n.x, n.y);
    g.rotate(n.angle);
    g.font = n.font;
    g.lineWidth = (3.4 * size) / 512;
    g.strokeStyle = halo;
    g.strokeText(n.text, 0, 0);
    g.fillStyle = ink;
    g.fillText(n.text, 0, 0);
    g.restore();
  }
}
