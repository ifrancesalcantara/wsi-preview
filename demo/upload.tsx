import { useEffect, useRef, useState } from 'react';
import { groupSlideFiles } from '../src';
import { createPreviewPool, type PreviewPool, type SlideCheck } from '../src/worker';

type Item = {
  id: number;
  files: File[];
  status: 'queued' | 'done' | 'error';
  result?: SlideCheck;
  error?: string;
  ms?: number;
};

let pool: PreviewPool | undefined;
let nextId = 1;

const formatBytes = (n: number) =>
  n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;

function Bitmap({ bitmap, className }: { bitmap: ImageBitmap; className?: string }) {
  return (
    <canvas
      className={className}
      ref={(canvas) => {
        if (!canvas || canvas.width === bitmap.width) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      }}
    />
  );
}

function Card({ item, blur }: { item: Item; blur: boolean }) {
  const { result } = item;
  const name = item.files.length > 1 ? `${item.files.length} files (${item.files[0].name}…)` : item.files[0].name;
  const size = item.files.reduce((n, f) => n + f.size, 0);
  const s = result?.summary;
  const warnings: string[] = [];
  if (s && (s.hasLabel || s.hasMacro)) warnings.push('Has a photo of the glass label: check it for patient data before sharing');
  if (s && s.levels === 1 && s.width * s.height > 8192 ** 2) warnings.push('No pyramid: will be slow to view');
  if (s && !s.mpp) warnings.push('No resolution (µm/px) in the file');
  return (
    <article className={`check ${item.status}`}>
      <div className="check-preview">
        {result?.bitmap ? (
          <Bitmap bitmap={result.bitmap} />
        ) : (
          <span className="sub">{item.status === 'queued' ? 'Checking…' : (result?.previewError?.message ?? item.error)}</span>
        )}
      </div>
      <div className="check-body">
        <h3 title={item.files.map((f) => f.name).join('\n')}>{name}</h3>
        <div className="sub">
          {formatBytes(size)}
          {item.ms !== undefined && ` · ${Math.round(item.ms)} ms`}
        </div>
        {item.status === 'error' && <p className="error">{item.error}</p>}
        {s && (
          <dl>
            <dt>Format</dt>
            <dd>{s.format}{s.vendor ? ` (${s.vendor})` : ''}</dd>
            <dt>Size</dt>
            <dd>
              {s.width.toLocaleString()} × {s.height.toLocaleString()} px
              {s.physicalSize && ` · ${s.physicalSize.width.toFixed(1)} × ${s.physicalSize.height.toFixed(1)} mm`}
            </dd>
            <dt>Resolution</dt>
            <dd>{s.mpp ? `${s.mpp.toFixed(3)} µm/px` : '—'}{s.magnification ? ` · ${s.magnification}×` : ''}</dd>
            <dt>Levels</dt>
            <dd>{s.levels}</dd>
          </dl>
        )}
        {result && Object.keys(result.associated).length > 0 && (
          <div className={`check-assoc${blur ? ' blurred' : ''}`}>
            {Object.entries(result.associated).map(([key, bitmap]) => (
              <figure key={key}>
                <Bitmap bitmap={bitmap} />
                <figcaption>{key}</figcaption>
              </figure>
            ))}
          </div>
        )}
        {warnings.map((w) => (
          <p key={w} className="warn">{w}</p>
        ))}
      </div>
    </article>
  );
}

/**
 * "Check before upload": drop any number of slides; each is opened and previewed in a Web
 * Worker, with its label and macro, so problems show up before a long upload starts.
 */
export function UploadCheck({ synthetic }: { synthetic: () => Promise<File[]> }) {
  const [items, setItems] = useState<Item[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [blur, setBlur] = useState(true);
  const [ticks, setTicks] = useState(0);
  const controller = useRef(new AbortController());

  // A counter that only moves while the main thread is free: it shows the page stays responsive.
  useEffect(() => {
    let frame = requestAnimationFrame(function tick() {
      setTicks((t) => t + 1);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    controller.current = new AbortController();
    return () => controller.current.abort();
  }, []);

  const add = (files: File[]) => {
    pool ??= createPreviewPool();
    const groups = groupSlideFiles(files);
    const added = groups.map((group): Item => ({ id: nextId++, files: group, status: 'queued' }));
    setItems((current) => [...added, ...current]);
    for (const item of added) {
      const start = performance.now();
      pool
        .check(item.files, { signal: controller.current.signal })
        .then(
          (result): Partial<Item> => ({ status: 'done', result }),
          (error: Error): Partial<Item> => ({ status: 'error', error: error.message }),
        )
        .then((update) =>
          setItems((current) => current.map((i) => (i.id === item.id ? { ...i, ...update, ms: performance.now() - start } : i))),
        );
    }
  };

  const pick = (list: FileList | null) => list?.length && add(Array.from(list));
  const pending = items.filter((i) => i.status === 'queued').length;

  return (
    <section className="upload">
      <div
        className={`drop small${dragOver ? ' over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); pick(e.dataTransfer.files); }}
      >
        <strong>Drop the slides you are about to upload</strong>
        <span>
          Any number of .svs / .tif / .ndpi / .scn / .bif files, or DICOM folders. Each one is opened and previewed in a
          background worker, with its label and macro, before anything is sent anywhere.
        </span>
        <span>
          <label>choose files<input type="file" multiple onChange={(e) => pick(e.target.files)} /></label>
          {' · '}
          <label>choose a folder<input type="file" {...({ webkitdirectory: '' } as object)} onChange={(e) => pick(e.target.files)} /></label>
          {' · '}
          <button className="link" onClick={() => synthetic().then(add)}>try the synthetic slides</button>
        </span>
      </div>
      <div className="controls">
        <label><input type="checkbox" checked={blur} onChange={(e) => setBlur(e.target.checked)} /> Blur labels and macros</label>
        <span>{items.length} slide{items.length === 1 ? '' : 's'}{pending ? `, ${pending} being checked` : ''}</span>
        <span title="Animation frames drawn: keeps counting while the workers decode">UI frames: {ticks}</span>
        {items.length > 0 && <button onClick={() => setItems([])}>Clear</button>}
      </div>
      <div className="checks">
        {items.map((item) => (
          <Card key={item.id} item={item} blur={blur} />
        ))}
      </div>
    </section>
  );
}
