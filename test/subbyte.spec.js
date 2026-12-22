import zlib from 'zlib';
import PNGNode from '../lib/png-js.cjs';
import PNGBrowser from '../lib/png-js.browser.js';

// Sub-byte bit depths (1/2/4-bit) pack multiple pixels per byte, so
// scanlines are byte-padded and filtering treats them as one byte per
// pixel (PNG spec 4.5.2 / 9.2). These tests pin the spec-correct
// behavior: byte-aligned output rows, integer neighbor offsets, and no
// crash on scanlines that are not a whole multiple of pixels.

function makePng({
  width,
  height,
  bitDepth,
  colorType = 0,
  interlace = 0,
  palette,
  alpha,
  rows,
}) {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  // CRC values are zeros: the decoder validates lengths, not checksums.
  const chunk = (type, payload) => {
    const out = Buffer.alloc(12 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    out.write(type, 4, 'ascii');
    payload.copy(out, 8);
    return out;
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType; // grayscale by default
  ihdr[12] = interlace;

  // Each row: [filterType, ...packedBytes]
  const raw = Buffer.concat(rows.map((row) => Buffer.from(row)));

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(alpha ? [chunk('tRNS', Buffer.from(alpha))] : []),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function decode(buffer) {
  return new PNGNode(buffer).decodePixels();
}

describe('sub-byte bit depths', () => {
  test('1-bit rows pad to whole bytes (7px wide, filter None)', async () => {
    // One packed byte per row; bit 0 of the byte is padding.
    const rows = [
      [0, 0b10101010],
      [0, 0b01010100],
      [0, 0b11110000],
    ];
    const pixels = await decode(
      makePng({ width: 7, height: 3, bitDepth: 1, rows }),
    );
    expect(Array.from(pixels)).toEqual([0b10101010, 0b01010100, 0b11110000]);
  });

  test('non-aligned width does not crash on filter None', async () => {
    // 1x2 4-bit: half a byte of pixels per row, one padded byte stored.
    // The old decoder threw an uncatchable RangeError here.
    const rows = [
      [0, 0x70],
      [0, 0x30],
    ];
    const pixels = await decode(
      makePng({ width: 1, height: 2, bitDepth: 4, rows }),
    );
    expect(Array.from(pixels)).toEqual([0x70, 0x30]);
  });

  test('Sub filter uses a one-byte pixel offset', async () => {
    // 6px 4-bit = 3 packed bytes/row. Raw row [0x12, 0x34, 0x56]
    // Sub-filtered with bpp=1: [0x12, 0x34-0x12, 0x56-0x34].
    const rows = [[1, 0x12, 0x22, 0x22]];
    const pixels = await decode(
      makePng({ width: 6, height: 1, bitDepth: 4, rows }),
    );
    expect(Array.from(pixels)).toEqual([0x12, 0x34, 0x56]);
  });

  test('Up filter reads the previous padded row', async () => {
    // 3px 4-bit = ceil(1.5) = 2 bytes/row.
    const rows = [
      [0, 0x10, 0x20],
      [2, 0x05, 0x05], // row1 = row0 + delta
    ];
    const pixels = await decode(
      makePng({ width: 3, height: 2, bitDepth: 4, rows }),
    );
    expect(Array.from(pixels)).toEqual([0x10, 0x20, 0x15, 0x25]);
  });

  test('Average and Paeth filters decode without fractional offsets', async () => {
    // 3px 4-bit, rows: None, Average, Paeth.
    // row0 raw: [0x40, 0x60]
    // row1 raw: [0x42, 0x63] -> avg-filtered:
    //   b0: 0x42 - floor((0 + 0x40)/2)    = 0x42 - 0x20 = 0x22
    //   b1: 0x63 - floor((0x42 + 0x60)/2) = 0x63 - 0x51 = 0x12
    // row2 raw: [0x44, 0x66] -> paeth-filtered (predictor = nearest of
    //   left/up/upleft):
    //   b0: left=0, up=0x42, upleft=0     -> p=0x42, pred=up   -> 0x02
    //   b1: left=0x44, up=0x63, upleft=0x42 -> p=0x65, pred=up -> 0x03
    const rows = [
      [0, 0x40, 0x60],
      [3, 0x22, 0x12],
      [4, 0x02, 0x03],
    ];
    const pixels = await decode(
      makePng({ width: 3, height: 3, bitDepth: 4, rows }),
    );
    expect(Array.from(pixels)).toEqual([0x40, 0x60, 0x42, 0x63, 0x44, 0x66]);
  });
});

// Packs one row of samples most significant bits first, padded to a whole
// byte (PNG spec 7.2), behind filter type 0 (None).
function packRow(samples, bitDepth) {
  const row = Array(1 + Math.ceil((samples.length * bitDepth) / 8)).fill(0);
  samples.forEach((sample, i) => {
    const bit = i * bitDepth;
    row[1 + (bit >> 3)] |= sample << (8 - bitDepth - (bit & 7));
  });
  return row;
}

// Adam7 passes as [x0, y0, dx, dy] (PNG spec 8.2).
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

// Packs an image given as rows of samples, either row by row or as the
// rows of its seven Adam7 passes, where an empty pass has no rows.
function packImage(image, bitDepth, interlace) {
  if (!interlace) return image.map((samples) => packRow(samples, bitDepth));
  const rows = [];
  for (const [x0, y0, dx, dy] of adam7) {
    for (let y = y0; y < image.length; y += dy) {
      const samples = image[y].filter((_, x) => x >= x0 && (x - x0) % dx === 0);
      if (samples.length) rows.push(packRow(samples, bitDepth));
    }
  }
  return rows;
}

function makeImage({ image, bitDepth, interlace = 0, ...rest }) {
  return makePng({
    width: image[0].length,
    height: image.length,
    bitDepth,
    interlace,
    rows: packImage(image, bitDepth, interlace),
    ...rest,
  });
}

// A 10x10 image keeps every Adam7 pass non-empty and its rows unaligned.
const pattern = (bitDepth) =>
  Array.from({ length: 10 }, (_, y) =>
    Array.from({ length: 10 }, (_, x) => (x * 3 + y * 7) % (1 << bitDepth)),
  );

const gray = (image, bitDepth) =>
  image.flat().flatMap((sample) => {
    const v = (sample * 255) / ((1 << bitDepth) - 1);
    return [v, v, v, 255];
  });

describe.each([PNGNode, PNGBrowser])('unpackPaletteIndices', (Ctor) => {
  test.each([
    [1, 0],
    [2, 0],
    [4, 0],
    [8, 0],
    [4, 1],
  ])(
    'unpacks %i-bit indices with interlace method %i',
    (bitDepth, interlace) => {
      const image = pattern(bitDepth);
      const palette = Array.from({ length: 1 << bitDepth }, (_, i) => [
        i,
        i,
        i,
      ]);
      const png = new Ctor(
        makeImage({ image, bitDepth, interlace, colorType: 3, palette }),
      );
      const pixels = png.decodePixelsSync();
      const packedRows = pixels.slice();

      expect(png.unpackPaletteIndices(pixels)).toEqual(
        Uint8Array.from(image.flat()),
      );
      expect(pixels).toEqual(packedRows);
    },
  );
});

describe.each([
  ['node', PNGNode],
  ['browser module', PNGBrowser],
  ['standalone browser', PNG],
])('%s sub-byte decode', (_, Ctor) => {
  test('unfilters every filter type with one-byte offsets', async () => {
    // 3px 4-bit rows of 2 bytes: None, Average and Paeth as in the tests
    // above, then Sub to [0x12, 0x34] and Up to [0x17, 0x39].
    const rows = [
      [0, 0x40, 0x60],
      [3, 0x22, 0x12],
      [4, 0x02, 0x03],
      [1, 0x12, 0x22],
      [2, 0x05, 0x05],
    ];
    const png = new Ctor(makePng({ width: 3, height: 5, bitDepth: 4, rows }));
    expect(Array.from(await png.decodePixels())).toEqual([
      0x40, 0x60, 0x42, 0x63, 0x44, 0x66, 0x12, 0x34, 0x17, 0x39,
    ]);
  });

  test('rescales 1-bit grayscale to 0 and 255', async () => {
    const image = [
      [1, 0, 1, 1, 0, 0, 1],
      [0, 1, 0, 0, 1, 1, 0],
    ];
    const png = new Ctor(makeImage({ image, bitDepth: 1 }));
    expect(Array.from(await png.decode())).toEqual(gray(image, 1));
  });

  test.each([2, 4])('rescales %s-bit grayscale to 8 bits', async (bitDepth) => {
    const image = pattern(bitDepth);
    const png = new Ctor(makeImage({ image, bitDepth }));
    expect(Array.from(await png.decode())).toEqual(gray(image, bitDepth));
  });

  test.each([1, 2, 4])('looks up %s-bit palette indices', async (bitDepth) => {
    const entries = 1 << bitDepth;
    const palette = Array.from({ length: entries }, (_, i) => [i, 100 + i, 7]);
    const alpha = Array.from({ length: entries }, (_, i) => 255 - i);
    const image = pattern(bitDepth);
    const png = new Ctor(
      makeImage({ image, bitDepth, colorType: 3, palette, alpha }),
    );
    expect(Array.from(await png.decode())).toEqual(
      image.flat().flatMap((i) => [...palette[i], alpha[i]]),
    );
  });

  test.each([1, 2, 4])(
    'decodes %s-bit indices past the palette as opaque black',
    async (bitDepth) => {
      const entries = (1 << bitDepth) - 1;
      const palette = Array.from({ length: entries }, (_, i) => [i, 100, 7]);
      const image = pattern(bitDepth);
      const png = new Ctor(
        makeImage({ image, bitDepth, colorType: 3, palette }),
      );
      expect(Array.from(await png.decode())).toEqual(
        image
          .flat()
          .flatMap((i) =>
            i < entries ? [...palette[i], 255] : [0, 0, 0, 255],
          ),
      );
    },
  );

  test.each([1, 2, 4])(
    'decodes %s-bit Adam7 interlaced grayscale',
    async (bitDepth) => {
      const image = pattern(bitDepth);
      const png = new Ctor(makeImage({ image, bitDepth, interlace: 1 }));
      expect(Array.from(await png.decode())).toEqual(gray(image, bitDepth));
    },
  );

  test.each([1, 2, 4])(
    'decodes %s-bit Adam7 interlaced pixels into packed rows',
    async (bitDepth) => {
      const image = pattern(bitDepth);
      const interlaced = new Ctor(makeImage({ image, bitDepth, interlace: 1 }));
      const progressive = new Ctor(makeImage({ image, bitDepth }));
      expect(Array.from(await interlaced.decodePixels())).toEqual(
        Array.from(await progressive.decodePixels()),
      );
    },
  );

  test('decodes Adam7 interlaced palette indices', async () => {
    const palette = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [9, 9, 9],
    ];
    const alpha = [10, 20, 30, 40];
    const image = pattern(2);
    const png = new Ctor(
      makeImage({
        image,
        bitDepth: 2,
        colorType: 3,
        palette,
        alpha,
        interlace: 1,
      }),
    );
    expect(Array.from(await png.decode())).toEqual(
      image.flat().flatMap((i) => [...palette[i], alpha[i]]),
    );
  });
});
