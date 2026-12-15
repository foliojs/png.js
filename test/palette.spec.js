import { deflateSync } from 'zlib';
import PNGNode from '../lib/png-js.cjs';
import PNGBrowser from '../lib/png-js.browser.js';

// Builds a one-row 8-bit indexed PNG with the given palette, optional tRNS
// alpha table, and palette indices as pixels.
function makePalettePng({ palette, alpha, indices }) {
  const chunk = (type, data) => {
    // The decoder does not validate CRCs.
    const buffer = Buffer.alloc(data.length + 12);
    buffer.writeUInt32BE(data.length, 0);
    buffer.write(type, 4, 'ascii');
    data.copy(buffer, 8);
    return buffer;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(indices.length, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 3; // Indexed color.

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('PLTE', Buffer.from(palette.flat())),
    ...(alpha ? [chunk('tRNS', Buffer.from(alpha))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, ...indices]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// A full 256-entry palette whose entry i is (i, 255 - i, 0).
const fullPalette = Array.from({ length: 256 }, (_, i) => [i, 255 - i, 0]);

describe.each([
  ['node', PNGNode],
  ['browser module', PNGBrowser],
  ['standalone browser', PNG],
])('%s palette', (_, Ctor) => {
  test('decodes every entry of a palette without tRNS', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
          [255, 255, 255],
        ],
        indices: [0, 1, 2, 3],
      }),
    );
    expect(Array.from(await image.decode())).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
    ]);
  });

  test('decodes every entry of a 256-entry palette without tRNS', async () => {
    const image = new Ctor(
      makePalettePng({ palette: fullPalette, indices: [0, 191, 192, 255] }),
    );
    expect(Array.from(await image.decode())).toEqual([
      0, 255, 0, 255, 191, 64, 0, 255, 192, 63, 0, 255, 255, 0, 0, 255,
    ]);
  });

  test('pads tRNS alpha to 256 entries with opaque entries', () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
          [255, 255, 255],
        ],
        alpha: [0, 128],
        indices: [0],
      }),
    );
    expect(image.transparency).toEqual({
      indexed: [0, 128, ...Array(254).fill(255)],
    });
  });

  test('keeps index 255 opaque when tRNS is shorter than the palette', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: fullPalette,
        alpha: [0, 128],
        indices: [0, 1, 2, 255],
      }),
    );
    expect(image.transparency.indexed).toHaveLength(256);
    expect(image.transparency.indexed[255]).toBe(255);
    expect(Array.from(await image.decode())).toEqual([
      0, 255, 0, 0, 1, 254, 0, 128, 2, 253, 0, 255, 255, 0, 0, 255,
    ]);
  });

  test('uses every tRNS alpha when it covers the whole palette', async () => {
    const alpha = Array.from({ length: 256 }, (_, i) => 255 - i);
    const image = new Ctor(
      makePalettePng({
        palette: fullPalette,
        alpha,
        indices: [0, 128, 255],
      }),
    );
    expect(image.transparency.indexed).toEqual(alpha);
    expect(Array.from(await image.decode())).toEqual([
      0, 255, 0, 255, 128, 127, 0, 127, 255, 0, 0, 0,
    ]);
  });

  test('keeps a trailing partial palette entry', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255],
        ],
        indices: [0, 1],
      }),
    );
    expect(Array.from(await image.decode())).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255,
    ]);
  });

  test('decodes an index past the palette as opaque black', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ],
        indices: [0, 3, 4, 255, 2],
      }),
    );
    expect(Array.from(await image.decode())).toEqual([
      255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 255,
    ]);
  });

  test('decodes an index past the palette as opaque black with tRNS', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ],
        alpha: [0, 128],
        indices: [0, 1, 3],
      }),
    );
    expect(Array.from(await image.decode())).toEqual([
      255, 0, 0, 0, 0, 255, 0, 128, 0, 0, 0, 255,
    ]);
  });

  test('ignores a tRNS chunk with more entries than the palette', async () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255, 0],
        ],
        alpha: [0, 128, 7],
        indices: [0, 1, 2],
      }),
    );
    expect(image.transparency).toEqual({});
    expect(Array.from(await image.decode())).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255,
    ]);
  });

  test('keeps a tRNS chunk that covers a trailing partial palette entry', () => {
    const image = new Ctor(
      makePalettePng({
        palette: [
          [255, 0, 0],
          [0, 255],
        ],
        alpha: [0, 128],
        indices: [0],
      }),
    );
    expect(image.transparency).toEqual({
      indexed: [0, 128, ...Array(254).fill(255)],
    });
  });
});
