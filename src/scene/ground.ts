import * as THREE from 'three';
import { type LocalFrame, lonLatToTile, tileToLonLat } from '@/core/geo';
import type { LonLat } from '@/core/types';
import { sharpPhotoAt } from '@/map/imagery';
import type { MapTiles } from '@/map/mapTiles';
import type { TileStyle } from '@/map/tileMaker';
import type { ProfileName } from '@/quality/RenderingQualityManager';

export interface GroundSheet {
  texture: THREE.Texture;
  /** Half the side of the square it covers around the scene's origin, metres. */
  half: number;
}
export interface Ground {
  kind: 'photo' | 'map';
  near: GroundSheet;
  far: GroundSheet;
  credit: string;
}

/** Pixels across the near and the far sheet. */
const SIZE: Record<ProfileName, [number, number]> = { low: [1024, 512], balanced: [2048, 1024], high: [4096, 2048] };
const MAP_CREDIT = 'Map © OpenStreetMap contributors, Overture Maps Foundation';

/** Zoom whose 512-pixel tiles come closest to the wanted resolution. */
export function zoomFor(lat: number, metresPerPixel: number, max: number): number {
  return Math.max(3, Math.min(max, Math.round(Math.log2((40_075_017 * Math.cos((lat * Math.PI) / 180)) / 512 / metresPerPixel))));
}

async function sheet(tiles: MapTiles, style: TileStyle, frame: LocalFrame, half: number, px: number, anisotropy: number, signal: AbortSignal): Promise<GroundSheet> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = px;
  const g = canvas.getContext('2d')!;
  const z = zoomFor(frame.origin[1], (2 * half) / px, style === 'map' ? 18 : 19);
  const from = lonLatToTile(frame.toLonLat([-half, half]), z);
  const to = lonLatToTile(frame.toLonLat([half, -half]), z);
  const k = px / (2 * half);
  const place = (at: LonLat): [number, number] => {
    const [x, y] = frame.toLocal(at);
    return [(x + half) * k, (half - y) * k];
  };
  const jobs: Promise<void>[] = [];
  for (let x = from.x; x <= to.x; x++) {
    for (let y = from.y; y <= to.y; y++) {
      const tile = { z, x, y };
      jobs.push(
        tiles.picture(tile, style, signal).then(({ image, streets, sharp }) => {
          // An empty map or a blurred photo is worse than the plain ground it would replace.
          if (style === 'map' ? streets === false : sharp === false) throw new Error('The ground picture is incomplete.');
          const [x0, y0] = place(tileToLonLat(tile)).map(Math.round);
          const [x1, y1] = place(tileToLonLat(tile, 1, 1)).map(Math.round);
          g.drawImage(image, x0, y0, x1 - x0, y1 - y0);
          image.close();
        }),
      );
    }
  }
  await Promise.all(jobs);
  signal.throwIfAborted();
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;
  return { texture, half };
}

export function disposeGround(g: Ground | null): void {
  g?.near.texture.dispose();
  g?.far.texture.dispose();
}

/**
 * Fetches the picture under a 3D area. The street map is usually there first and is handed over at once; an
 * aerial photo replaces it when it arrives. Says whether the best one came: if not, it is worth trying again later.
 */
export async function loadGround(tiles: MapTiles, wish: 'auto' | 'map', frame: LocalFrame, radius: number, profile: { name: ProfileName; anisotropy: number }, signal: AbortSignal, use: (ground: Ground) => void): Promise<boolean> {
  const source = wish === 'auto' ? sharpPhotoAt(frame.origin) : null;
  const [near, far] = SIZE[profile.name];
  let photoShown = false;
  const load = async (kind: Ground['kind'], credit: string): Promise<boolean> => {
    const style = kind === 'photo' ? 'photo-bare' : 'map';
    const parts = await Promise.allSettled([sheet(tiles, style, frame, radius + 150, near, profile.anisotropy, signal), sheet(tiles, style, frame, radius * 6, far, profile.anisotropy, signal)]);
    const [a, b] = parts;
    if (!signal.aborted && !photoShown && a.status === 'fulfilled' && b.status === 'fulfilled') {
      photoShown = kind === 'photo';
      use({ kind, near: a.value, far: b.value, credit });
      return true;
    }
    for (const p of parts) if (p.status === 'fulfilled') p.value.texture.dispose();
    return false;
  };
  const [map, photo] = await Promise.all([load('map', MAP_CREDIT), source ? load('photo', `${source.attribution}, also on roofs`) : null]);
  return photo ?? map;
}
