import fs from 'fs';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'zlib';
import PNGNode from '../lib/png-js.cjs';

// decodeFrames() turns every frame into an image through a scratch 2D
// canvas, which jsdom does not provide, so load the standalone browser build
// with a stub canvas instead of the global PNG.
function loadStandalone() {
  const context = {
    document: {
      createElement: () => ({
        getContext: () => ({ clearRect() {}, putImageData() {} }),
        toDataURL: () => 'data:,',
      }),
    },
    Image: class {},
  };
  context.window = context;
  for (const file of ['zlib.js', 'png.js']) {
    runInNewContext(fs.readFileSync(file, 'utf8'), context);
  }
  return context.PNG;
}

const StandalonePNG = loadStandalone();

const createImageData = (width, height) => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4),
});

function decodeFrames(buffer) {
  const png = new StandalonePNG(buffer);
  png.decodeFrames({ createImageData });
  return png.animation.frames.map((frame) => Array.from(frame.imageData.data));
}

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

// Packs rows of pixels, each an array of samples, row by row or as the rows
// of the seven Adam7 passes, where an empty pass has no rows.
function packImage(image, bitDepth, interlace) {
  const passes = interlace ? adam7 : [[0, 0, 1, 1]];
  const rows = [];
  for (const [x0, y0, dx, dy] of passes) {
    for (let y = y0; y < image.length; y += dy) {
      const pixels = image[y].filter((_, x) => x >= x0 && (x - x0) % dx === 0);
      if (pixels.length) rows.push(packRow(pixels.flat(), bitDepth));
    }
  }
  return Buffer.from(rows.flat());
}

// Builds an APNG whose frames after the first are stored in fdAT chunks at
// their own size and offset (PNG spec 11.3.6). The static image in IDAT is
// the first frame, or a separate staticImage that is not part of the
// animation (4.9.1), and its data is split over idatChunks IDAT chunks.
function makeApng({
  bitDepth = 8,
  colorType = 6,
  interlace = 0,
  palette,
  alpha,
  frames,
  staticImage,
  idatChunks = 1,
}) {
  // CRC values are zeros: the decoder validates lengths, not checksums.
  const chunk = (type, payload) => {
    const out = Buffer.alloc(12 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    out.write(type, 4, 'ascii');
    payload.copy(out, 8);
    return out;
  };

  const idat = (image) => {
    const data = deflateSync(packImage(image, bitDepth, interlace));
    const size = Math.ceil(data.length / idatChunks);
    return Array.from({ length: idatChunks }, (_, i) =>
      chunk('IDAT', data.subarray(i * size, (i + 1) * size)),
    );
  };

  const size = staticImage || frames[0].image;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size[0].length, 0);
  ihdr.writeUInt32BE(size.length, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;

  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frames.length, 0);

  let sequence = 0;
  const frameChunks = frames.flatMap(({ image, x = 0, y = 0 }, i) => {
    const fctl = Buffer.alloc(26);
    fctl.writeUInt32BE(sequence++, 0);
    fctl.writeUInt32BE(image[0].length, 4);
    fctl.writeUInt32BE(image.length, 8);
    fctl.writeUInt32BE(x, 12);
    fctl.writeUInt32BE(y, 16);
    if (i === 0 && !staticImage) return [chunk('fcTL', fctl), ...idat(image)];
    const data = deflateSync(packImage(image, bitDepth, interlace));
    const fdat = Buffer.alloc(4 + data.length);
    fdat.writeUInt32BE(sequence++, 0);
    data.copy(fdat, 4);
    return [chunk('fcTL', fctl), chunk('fdAT', fdat)];
  });

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('acTL', actl),
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(alpha ? [chunk('tRNS', Buffer.from(alpha))] : []),
    ...(staticImage ? idat(staticImage) : []),
    ...frameChunks,
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// A width x height image of pixels made by pixel(x, y).
const makeImage = (width, height, pixel) =>
  Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => pixel(x, y)),
  );

const rgba = (seed) => (x, y) => [x * 20 + seed, y * 30, seed, 255 - x - y];

describe('standalone browser APNG frames', () => {
  test.each([0, 1])(
    'decodes RGBA frames smaller than the image (interlace %s)',
    (interlace) => {
      const frames = [
        { image: makeImage(10, 9, rgba(0)) },
        { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
        { image: makeImage(7, 6, rgba(100)), x: 1, y: 3 },
        { image: makeImage(1, 1, rgba(150)), x: 9, y: 8 },
      ];
      expect(decodeFrames(makeApng({ interlace, frames }))).toEqual(
        frames.map(({ image }) => image.flat(2)),
      );
    },
  );

  test.each([0, 1])(
    'decodes 2-bit palette frames smaller than the image (interlace %s)',
    (interlace) => {
      const palette = [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [9, 9, 9],
      ];
      const alpha = [10, 20, 30];
      const index = (x, y) => [(x + 2 * y) % 4];
      const frames = [
        { image: makeImage(11, 10, index) },
        { image: makeImage(3, 5, index), x: 2, y: 4 },
        { image: makeImage(9, 2, index), x: 1, y: 7 },
      ];
      const opaque = [...alpha, 255];
      expect(
        decodeFrames(
          makeApng({
            bitDepth: 2,
            colorType: 3,
            interlace,
            palette,
            alpha,
            frames,
          }),
        ),
      ).toEqual(
        frames.map(({ image }) =>
          image.flat(2).flatMap((i) => [...palette[i], opaque[i]]),
        ),
      );
    },
  );

  test('applies the color key to 4-bit grayscale frames smaller than the image', () => {
    const alpha = [0, 6]; // Gray 6 is transparent.
    const gray = (x, y) => [(x * 3 + y) % 16];
    const frames = [
      { image: makeImage(9, 4, gray) },
      { image: makeImage(5, 3, gray), x: 3, y: 1 },
    ];
    expect(
      decodeFrames(makeApng({ bitDepth: 4, colorType: 0, alpha, frames })),
    ).toEqual(
      frames.map(({ image }) =>
        image
          .flat(2)
          .flatMap((v) => [v * 17, v * 17, v * 17, v === 6 ? 0 : 255]),
      ),
    );
  });

  test.each([
    [0, 1],
    [1, 1],
    [0, 3],
    [1, 3],
  ])(
    'decodes the static image that is also the first frame (interlace %s, %s IDAT chunks)',
    (interlace, idatChunks) => {
      const frames = [
        { image: makeImage(10, 9, rgba(0)) },
        { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      ];
      const png = new StandalonePNG(
        makeApng({ interlace, idatChunks, frames }),
      );
      const pixels = frames[0].image.flat(2);
      expect(Array.from(png.decode())).toEqual(pixels);
      expect(Array.from(png.decodePixels())).toEqual(pixels);
      png.decodeFrames({ createImageData });
      expect(
        png.animation.frames.map((frame) => Array.from(frame.imageData.data)),
      ).toEqual(frames.map(({ image }) => image.flat(2)));
    },
  );

  test.each([
    [0, 1],
    [1, 1],
    [0, 3],
    [1, 3],
  ])(
    'decodes the static image that is not part of the animation (interlace %s, %s IDAT chunks)',
    (interlace, idatChunks) => {
      const staticImage = makeImage(10, 9, rgba(70));
      const frames = [
        { image: makeImage(10, 9, rgba(0)) },
        { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      ];
      const png = new StandalonePNG(
        makeApng({ interlace, idatChunks, frames, staticImage }),
      );
      expect(Array.from(png.decode())).toEqual(staticImage.flat(2));
      expect(Array.from(png.decodePixels())).toEqual(staticImage.flat(2));
      png.decodeFrames({ createImageData });
      expect(
        png.animation.frames.map((frame) => Array.from(frame.imageData.data)),
      ).toEqual(frames.map(({ image }) => image.flat(2)));
    },
  );

  test('decodes the static image of test/images/animated.png like the packaged decoder', async () => {
    const buffer = fs.readFileSync('test/images/animated.png');
    const png = new StandalonePNG(buffer);
    const packaged = new PNGNode(buffer);
    expect(Array.from(png.decodePixels())).toEqual(
      Array.from(await packaged.decodePixels()),
    );
    expect(Array.from(png.decode())).toEqual(
      Array.from(await packaged.decode()),
    );
    png.decodeFrames({ createImageData });
    expect(Array.from(png.animation.frames[0].imageData.data)).toEqual(
      Array.from(png.decode()),
    );
  });
});
