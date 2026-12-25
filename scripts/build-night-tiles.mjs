// Draws the whole-Earth night tiles (zoom 0-4) into public/night, with the app's own drawing code.
// Needs a browser and the elevation service: npm run build && npm run data:night
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { preview } from 'vite';

const ZOOM = 4;
const server = await preview({ preview: { port: 4199 } });
const proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: 'localhost' };
const browser = await chromium.launch({ proxy: proxy || undefined });
try {
  const page = await browser.newPage();
  await page.goto('http://localhost:4199/');
  await page.waitForFunction(() => window.worldwalk?.services);
  const jobs = [];
  for (let z = 0; z <= ZOOM; z++) for (let x = 0; x < 2 ** z; x++) for (let y = 0; y < 2 ** z; y++) jobs.push([z, x, y]);
  let bytes = 0;
  const next = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const [z, x, y] = job;
      const base64 = await page.evaluate(async (tile) => {
        const { image, terrain } = await window.worldwalk.services.terrain.picture(tile, 512, false);
        if (!terrain) throw new Error(`No elevation for ${JSON.stringify(tile)}`);
        const canvas = new OffscreenCanvas(512, 512);
        canvas.getContext('2d').drawImage(image, 0, 0);
        const data = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 })).arrayBuffer());
        let text = '';
        for (const b of data) text += String.fromCharCode(b);
        return btoa(text);
      }, { z, x, y });
      const file = Buffer.from(base64, 'base64');
      bytes += file.length;
      mkdirSync(`public/night/${z}/${x}`, { recursive: true });
      writeFileSync(`public/night/${z}/${x}/${y}.webp`, file);
    }
  };
  await Promise.all([next(), next(), next(), next()]);
  console.log(`public/night: ${(bytes / 1e6).toFixed(1)} MB`);
} finally {
  await browser.close();
  await new Promise((done) => server.httpServer.close(done));
}
