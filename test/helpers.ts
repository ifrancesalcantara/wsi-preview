import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function fixture(name: string): File {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return new File([readFileSync(path)], name);
}

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));
}

/** Same pattern as scripts/make-fixtures.py */
export function pattern(x: number, y: number, w: number, h: number): [number, number, number] {
  return [Math.floor((x * 255) / Math.max(w - 1, 1)), Math.floor((y * 255) / Math.max(h - 1, 1)), (x + y) % 256];
}
