// Procedural, vector "H&E-like" tissue that can be drawn at any scale, so every pyramid
// level is rendered crisply without ever holding the full-resolution image in memory.

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface Scene {
  width: number;
  height: number;
  tissue: { path: Path2D; fill: string; edge: string }[];
  stroma: { path: Path2D; width: number; color: string }[];
  glands: { x: number; y: number; rx: number; ry: number; angle: number }[];
  /** x, y, radius, shade (0–1) per nucleus, bucketed on a grid for fast culling. */
  buckets: Map<number, Float32Array>;
  bucketSize: number;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createScene(width: number, height: number, seed = 7): Scene {
  const random = rng(seed);
  const unit = Math.min(width, height);
  const tissue: Scene['tissue'] = [];
  const shapes: { cx: number; cy: number; radius: (angle: number) => number }[] = [];

  const blobCount = 3 + Math.floor(random() * 2);
  for (let b = 0; b < blobCount; b++) {
    const cx = width * (0.18 + 0.64 * ((b + 0.5) / blobCount)) + (random() - 0.5) * width * 0.08;
    const cy = height * (0.3 + random() * 0.4);
    const base = unit * (0.16 + random() * 0.1);
    const harmonics = Array.from({ length: 6 }, (_, k) => ({
      k: k + 2,
      amp: (0.18 / (k + 1)) * (0.5 + random()),
      phase: random() * Math.PI * 2,
    }));
    const radius = (angle: number) => base * (1 + harmonics.reduce((s, h) => s + h.amp * Math.sin(h.k * angle + h.phase), 0));
    shapes.push({ cx, cy, radius });
    const path = new Path2D();
    for (let i = 0; i <= 256; i++) {
      const a = (i / 256) * Math.PI * 2;
      const r = radius(a);
      const x = cx + r * Math.cos(a);
      const y = cy + r * Math.sin(a);
      if (i === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    path.closePath();
    const hue = 322 + random() * 18;
    tissue.push({ path, fill: `hsl(${hue} 55% 82%)`, edge: `hsl(${hue} 45% 70%)` });
  }

  const inside = (x: number, y: number) =>
    shapes.some((s) => {
      const dx = x - s.cx;
      const dy = y - s.cy;
      return Math.hypot(dx, dy) < s.radius(Math.atan2(dy, dx)) * 0.97;
    });

  // Pale eosinophilic fibres.
  const stroma: Scene['stroma'] = [];
  for (let i = 0; i < 70; i++) {
    const s = shapes[i % shapes.length];
    const a = random() * Math.PI * 2;
    const r = s.radius(a) * random() * 0.8;
    let x = s.cx + r * Math.cos(a);
    let y = s.cy + r * Math.sin(a);
    const path = new Path2D();
    path.moveTo(x, y);
    let dir = random() * Math.PI * 2;
    for (let k = 0; k < 6; k++) {
      dir += (random() - 0.5) * 0.9;
      const step = unit * 0.03;
      const nx = x + Math.cos(dir) * step;
      const ny = y + Math.sin(dir) * step;
      path.quadraticCurveTo(x + Math.cos(dir + 0.5) * step, y + Math.sin(dir + 0.5) * step, nx, ny);
      x = nx;
      y = ny;
    }
    stroma.push({ path, width: unit * (0.004 + random() * 0.01), color: `hsla(${335 + random() * 15} 60% ${88 + random() * 6}% / 0.8)` });
  }

  // Glands: pale lumens lined with nuclei.
  const glands: Scene['glands'] = [];
  const nuclei: number[] = [];
  const nucleus = unit * 0.0011;
  for (let tries = 0; glands.length < 45 && tries < 4000; tries++) {
    const x = random() * width;
    const y = random() * height;
    const rx = unit * (0.012 + random() * 0.02);
    const ry = rx * (0.55 + random() * 0.4);
    if (!inside(x, y) || !inside(x + rx * 1.4, y) || !inside(x - rx * 1.4, y)) continue;
    if (glands.some((g) => Math.hypot(g.x - x, g.y - y) < (g.rx + rx) * 1.6)) continue;
    const angle = random() * Math.PI;
    glands.push({ x, y, rx, ry, angle });
    const ring = Math.floor((2 * Math.PI * Math.max(rx, ry)) / (nucleus * 2.6));
    for (let i = 0; i < ring; i++) {
      const t = (i / ring) * Math.PI * 2;
      const ex = (rx + nucleus * 1.6) * Math.cos(t);
      const ey = (ry + nucleus * 1.6) * Math.sin(t);
      nuclei.push(
        x + ex * Math.cos(angle) - ey * Math.sin(angle),
        y + ex * Math.sin(angle) + ey * Math.cos(angle),
        nucleus * (0.9 + random() * 0.4),
        0.7 + random() * 0.3,
      );
    }
  }

  // Scattered nuclei (denser near tissue edges, like inflammatory infiltrate).
  const area = width * height;
  const target = Math.round(area / (unit * unit * 0.00005));
  for (let i = 0, made = 0; made < target && i < target * 6; i++) {
    const x = random() * width;
    const y = random() * height;
    if (!inside(x, y)) continue;
    if (glands.some((g) => Math.hypot((g.x - x) / g.rx, (g.y - y) / g.rx) < 1.2)) continue;
    nuclei.push(x, y, nucleus * (0.6 + random() * 0.7), random());
    made++;
  }

  const bucketSize = unit * 0.05;
  const columns = Math.ceil(width / bucketSize);
  const lists = new Map<number, number[]>();
  for (let i = 0; i < nuclei.length; i += 4) {
    const key = Math.floor(nuclei[i + 1] / bucketSize) * columns + Math.floor(nuclei[i] / bucketSize);
    let list = lists.get(key);
    if (!list) lists.set(key, (list = []));
    list.push(nuclei[i], nuclei[i + 1], nuclei[i + 2], nuclei[i + 3]);
  }
  const buckets = new Map<number, Float32Array>();
  for (const [key, list] of lists) buckets.set(key, Float32Array.from(list));
  return { width, height, tissue, stroma, glands, buckets, bucketSize };
}

export const GLASS = '#f6f3f5';

/**
 * Draws the part of the scene that falls into a `w×h` canvas whose top-left corner is
 * (`x`, `y`) in level coordinates, at `downsample` level-0 pixels per canvas pixel.
 */
export function drawScene(ctx: Ctx, scene: Scene, x: number, y: number, w: number, h: number, downsample: number) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = GLASS;
  ctx.fillRect(0, 0, w, h);
  const scale = 1 / downsample;
  ctx.setTransform(scale, 0, 0, scale, -x, -y);

  for (const t of scene.tissue) {
    ctx.fillStyle = t.fill;
    ctx.fill(t.path);
    ctx.lineWidth = 6 * downsample;
    ctx.strokeStyle = t.edge;
    ctx.stroke(t.path);
  }
  // Fibres stay inside the tissue.
  const tissueArea = new Path2D();
  for (const t of scene.tissue) tissueArea.addPath(t.path);
  ctx.save();
  ctx.clip(tissueArea);
  ctx.lineCap = 'round';
  for (const s of scene.stroma) {
    ctx.lineWidth = s.width;
    ctx.strokeStyle = s.color;
    ctx.stroke(s.path);
  }
  ctx.restore();
  for (const g of scene.glands) {
    ctx.beginPath();
    ctx.ellipse(g.x, g.y, g.rx, g.ry, g.angle, 0, Math.PI * 2);
    ctx.fillStyle = '#fbf2f7';
    ctx.fill();
  }

  // Nuclei in view.
  const x0 = x * downsample;
  const y0 = y * downsample;
  const x1 = (x + w) * downsample;
  const y1 = (y + h) * downsample;
  const columns = Math.ceil(scene.width / scene.bucketSize);
  const margin = scene.bucketSize * 0.1;
  const minPixel = downsample * 0.6; // never draw nuclei smaller than ~0.6 px
  for (let by = Math.floor((y0 - margin) / scene.bucketSize); by <= Math.floor((y1 + margin) / scene.bucketSize); by++) {
    for (let bx = Math.floor((x0 - margin) / scene.bucketSize); bx <= Math.floor((x1 + margin) / scene.bucketSize); bx++) {
      if (bx < 0 || by < 0 || bx >= columns) continue;
      const list = scene.buckets.get(by * columns + bx);
      if (!list) continue;
      for (let i = 0; i < list.length; i += 4) {
        const shade = list[i + 3];
        const r = Math.max(list[i + 2], minPixel);
        ctx.fillStyle = `hsl(${262 + shade * 20} ${38 + shade * 20}% ${30 + (1 - shade) * 18}%)`;
        ctx.beginPath();
        ctx.ellipse(list[i], list[i + 1], r, r * 0.8, shade * 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/** A fake slide label: title, id and a 2D-barcode-like pattern. */
export function drawLabel(ctx: Ctx, w: number, h: number, seed = 3) {
  const random = rng(seed);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  const cell = Math.floor(Math.min(w, h) * 0.04);
  const size = cell * 14;
  const ox = Math.floor((w - size) / 2);
  const oy = Math.floor(h * 0.08);
  ctx.fillStyle = '#111';
  for (let r = 0; r < 14; r++) {
    for (let c = 0; c < 14; c++) {
      const finder = (r < 1 || c < 1) || (r === 13 && c % 2 === 0) || (c === 13 && r % 2 === 0);
      if (finder || random() > 0.55) ctx.fillRect(ox + c * cell, oy + r * cell, cell, cell);
    }
  }
  ctx.textAlign = 'center';
  ctx.font = `bold ${Math.floor(h * 0.09)}px system-ui, sans-serif`;
  ctx.fillText('SYNTHETIC', w / 2, oy + size + h * 0.13);
  ctx.font = `${Math.floor(h * 0.06)}px ui-monospace, monospace`;
  ctx.fillText('WSI-0001 · H&E', w / 2, oy + size + h * 0.23);
}
