import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { blobSource, renderAssociated, type PreviewResult, type RandomAccessSource, type Slide } from '../src';
import { createTileSource } from '../src/openseadragon';
import { UploadCheck } from './upload';
import { SlidePreview } from '../src/react';
import { generateSyntheticSlide, type SyntheticSlide } from '../src/synthetic';

type Mode = 'svs' | 'dicom' | 'files' | 'upload';

const formatBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** Wraps files so the demo can show how many bytes a preview really reads. */
function counted(files: File[], counter: { bytes: number }): RandomAccessSource[] {
  return files.map((file) => {
    const inner = blobSource(file);
    return {
      name: inner.name,
      size: inner.size,
      async read(offset, length, signal) {
        const data = await inner.read(offset, length, signal);
        counter.bytes += data.length;
        return data;
      },
    };
  });
}

let synthetic: Promise<SyntheticSlide> | undefined;

function Associated({ result }: { result: PreviewResult }) {
  const [images, setImages] = useState<{ name: string; bitmap: ImageBitmap }[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const names = ['label', 'macro'].filter((n) => n in result.slide.associated);
    Promise.all(names.map(async (name) => ({ name, bitmap: await renderAssociated(result.slide, name, { signal: controller.signal }) })))
      .then(setImages)
      .catch(() => setImages([]));
    return () => controller.abort();
  }, [result]);
  if (!images.length) return null;
  return (
    <div className="card">
      <h2>Associated images</h2>
      <div className="assoc">
        {images.map(({ name, bitmap }) => (
          <figure key={name}>
            <canvas
              ref={(c) => {
                if (!c) return;
                c.width = bitmap.width;
                c.height = bitmap.height;
                c.getContext('2d')?.drawImage(bitmap, 0, 0);
              }}
            />
            <figcaption>{name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

/** Deep zoom over the same slide object: tiles come straight from the file, no server. */
function ZoomViewer({ slide }: { slide: Slide }) {
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let viewer: { destroy(): void } | undefined;
    let cancelled = false;
    // Loaded on demand: the preview itself does not need OpenSeadragon.
    import('openseadragon').then(({ default: OpenSeadragon }) => {
      if (cancelled) return;
      viewer = OpenSeadragon({
        element: element.current!,
        tileSources: [createTileSource(OpenSeadragon, slide)],
        showNavigationControl: false,
        showNavigator: true,
        navigatorPosition: 'BOTTOM_RIGHT',
        maxZoomPixelRatio: 2,
        visibilityRatio: 0.5,
        crossOriginPolicy: false,
      });
    });
    return () => {
      cancelled = true;
      viewer?.destroy();
    };
  }, [slide]);
  return <div ref={element} className="viewer zoom" />;
}

function App() {
  const [mode, setMode] = useState<Mode>('svs');
  const [userFiles, setUserFiles] = useState<File[]>([]);
  const [targetSize, setTargetSize] = useState(256);
  const [progress, setProgress] = useState<string>();
  const [result, setResult] = useState<PreviewResult>();
  const [stats, setStats] = useState<{ bytes: number; total: number; ms: number }>();
  const [error, setError] = useState<string>();
  const [downloads, setDownloads] = useState<{ name: string; url: string }[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [zoom, setZoom] = useState(false);
  const counter = useRef({ bytes: 0, total: 0, start: 0 });

  // An async source: the component shows its loading state while this resolves.
  const source = useCallback(
    async (signal: AbortSignal) => {
      let files: File[];
      if (mode === 'files') {
        files = userFiles;
      } else {
        synthetic ??= generateSyntheticSlide({
          onProgress: (done, total) => setProgress(done < total ? `Generating synthetic slide… ${Math.round((done / total) * 100)}%` : undefined),
        });
        const slide = await synthetic;
        signal.throwIfAborted();
        setDownloads((current) =>
          current.length
            ? current
            : [slide.svs, ...slide.dicom].map((f) => ({ name: f.name, url: URL.createObjectURL(f) })),
        );
        files = mode === 'svs' ? [slide.svs] : slide.dicom;
      }
      counter.current = { bytes: 0, total: files.reduce((n, f) => n + f.size, 0), start: performance.now() };
      return counted(files, counter.current);
    },
    [mode, userFiles],
  );

  const onLoad = useCallback((r: PreviewResult) => {
    setResult(r);
    setError(undefined);
    const { bytes, total, start } = counter.current;
    setStats({ bytes, total, ms: performance.now() - start });
  }, []);

  const onError = useCallback((e: Error) => {
    setResult(undefined);
    setStats(undefined);
    setError(e.message);
  }, []);

  // While zooming, keep the byte counter moving: every tile in view is another Range read.
  useEffect(() => {
    if (!zoom) return;
    const timer = setInterval(() => setStats((s) => (s ? { ...s, bytes: counter.current.bytes } : s)), 400);
    return () => clearInterval(timer);
  }, [zoom]);

  const pickFiles = (list: FileList | null) => {
    if (!list?.length) return;
    setUserFiles(Array.from(list));
  };

  const showDrop = mode === 'files' && userFiles.length === 0;
  const usedLevel = result?.level?.index;
  const percent = stats ? (stats.bytes / stats.total) * 100 : 0;
  const levelRows = useMemo(() => result?.slide.levels ?? [], [result]);

  return (
    <main>
      <header>
        <h1>
          <code>wsi-preview</code>
        </h1>
        <p>
          Previews of whole-slide pathology images rendered entirely in the browser. Only the top of the pyramid is
          read, a few kilobytes out of the whole file, and nothing is uploaded anywhere.
        </p>
      </header>

      <div className="tabs" role="group" aria-label="Sample">
        {(
          [
            ['svs', 'Synthetic SVS'],
            ['dicom', 'Synthetic DICOM WSI (5 files)'],
            ['files', 'Your files'],
            ['upload', 'Check before upload'],
          ] as const
        ).map(([value, label]) => (
          <button key={value} aria-pressed={mode === value} onClick={() => { setMode(value); setResult(undefined); setStats(undefined); setError(undefined); setZoom(false); }}>
            {label}
          </button>
        ))}
      </div>

      {mode === 'upload' ? (
        <UploadCheck
          synthetic={async () => {
            synthetic ??= generateSyntheticSlide();
            const slide = await synthetic;
            return [slide.svs, ...slide.dicom];
          }}
        />
      ) : (
      <div className="layout">
        <section className="stage">
          {showDrop ? (
            <div
              className={`drop${dragOver ? ' over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); pickFiles(e.dataTransfer.files); }}
            >
              <strong>Drop a slide here</strong>
              <span>
                An .svs / .tif / .ndpi file, or every .dcm file of a DICOM WSI series.
                <br />
                Files stay on your computer.
              </span>
              <span>
                <label>
                  choose files
                  <input type="file" multiple onChange={(e) => pickFiles(e.target.files)} />
                </label>
                {' · '}
                <label>
                  choose a DICOM folder
                  <input type="file" {...({ webkitdirectory: '' } as object)} onChange={(e) => pickFiles(e.target.files)} />
                </label>
              </span>
            </div>
          ) : (
            <div className="frame">
            {zoom && result && <ZoomViewer slide={result.slide} />}
            <SlidePreview
              className="viewer"
              source={source}
              targetSize={targetSize}
              onLoad={onLoad}
              onError={onError}
              loadingFallback={progress ?? 'Reading the top of the pyramid…'}
              errorFallback={(e) => <span className="error">{e.message}</span>}
              hidden={zoom && !!result}
              onClick={() => result && setZoom(true)}
              title={result ? 'Click to zoom' : undefined}
              style={{ cursor: result ? 'zoom-in' : undefined }}
            />
            </div>
          )}
          <div className="controls">
            {result && (
              <button className="primary" onClick={() => setZoom(!zoom)}>
                {zoom ? 'Back to the preview' : 'Deep zoom'}
              </button>
            )}
            <label hidden={zoom}>
              Level:{' '}
              <select value={targetSize} onChange={(e) => setTargetSize(Number(e.target.value))}>
                <option value={256}>≥ 256 px (default)</option>
                <option value={0}>top of pyramid</option>
                <option value={1000}>≥ 1000 px</option>
                <option value={3000}>≥ 3000 px</option>
              </select>
            </label>
            {mode === 'files' && userFiles.length > 0 && (
              <button onClick={() => { setUserFiles([]); setResult(undefined); setStats(undefined); setZoom(false); }}>Choose other files</button>
            )}
          </div>
        </section>

        <aside>
          <div className="card">
            <h2>Bytes read</h2>
            {stats ? (
              <>
                <div className="big">{formatBytes(stats.bytes)}</div>
                <div className="bar"><span style={{ width: `${Math.min(100, percent)}%` }} /></div>
                <div className="sub">
                  {percent < 0.1 ? '<0.1' : percent.toFixed(1)}% of {formatBytes(stats.total)} · {Math.round(stats.ms)} ms
                </div>
              </>
            ) : (
              <div className="sub">{error ? <span className="error">{error}</span> : '—'}</div>
            )}
          </div>

          {result && (
            <div className="card">
              <h2>Slide</h2>
              <dl>
                <dt>Format</dt>
                <dd>{result.slide.format}</dd>
                <dt>Full size</dt>
                <dd>{result.slide.width.toLocaleString()} × {result.slide.height.toLocaleString()} px</dd>
                {result.slide.metadata.mpp && (
                  <>
                    <dt>Resolution</dt>
                    <dd>{result.slide.metadata.mpp.toFixed(3)} µm/px</dd>
                  </>
                )}
                <dt>Files</dt>
                <dd>{result.slide.files.join(', ')}</dd>
              </dl>
              <table style={{ marginTop: 12 }}>
                <thead>
                  <tr><th>Level</th><th>Size</th><th>Tiles</th><th>×</th></tr>
                </thead>
                <tbody>
                  {levelRows.map((l) => (
                    <tr key={l.index} className={l.index === usedLevel ? 'used' : undefined}>
                      <td>{l.index}{l.index === usedLevel ? ' ←' : ''}</td>
                      <td>{l.width}×{l.height}</td>
                      <td>{l.tilesAcross * l.tilesDown}</td>
                      <td>{Math.round(l.downsample)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {result && <Associated result={result} />}

          {downloads.length > 0 && (
            <div className="card">
              <h2>Synthetic files</h2>
              <div className="sub" style={{ marginBottom: 8 }}>Generated in your browser. Procedural tissue, no patient data.</div>
              <div className="downloads">
                {downloads.map((d) => (
                  <a key={d.name} href={d.url} download={d.name}>{d.name}</a>
                ))}
              </div>
            </div>
          )}
        </aside>
      </div>

      )}

      <footer>
        Supports Aperio SVS, pyramidal and OME-TIFF, NDPI and DICOM WSI with JPEG, deflate, LZW or uncompressed tiles.
        JPEG 2000 and other codecs can be plugged in with <code>registerDecoder</code>.
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
