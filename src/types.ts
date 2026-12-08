export type Photometric = 'rgb' | 'ycbcr' | 'minisblack' | 'miniswhite' | 'palette' | 'other';

/**
 * Codec identifiers. Built-in: 'none', 'jpeg', 'deflate', 'lzw'.
 * Others ('jpeg2000', 'htj2k', 'jpeg-ls', 'jpeg-lossless', 'rle', 'jpegxl', 'tiff:<n>',
 * 'dicom:<transfer syntax uid>') can be plugged in with `registerDecoder`.
 */
export type Codec = string;

/** A tile exactly as stored in the file, plus what is needed to decode it. */
export interface EncodedTile {
  data: Uint8Array;
  codec: Codec;
  /** Pixel size of the stored tile (edge tiles are usually padded to the full tile size). */
  width: number;
  height: number;
  samplesPerPixel: number;
  bitsPerSample: number;
  photometric: Photometric;
  /** TIFF JPEGTables (abbreviated JPEG streams share their tables). */
  jpegTables?: Uint8Array;
  /** TIFF predictor (2 = horizontal differencing). */
  predictor?: number;
}

/** A tiled (or striped) raster: one pyramid level or one associated image. */
export interface TiledImage {
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tilesAcross: number;
  readonly tilesDown: number;
  /** Raw tile bytes, or null when the tile is absent (sparse / empty tiles). */
  readTile(col: number, row: number, signal?: AbortSignal): Promise<EncodedTile | null>;
  /**
   * Fluorescence: the separate greyscale channels (same size and tiling as this image)
   * and the colour to display each with. Renderers add them up instead of using `readTile`.
   */
  readonly channels?: readonly ImageChannel[];
}

export interface ImageChannel {
  image: TiledImage;
  /** CSS colour, e.g. '#00ff00'. */
  color: string;
}

export interface SlideLevel extends TiledImage {
  /** 0 = full resolution. Levels are sorted from largest to smallest. */
  readonly index: number;
  /** Level-0 pixels per pixel of this level. */
  readonly downsample: number;
}

export type SlideFormat = 'svs' | 'ome-tiff' | 'ndpi' | 'philips-tiff' | 'leica-scn' | 'tiff' | 'dicom';

export interface SlideMetadata {
  vendor?: string;
  /** Microns per pixel at level 0, when the file says so. */
  mpp?: number;
  /** Objective magnification, when the file says so. */
  magnification?: number;
  /** Format-specific extras (Aperio key/values, DICOM identifiers…). */
  properties: Record<string, string>;
}

export interface Slide {
  readonly format: SlideFormat;
  readonly width: number;
  readonly height: number;
  /** Pyramid levels, largest first. The last one is the cheapest to render. */
  readonly levels: readonly SlideLevel[];
  /** Non-pyramid images stored alongside: usually 'label', 'macro', 'thumbnail'. */
  readonly associated: Readonly<Record<string, TiledImage>>;
  readonly metadata: SlideMetadata;
  /** Names of the files that make up the slide. */
  readonly files: readonly string[];
}
