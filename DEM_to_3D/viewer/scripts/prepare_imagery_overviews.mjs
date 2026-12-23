/**
 * Write a half-size overview beside each prepared image and record it in imagery.json and the
 * scenario manifest. Maps open with the overview and fetch the original only when zoomed in.
 * Usage: node scripts/prepare_imagery_overviews.mjs [manifest path under public]
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const pub = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const manifestPath = join(pub, process.argv[2] ?? 'scenarios/che-tao/v0.3/manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const catalogPath = join(pub, manifest.analysisImagery.url);
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
const describe = (bytes) => ({
  byteLength: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex')
});

const rasters = catalog.layers.flatMap((layer) =>
  layer.kind === 'sar' ? Object.values(layer.modes) : layer.mosaic ? [layer.mosaic] : layer.parts
);
for (const raster of rasters)
  for (const view of [raster.terrain, raster.web]) {
    const width = Math.round(view.width / 2);
    const bytes = await sharp(join(dirname(catalogPath), view.url))
      .resize({ width })
      .webp({ quality: 78, alphaQuality: 90, effort: 6 })
      .toBuffer();
    const url = view.url.replace(/\.webp$/, '.overview.webp');
    await writeFile(join(dirname(catalogPath), url), bytes);
    view.overview = { url, ...describe(bytes), width };
  }
const text = Buffer.from(JSON.stringify(catalog, null, 1));
await writeFile(catalogPath, text);
Object.assign(manifest.analysisImagery, describe(text));
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`${rasters.length * 2} overviews written`);
