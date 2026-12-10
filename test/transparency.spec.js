import { deflateSync } from 'zlib';
import fs from 'fs';
import PNGNode from '../lib/png-js.cjs';
import PNGBrowser from '../lib/png-js.browser.js';

describe.each([
  ['node', PNGNode],
  ['browser module', PNGBrowser],
  ['standalone browser', PNG],
])('%s tRNS color key', (_, Ctor) => {
  test.each([
    ['transparent-black-grayscale-4bit.png', { grayscale: 15 }],
    ['transparent-white-grayscale-16bit.png', { grayscale: 65535 }],
    ['transparent-white-rgb-16bit.png', { rgb: [65535, 65535, 65535] }],
  ])('%s', (fileName, expected) => {
    const image = new Ctor(fs.readFileSync(`test/images/${fileName}`));
    expect(image.transparency).toEqual(expected);
  });
});

// Builds a one-row grayscale or truecolor PNG with a tRNS color key. `row`
// holds the raw scanline bytes and `key` the 2-byte tRNS samples.
function makeKeyedPng({ width, bitDepth, colorType, key, row }) {
  const chunk = (type, data) => {
    // The decoder does not validate CRCs.
    const buffer = Buffer.alloc(data.length + 12);
    buffer.writeUInt32BE(data.length, 0);
    buffer.write(type, 4, 'ascii');
    data.copy(buffer, 8);
    return buffer;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(1, 4);
  header[8] = bitDepth;
  header[9] = colorType;
  const trns = Buffer.alloc(key.length * 2);
  key.forEach((sample, i) => trns.writeUInt16BE(sample, i * 2));

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('tRNS', trns),
    chunk('IDAT', deflateSync(Buffer.from([0, ...row]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe.each([
  ['node', PNGNode],
  ['browser module', PNGBrowser],
  ['standalone browser', PNG],
])('%s tRNS color key decode', (_, Ctor) => {
  test('makes 8-bit grayscale pixels matching the key transparent', async () => {
    const png = new Ctor(
      makeKeyedPng({
        width: 3,
        bitDepth: 8,
        colorType: 0,
        key: [100],
        row: [100, 50, 100],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([
      100, 100, 100, 0, 50, 50, 50, 255, 100, 100, 100, 0,
    ]);
  });

  test('masks the key to the bit depth', async () => {
    const png = new Ctor(
      makeKeyedPng({
        width: 2,
        bitDepth: 8,
        colorType: 0,
        key: [0x0164],
        row: [0x64, 0x01],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([
      100, 100, 100, 0, 1, 1, 1, 255,
    ]);
  });

  test('compares 16-bit grayscale keys at full precision', async () => {
    // The second pixel shares the key's high byte, the third its low byte.
    const png = new Ctor(
      makeKeyedPng({
        width: 3,
        bitDepth: 16,
        colorType: 0,
        key: [0x1234],
        row: [0x12, 0x34, 0x12, 0x35, 0x56, 0x34],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([
      0x12, 0x12, 0x12, 0, 0x12, 0x12, 0x12, 255, 0x56, 0x56, 0x56, 255,
    ]);
  });

  test('compares sub-byte grayscale keys before rescaling', async () => {
    // 2-bit samples 0, 1, 2 and 3 packed into one byte.
    const png = new Ctor(
      makeKeyedPng({
        width: 4,
        bitDepth: 2,
        colorType: 0,
        key: [2],
        row: [0b00011011],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([
      0, 0, 0, 255, 85, 85, 85, 255, 170, 170, 170, 0, 255, 255, 255, 255,
    ]);
  });

  test('makes 8-bit RGB pixels matching every key sample transparent', async () => {
    const png = new Ctor(
      makeKeyedPng({
        width: 3,
        bitDepth: 8,
        colorType: 2,
        key: [1, 2, 3],
        row: [1, 2, 3, 1, 2, 4, 9, 2, 3],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([
      1, 2, 3, 0, 1, 2, 4, 255, 9, 2, 3, 255,
    ]);
  });

  test('compares 16-bit RGB keys at full precision', async () => {
    // The second pixel differs from the key only in blue's low byte.
    const png = new Ctor(
      makeKeyedPng({
        width: 2,
        bitDepth: 16,
        colorType: 2,
        key: [0x0102, 0x0304, 0x0506],
        row: [1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 7],
      }),
    );
    expect(Array.from(await png.decode())).toEqual([1, 3, 5, 0, 1, 3, 5, 255]);
  });

  test.each([
    [0, 0],
    [0, 2],
    [2, 0],
    [2, 1],
  ])(
    'ignores a color type %i tRNS chunk with %i samples',
    async (colorType, samples) => {
      const png = new Ctor(
        makeKeyedPng({
          width: 2,
          bitDepth: 8,
          colorType,
          key: Array(samples).fill(0),
          row: colorType === 0 ? [0, 200] : [0, 0, 0, 9, 9, 9],
        }),
      );
      expect(png.transparency).toEqual({});
      const pixels = await png.decode();
      expect([pixels[3], pixels[7]]).toEqual([255, 255]);
    },
  );

  test.each([
    // Each fixture's key is white; "black" names its bKGD color.
    'transparent-black-grayscale-4bit.png',
    'transparent-white-grayscale-16bit.png',
    'transparent-white-rgb-16bit.png',
  ])('makes the white pixels of %s transparent', async (fileName) => {
    const image = new Ctor(fs.readFileSync(`test/images/${fileName}`));
    const pixels = await image.decode();
    const alpha = [];
    const white = [];
    for (let i = 0; i < pixels.length; i += 4) {
      alpha.push(pixels[i + 3]);
      white.push(
        pixels[i] === 255 && pixels[i + 1] === 255 && pixels[i + 2] === 255,
      );
    }
    expect(white).toContain(true);
    expect(alpha).toEqual(white.map((isWhite) => (isWhite ? 0 : 255)));
  });
});
