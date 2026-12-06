import { writeDicomInstance, randomUid } from './dicom-writer';
import { createScene, drawLabel, drawScene, GLASS, type Scene } from './scene';
import { writeTiff, type TiffImageSpec } from './tiff-writer';

export { writeTiff, type TiffImageSpec } from './tiff-writer';
export { writeDicomInstance, randomUid, type DicomInstanceSpec } from './dicom-writer';
export { createScene, drawScene, type Scene } from './scene';

export interface SyntheticSlideOptions {
  /** Level-0 size. Default 12000×9000 (432 tiles at level 0). */
  width?: number;
  height?: number;
  tileSize?: number;
  /** Size ratio between consecutive levels. Default 4 (like Aperio). */
  levelFactor?: number;
  /** JPEG quality 0–1. Default 0.85. */
  quality?: number;
  /** Microns per pixel at level 0. Default 0.25 (≈40×). */
  mpp?: number;
  seed?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface SyntheticSlide {
  /** Aperio-style SVS: tiled JPEG pyramid + thumbnail, label and macro. */
  svs: File;
  /** DICOM WSI: one instance per level plus label and overview. */
  dicom: File[];
}

type Canvas2D = OffscreenCanvasRenderingContext2D;

function canvas(width: number, height: number) {
  if (typeof OffscreenCanvas === 'undefined') throw new Error('Synthetic slides need OffscreenCanvas (run in a browser)');
  const c = new OffscreenCanvas(width, height);
  return { canvas: c, ctx: c.getContext('2d') as Canvas2D };
}

async function encode(c: OffscreenCanvas, quality: number): Promise<Uint8Array> {
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality });
  return new Uint8Array(await blob.arrayBuffer());
}

async function renderJpeg(width: number, height: number, quality: number, draw: (ctx: Canvas2D) => void) {
  const { canvas: c, ctx } = canvas(width, height);
  draw(ctx);
  return encode(c, quality);
}

function drawMacro(ctx: Canvas2D, scene: Scene, w: number, h: number) {
  ctx.fillStyle = '#d9dcde';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = GLASS;
  ctx.fillRect(w * 0.27, h * 0.04, w * 0.71, h * 0.92);
  // label area
  ctx.save();
  ctx.translate(w * 0.02, h * 0.06);
  drawLabel(ctx, Math.round(w * 0.23), Math.round(h * 0.88));
  ctx.restore();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // tissue, fitted into the glass area
  const areaW = w * 0.67;
  const areaH = h * 0.84;
  const downsample = Math.max(scene.width / areaW, scene.height / areaH);
  const tissue = new OffscreenCanvas(Math.ceil(scene.width / downsample), Math.ceil(scene.height / downsample));
  drawScene(tissue.getContext('2d') as Canvas2D, scene, 0, 0, tissue.width, tissue.height, downsample);
  ctx.drawImage(tissue, w * 0.29 + (areaW - tissue.width) / 2, h * 0.08 + (areaH - tissue.height) / 2);
}

function rawRgb(ctx: Canvas2D, w: number, h: number, rowsPerStrip: number): Uint8Array[] {
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const strips: Uint8Array[] = [];
  for (let y = 0; y < h; y += rowsPerStrip) {
    const rows = Math.min(rowsPerStrip, h - y);
    const strip = new Uint8Array(w * rows * 3);
    for (let i = 0; i < w * rows; i++) {
      const s = (y * w + i) * 4;
      strip[i * 3] = rgba[s];
      strip[i * 3 + 1] = rgba[s + 1];
      strip[i * 3 + 2] = rgba[s + 2];
    }
    strips.push(strip);
  }
  return strips;
}

/**
 * Generates a synthetic H&E-looking whole-slide image in the browser, both as an
 * Aperio-style SVS file and as a DICOM WSI file set sharing the same JPEG tiles.
 * No real patient data, so it is safe to publish in demos and tests.
 */
export async function generateSyntheticSlide(options: SyntheticSlideOptions = {}): Promise<SyntheticSlide> {
  const {
    width = 12000,
    height = 9000,
    tileSize = 512,
    levelFactor = 4,
    quality = 0.85,
    mpp = 0.25,
    seed = 7,
    onProgress,
    signal,
  } = options;
  const scene = createScene(width, height, seed);

  const levels: { width: number; height: number; downsample: number }[] = [];
  for (let d = 1; ; d *= levelFactor) {
    const w = Math.ceil(width / d);
    const h = Math.ceil(height / d);
    levels.push({ width: w, height: h, downsample: d });
    if (Math.max(w, h) <= tileSize * 2) break;
  }
  const grids = levels.map((l) => ({ across: Math.ceil(l.width / tileSize), down: Math.ceil(l.height / tileSize) }));
  const total = grids.reduce((n, g) => n + g.across * g.down, 0) + 3;
  let done = 0;
  const tick = () => onProgress?.(++done, total);

  // Encode every tile once; both formats reuse the bytes.
  const pool = Array.from({ length: 4 }, () => canvas(tileSize, tileSize));
  const tiles: Uint8Array[][] = [];
  for (const [li, level] of levels.entries()) {
    const { across, down } = grids[li];
    const out: Uint8Array[] = new Array(across * down);
    let next = 0;
    await Promise.all(
      pool.map(async ({ canvas: c, ctx }) => {
        while (next < out.length) {
          signal?.throwIfAborted();
          const index = next++;
          const col = index % across;
          const row = Math.floor(index / across);
          drawScene(ctx, scene, col * tileSize, row * tileSize, tileSize, tileSize, level.downsample);
          out[index] = await encode(c, quality);
          tick();
        }
      }),
    );
    tiles.push(out);
  }

  const thumbWidth = 1024;
  const thumbHeight = Math.round((height / width) * thumbWidth);
  const thumbnail = await renderJpeg(thumbWidth, thumbHeight, quality, (ctx) =>
    drawScene(ctx, scene, 0, 0, thumbWidth, thumbHeight, width / thumbWidth),
  );
  tick();
  const labelSize = 400;
  const { ctx: labelCtx, canvas: labelCanvas } = canvas(labelSize, labelSize);
  drawLabel(labelCtx, labelSize, labelSize);
  const labelStrips = rawRgb(labelCtx, labelSize, labelSize, 64);
  const labelJpeg = await encode(labelCanvas, 0.92);
  tick();
  const macroWidth = 1280;
  const macroHeight = 432;
  const macro = await renderJpeg(macroWidth, macroHeight, quality, (ctx) => drawMacro(ctx, scene, macroWidth, macroHeight));
  tick();

  // ------------------------------------------------------------------ SVS
  const prefix = 'Aperio Image Library v12.0.16 (wsi-preview synthetic)\r\n';
  const base = `${width}x${height} [0,0 ${width}x${height}] (${tileSize}x${tileSize})`;
  const levelSpec = (i: number): TiffImageSpec => ({
    width: levels[i].width,
    height: levels[i].height,
    tileSize,
    chunks: tiles[i],
    compression: 7,
    photometric: 6,
    description:
      i === 0
        ? `${prefix}${base} JPEG/RGB Q=${Math.round(quality * 100)}|AppMag = 40|MPP = ${mpp.toFixed(4)}|Filename = synthetic|Title = Synthetic H&E slide`
        : `${prefix}${base} -> ${levels[i].width}x${levels[i].height} JPEG/RGB Q=${Math.round(quality * 100)}`,
  });
  const images: TiffImageSpec[] = [
    levelSpec(0),
    {
      width: thumbWidth,
      height: thumbHeight,
      rowsPerStrip: thumbHeight,
      chunks: [thumbnail],
      compression: 7,
      photometric: 6,
      description: `${prefix}${base} -> ${thumbWidth}x${thumbHeight} JPEG/RGB Q=${Math.round(quality * 100)}`,
    },
    ...levels.slice(1).map((_, i) => levelSpec(i + 1)),
    {
      width: labelSize,
      height: labelSize,
      rowsPerStrip: 64,
      chunks: labelStrips,
      compression: 1,
      photometric: 2,
      newSubfileType: 1,
      description: `${prefix}label ${labelSize}x${labelSize}`,
    },
    {
      width: macroWidth,
      height: macroHeight,
      rowsPerStrip: macroHeight,
      chunks: [macro],
      compression: 7,
      photometric: 6,
      newSubfileType: 9,
      description: `${prefix}macro ${macroWidth}x${macroHeight}`,
    },
  ];
  const svs = new File(writeTiff(images) as BlobPart[], 'synthetic.svs', { type: 'image/tiff' });

  // ---------------------------------------------------------------- DICOM
  const studyUid = randomUid();
  const seriesUid = randomUid();
  const frameOfReferenceUid = randomUid();
  const common = { studyUid, seriesUid, frameOfReferenceUid };
  const dicom: File[] = levels.map((level, i) => {
    const parts = writeDicomInstance({
      ...common,
      kind: 'VOLUME',
      derived: i > 0,
      instanceNumber: i + 1,
      totalWidth: level.width,
      totalHeight: level.height,
      tileWidth: tileSize,
      tileHeight: tileSize,
      frames: tiles[i],
      pixelSpacingMm: (mpp * level.downsample) / 1000,
      emptyOffsetTable: i % 2 === 1,
    });
    return new File(parts as BlobPart[], `level-${i}.dcm`, { type: 'application/dicom' });
  });
  dicom.push(
    new File(
      writeDicomInstance({
        ...common,
        kind: 'LABEL',
        instanceNumber: levels.length + 1,
        totalWidth: labelSize,
        totalHeight: labelSize,
        tileWidth: labelSize,
        tileHeight: labelSize,
        frames: [labelJpeg],
      }) as BlobPart[],
      'label.dcm',
      { type: 'application/dicom' },
    ),
    new File(
      writeDicomInstance({
        ...common,
        kind: 'OVERVIEW',
        instanceNumber: levels.length + 2,
        totalWidth: macroWidth,
        totalHeight: macroHeight,
        tileWidth: macroWidth,
        tileHeight: macroHeight,
        frames: [macro],
      }) as BlobPart[],
      'overview.dcm',
      { type: 'application/dicom' },
    ),
  );
  return { svs, dicom };
}
