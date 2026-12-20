# wsi-preview

[![npm](https://img.shields.io/npm/v/wsi-preview)](https://www.npmjs.com/package/wsi-preview)

Client-side previews of whole-slide pathology images. No server, no upload, no dependencies.
Plus full deep zoom through [OpenSeadragon](#deep-zoom-with-openseadragon), still without a tile server.

Whole-slide images are pyramids: the same slide stored at several resolutions, cut into
tiles, with an index of where every tile lives. `wsi-preview` reads that index and the
tiles of the **top of the pyramid** (the level with the least detail) and nothing else.
For a typical slide that is a few hundred kilobytes out of hundreds of megabytes or
gigabytes, read straight from the `File` the user picked, or over HTTP Range requests
from any static host.

**[Live demo](https://ifrancesalcantara.github.io/wsi-preview/)** · synthetic slides generated in the browser, or drop your own files.

![Demo: an SVS preview read from 220 KB of an 8.4 MB file](docs/demo.jpg)

| Format | Files | Notes |
| --- | --- | --- |
| Aperio SVS | `.svs` | levels, thumbnail, label, macro, MPP / magnification |
| Pyramidal TIFF / OME-TIFF | `.tif`, `.tiff`, `.ome.tif` | pyramids in the IFD chain or in SubIFDs; BigTIFF |
| Hamamatsu NDPI | `.ndpi` | levels (cut into tiles at the JPEG restart markers) and macro; files under 4 GB |
| Philips TIFF | `.tiff` | levels padded to whole tiles, sparse levels, macro |
| Ventana BIF | `.bif` | main image pyramid, label and thumbnail (no tile stitching / ROI metadata) |
| Leica SCN | `.scn` | largest tissue region as the preview, other regions and the macro as extra images; fluorescence channels composited in their colours with auto-contrast |
| Argos, Huron | `.avs`, `.tif` | as generic pyramidal TIFF |
| DICOM WSI | one `.dcm` per level + label/overview/thumbnail | any order; TILED_FULL and TILED_SPARSE; huge ICC profiles are skipped, not read |

All of the above are checked against real slides from the public
[OpenSlide test data](https://openslide.cs.cmu.edu/download/openslide-testdata/)
(Aperio, Argos, Generic TIFF, Hamamatsu, Huron, Philips, Ventana, Leica, and DICOM from
Leica, Hamamatsu and 3DHISTECH scanners; over 30 slides of up to 3.7 GB) as well as synthetic files:
`npm run test:real` reads them over HTTP Range, typically under 1 MB per slide.
Not supported: MIRAX, Olympus VSI, Trestle, Zeiss CZI, iSyntax, NDPI over 4 GB.

Tile codecs decoded out of the box: JPEG (with TIFF `JPEGTables` and RGB-encoded JPEG
handled), deflate, LZW, uncompressed 8-bit. Anything else (JPEG 2000, HTJ2K, JPEG-LS…)
can be plugged in with [`registerDecoder`](#custom-codecs).

## Install

```bash
npm install wsi-preview
```

## React

```tsx
import { SlidePreview } from 'wsi-preview/react';

<SlidePreview source={file} style={{ width: 320, height: 240 }} />
```

`source` accepts:

- a `File` / `Blob`, a `FileList` or an array of files (DICOM: pass every instance);
- a URL string (read with HTTP Range requests);
- a custom [`RandomAccessSource`](#sources);
- an **async function** resolving to any of the above. It receives an `AbortSignal`
  that fires when the source changes or the component unmounts:

```tsx
const source = useCallback(
  (signal: AbortSignal) => api.getSlideFiles(slideId, { signal }),
  [slideId], // memoise: a new function identity starts a new load
);

<SlidePreview
  source={source}
  loadingFallback={<Spinner />}
  errorFallback={(error) => <p>Could not preview: {error.message}</p>}
  onLoad={({ slide, level }) => console.log(slide.format, level?.width)}
/>
```

Reading is always asynchronous (even a local `File`), so the component always goes
through `loading → ready | error`; `onStatusChange` reports it. Other props:
`targetSize`, `maxPixels`, `fit`, `background`, `concurrency`, plus any `<div>` prop.

## Without React

```ts
import { renderPreview, bitmapToBlob } from 'wsi-preview';

const { bitmap, slide, level } = await renderPreview(input.files);
canvas.getContext('2d').drawImage(bitmap, 0, 0);

// e.g. a thumbnail to upload next to the slide
const webp = await bitmapToBlob(bitmap, 'image/webp', 0.8);
```

Lower-level pieces, for when you want more than the preview:

```ts
import { openSlide, renderImage, renderAssociated } from 'wsi-preview';

const slide = await openSlide(files);   // reads headers only
slide.levels;                            // largest first: { width, height, tileWidth, downsample, readTile() }
slide.associated;                        // { label, macro, thumbnail } when present
slide.metadata;                          // { vendor, mpp, magnification, properties }

const tile = await slide.levels[0].readTile(10, 4); // raw bytes of one tile
const label = await renderAssociated(slide, 'label');
```

## Upload screens: check slides before they are sent

`wsi-preview/worker` is made for the "upload your slides" step of a web app. Drop in any
number of files and, for each slide, get its preview, its label and macro photos and a
plain summary, all rendered in Web Workers so the page stays responsive:

```ts
import { createPreviewPool, groupSlideFiles } from 'wsi-preview/worker';

const pool = createPreviewPool(); // 2 workers; falls back to the main thread if unavailable

for (const files of groupSlideFiles(input.files)) {   // DICOM instances grouped per folder
  const { summary, bitmap, associated, previewError } = await pool.check(files);
  summary;            // { format, width, height, mpp, physicalSize (mm), levels, hasLabel, hasMacro, … }
  bitmap;             // the preview (ImageBitmap), unless previewError says why not
  associated.label;   // the label photo: show it so people spot patient names before uploading
}
```

- `check` only rejects when the file cannot be opened as a slide. If the preview fails
  (e.g. JPEG 2000 with no decoder) you still get the summary, label and macro.
- Calls are queued (`concurrency` per worker) and accept an `AbortSignal`.
- Labels and macros often carry case numbers or patient names. To strip them from the
  files themselves before upload, see [wsi-anon](https://gitlab.com/empaia/integration/wsi-anon)
  (EMPAIA, MIT), which also runs in the browser.
- The bundled worker is inlined as a `blob:` URL. With a strict CSP, or to use custom
  decoders inside the worker, start your own: a module that calls `registerDecoder(…)` and
  then `servePreviews()`, passed as `createPreviewPool({ createWorker: () => new Worker(…) })`.
- `summarizeSlide(slide)` and `groupSlideFiles(files)` are also exported from the main entry.

## Deep zoom with OpenSeadragon

`wsi-preview/openseadragon` turns an opened slide into an [OpenSeadragon](https://openseadragon.github.io/)
tile source. OpenSeadragon asks for the tiles in view; each one is read from the slide's own
pyramid (from the `File`, or over HTTP Range) and decoded in the browser. There is no tile
server and no conversion step. Requires OpenSeadragon 5 or later (not bundled: pass it in).

```ts
import OpenSeadragon from 'openseadragon';
import { openSlide } from 'wsi-preview';
import { createTileSource } from 'wsi-preview/openseadragon';

const slide = await openSlide(input.files); // or a URL, or DICOM instances
OpenSeadragon({
  element: document.getElementById('viewer'),
  tileSources: [createTileSource(OpenSeadragon, slide)],
});
```

Works with every format in the table: non power-of-two pyramids (Aperio 1/4/16), Philips
padded levels, Leica fluorescence (channels composited per tile with one contrast setting
for the whole slide), DICOM, and NDPI, whose levels are single JPEGs that get cut into
tiles at their restart markers. NDPI tiles are read in bands of rows, so a view of an NDPI
slide reads a few MB more than the same view of a tiled format.

Option: `background` (colour behind missing tiles; white, or black for fluorescence).

### Options

| Option | Default | |
| --- | --- | --- |
| `targetSize` | `256` | Use the smallest level whose longest side is at least this many pixels. `0` = top of the pyramid, however small. |
| `maxPixels` | `4096²` | Refuse bigger images (a file without a pyramid would otherwise be decoded at full resolution). Falls back to the stored thumbnail when there is one. |
| `concurrency` | `6` | Parallel tile reads and decodes. |
| `background` | `#fff` | Fill behind missing tiles. |
| `signal` | | `AbortSignal` to cancel. |

### Sources

```ts
interface RandomAccessSource {
  name: string;
  size: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}
```

`blobSource(file)` and `urlSource(url, { headers, credentials })` are provided. For
cross-origin URLs the server must allow the `Range` header and expose `Content-Range`.

### Custom codecs

A decoder gets the raw tile (`tile.data`, plus its size and photometric) and returns an
`ImageData` or `ImageBitmap`. For example, JPEG 2000 with OpenJPEG compiled to
WebAssembly ([`@cornerstonejs/codec-openjpeg`](https://www.npmjs.com/package/@cornerstonejs/codec-openjpeg),
about 2 MB, so it is not bundled). Tested with the JPEG 2000 DICOM WSI of the OpenSlide test data:

```ts
import { registerDecoder } from 'wsi-preview';
import OpenJPEGWASM from '@cornerstonejs/codec-openjpeg/decodewasmjs';
import wasmUrl from '@cornerstonejs/codec-openjpeg/decodewasm?url'; // Vite

const openjpeg = await OpenJPEGWASM({ locateFile: () => wasmUrl });

registerDecoder('jpeg2000', async (tile) => {
  const decoder = new openjpeg.J2KDecoder();
  try {
    decoder.getEncodedBuffer(tile.data.length).set(tile.data);
    decoder.decode();
    const { width, height, componentCount: n } = decoder.getFrameInfo();
    const pixels = decoder.getDecodedBuffer();
    const rgba = new ImageData(width, height);
    for (let i = 0; i < width * height; i++) {
      rgba.data[i * 4] = pixels[i * n];
      rgba.data[i * 4 + 1] = pixels[i * n + (n > 1 ? 1 : 0)];
      rgba.data[i * 4 + 2] = pixels[i * n + (n > 1 ? 2 : 0)];
      rgba.data[i * 4 + 3] = 255;
    }
    return rgba;
  } finally {
    decoder.delete();
  }
});
```

### Errors

Everything thrown on purpose is a `SlideError` with a `code`: `NO_INPUT`,
`UNSUPPORTED_FORMAT`, `UNSUPPORTED_CODEC`, `INVALID_FILE`, `PREVIEW_TOO_LARGE`,
`SOURCE_ERROR`.

## Synthetic slides

`wsi-preview/synthetic` draws a procedural, H&E-looking slide in the browser and writes it
both as an Aperio-style SVS and as a DICOM WSI file set. There is no patient data in it,
so it is safe for demos, tests and bug reports.

```ts
import { generateSyntheticSlide } from 'wsi-preview/synthetic';

const { svs, dicom } = await generateSyntheticSlide({ width: 12000, height: 9000 });
```

## Demo

```bash
npm install
npm run dev          # http://localhost:5199
npm run build:demo   # static site in demo-dist/
```

`.github/workflows/demo.yml` builds and publishes the demo to GitHub Pages on every push
to `main`.

## Development

```bash
npm test             # vitest (Node)
npm run test:real    # real public slides over HTTP Range (needs network)
npm run typecheck
npm run build        # dist/ (ESM + .d.ts)
python scripts/make-fixtures.py   # regenerate fixtures with tifffile + Pillow
```

Fixtures are written by independent libraries (tifffile, Pillow), and the synthetic
writers are checked against tifffile and pydicom, so the reader is not only tested
against itself.

## Releasing

```bash
npm version patch        # or minor / major: bumps package.json and tags vX.Y.Z
git push --follow-tags
```

The tag starts `.github/workflows/release.yml`, which runs the typecheck, tests and build
and publishes to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements).
It authenticates through npm [trusted publishing](https://docs.npmjs.com/trusted-publishers),
so no npm token or one-time code is needed.

## Not yet

- MIRAX (`.mrxs`), Philips iSyntax, Zeiss CZI (a clear `UNSUPPORTED_FORMAT` error for now).
- NDPI files over 4 GB.
- Philips padding is not cropped yet, so the slide sits in a corner of the top level.
- 16-bit samples, and fluorescence in formats other than Leica SCN.

## License

MIT
