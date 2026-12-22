import fs from 'fs';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'zlib';
import PNGNode from '../lib/png-js.cjs';

const createImageData = (width, height) => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4),
});

// A canvas element with a 300x150 bitmap by default. Setting its width or
// height resizes the bitmap and clears it to transparent black, while its 2D
// context has no width or height of its own (HTML 4.12.5). toDataURL() hands
// out the bitmap as ImageData, which drawImage() in makeContext() reads.
function makeCanvas() {
  let width = 300;
  let height = 150;
  let bitmap = makeContext(width, height);
  const context = {
    clearRect: (...args) => bitmap.clearRect(...args),
    putImageData: (...args) => bitmap.putImageData(...args),
  };
  return {
    get width() {
      return width;
    },
    set width(value) {
      width = value;
      bitmap = makeContext(width, height);
    },
    get height() {
      return height;
    },
    set height(value) {
      height = value;
      bitmap = makeContext(width, height);
    },
    getContext: () => context,
    toDataURL: () => ({ width, height, data: bitmap.data.slice() }),
  };
}

// An image that decodes its source in parallel, after the images that are
// still decoding, as browsers decode data URLs. Until it has, it is not
// fully decodable and drawImage() in makeContext() draws nothing (HTML,
// "check the usability of the image argument"), and decode() resolves once
// it has.
let decoding = 0;
class Image {
  get src() {
    return this.source;
  }
  set src(source) {
    this.source = source;
    this.complete = false;
    this.decoded = new Promise((resolve) =>
      setTimeout(resolve, decoding++),
    ).then(() => {
      decoding--;
      this.complete = true;
    });
  }
  decode() {
    return this.decoded;
  }
}

// decodeFrames() turns every frame into an image through a scratch 2D
// canvas, which jsdom does not provide, so load the standalone browser build
// with a stub canvas instead of the global PNG. The stub's images hold the
// canvas bitmap in place of a data URL.
function loadStandalone() {
  const context = {
    document: { createElement: makeCanvas },
    Image,
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  context.window = context;
  for (const file of ['zlib.js', 'png.js']) {
    runInNewContext(fs.readFileSync(file, 'utf8'), context);
  }
  return context.PNG;
}

const StandalonePNG = loadStandalone();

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
// their own size, offset, dispose_op and blend_op (PNG spec 11.3.6). The
// static image in IDAT is the first frame, or a separate staticImage that is
// not part of the animation (4.9.1), and its data is split over idatChunks
// IDAT chunks. The acTL chunk goes first, after the first fcTL chunk, after
// the IDAT chunks, or nowhere, and its num_frames is numFrames.
function makeApng({
  bitDepth = 8,
  colorType = 6,
  interlace = 0,
  palette,
  alpha,
  frames,
  staticImage,
  idatChunks = 1,
  plays = 0,
  acTL = 'before IDAT',
  numFrames = frames.length,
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
  actl.writeUInt32BE(numFrames, 0);
  actl.writeUInt32BE(plays, 4);

  let sequence = 0;
  const frameChunks = frames.flatMap((frame, i) => {
    const { image, x = 0, y = 0, dispose = 0, blend = 0 } = frame;
    const fctl = Buffer.alloc(26);
    fctl.writeUInt32BE(sequence++, 0);
    fctl.writeUInt32BE(image[0].length, 4);
    fctl.writeUInt32BE(image.length, 8);
    fctl.writeUInt32BE(x, 12);
    fctl.writeUInt32BE(y, 16);
    fctl[24] = dispose;
    fctl[25] = blend;
    if (i === 0 && !staticImage) return [chunk('fcTL', fctl), ...idat(image)];
    const data = deflateSync(packImage(image, bitDepth, interlace));
    const fdat = Buffer.alloc(4 + data.length);
    fdat.writeUInt32BE(sequence++, 0);
    data.copy(fdat, 4);
    return [chunk('fcTL', fctl), chunk('fdAT', fdat)];
  });

  const chunks = [
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(alpha ? [chunk('tRNS', Buffer.from(alpha))] : []),
    ...(staticImage ? idat(staticImage) : []),
    ...frameChunks,
  ];
  const type = (c) => c.toString('ascii', 4, 8);
  if (acTL === 'before IDAT') {
    chunks.unshift(chunk('acTL', actl));
  } else if (acTL === 'after fcTL') {
    const fcTL = chunks.findIndex((c) => type(c) === 'fcTL');
    chunks.splice(fcTL + 1, 0, chunk('acTL', actl));
  } else if (acTL === 'after IDAT') {
    const lastIdat = chunks.findLastIndex((c) => type(c) === 'IDAT');
    chunks.splice(lastIdat + 1, 0, chunk('acTL', actl));
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...chunks,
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

  test('makes each frame image the size of its frame', () => {
    const frames = [
      { image: makeImage(301, 151, () => [0, 0, 0, 255]) },
      { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      { image: makeImage(7, 6, rgba(100)), x: 1, y: 3 },
      { image: makeImage(1, 1, rgba(150)), x: 9, y: 8 },
    ];
    const png = new StandalonePNG(makeApng({ frames }));
    png.decodeFrames({ createImageData });
    expect(
      png.animation.frames.map(({ image }) => [
        image.src.width,
        image.src.height,
      ]),
    ).toEqual(frames.map(({ image }) => [image[0].length, image.length]));
  });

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

  test.each([
    ['none', false],
    ['none', true],
    ['after IDAT', false],
    ['after IDAT', true],
  ])(
    'decodes a PNG with acTL %s as a static image (separate static image %s)',
    (acTL, separate) => {
      const staticImage = separate ? makeImage(10, 9, rgba(70)) : undefined;
      const frames = [
        { image: makeImage(10, 9, rgba(0)) },
        { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      ];
      const png = new StandalonePNG(makeApng({ acTL, frames, staticImage }));
      const pixels = (staticImage || frames[0].image).flat(2);
      expect(png.animation).toBe(null);
      expect(Buffer.from(png.imgData)).toEqual(
        deflateSync(packImage(staticImage || frames[0].image, 8, 0)),
      );
      expect(Array.from(png.decode())).toEqual(pixels);
      expect(Array.from(png.decodePixels())).toEqual(pixels);
    },
  );

  test('decodes the frames of an APNG with two fcTL chunks before IDAT', () => {
    const frames = [
      { image: makeImage(10, 9, rgba(0)) },
      { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
    ];
    const apng = makeApng({ frames });
    const fcTL = apng.indexOf('fcTL') - 4;
    expect(
      decodeFrames(
        Buffer.concat([apng.subarray(0, fcTL + 38), apng.subarray(fcTL)]),
      ),
    ).toEqual(frames.map(({ image }) => image.flat(2)));
  });

  test('decodes a PNG with two fcTL chunks before IDAT and no acTL as a static image', () => {
    const frames = [{ image: makeImage(10, 9, rgba(0)) }];
    const apng = makeApng({ acTL: 'none', frames });
    const fcTL = apng.indexOf('fcTL') - 4;
    const png = new StandalonePNG(
      Buffer.concat([apng.subarray(0, fcTL + 38), apng.subarray(fcTL)]),
    );
    expect(png.animation).toBe(null);
    expect(Array.from(png.decode())).toEqual(frames[0].image.flat(2));
  });

  test('ignores a second acTL after the frames of an APNG', () => {
    const frames = [
      { image: makeImage(10, 9, rgba(0)) },
      { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      { image: makeImage(3, 2, rgba(90)), x: 1, y: 1 },
    ];
    const apng = makeApng({ frames });
    const acTL = apng.indexOf('acTL') - 4;
    const iend = apng.length - 12;
    const png = Buffer.concat([
      apng.subarray(0, iend),
      apng.subarray(acTL, acTL + 20),
      apng.subarray(iend),
    ]);
    expect(decodeFrames(png)).toEqual(frames.map(({ image }) => image.flat(2)));
  });

  test('decodes the frames of an APNG whose acTL follows the first fcTL', () => {
    const frames = [
      { image: makeImage(10, 9, rgba(0)) },
      { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
    ];
    expect(decodeFrames(makeApng({ acTL: 'after fcTL', frames }))).toEqual(
      frames.map(({ image }) => image.flat(2)),
    );
  });

  test.each([
    ['3', 3],
    ['2^31 - 1', 0x7fffffff],
  ])(
    'decodes the frames of an APNG whose acTL counts %s frames but has 2',
    (_, numFrames) => {
      const frames = [
        { image: makeImage(10, 9, rgba(0)) },
        { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      ];
      expect(decodeFrames(makeApng({ numFrames, frames }))).toEqual(
        frames.map(({ image }) => image.flat(2)),
      );
    },
  );

  test('decodes the first num_frames frames of an APNG with more fcTL chunks', () => {
    const frames = [
      { image: makeImage(10, 9, rgba(0)) },
      { image: makeImage(4, 3, rgba(50)), x: 5, y: 2 },
      { image: makeImage(3, 2, rgba(90)), x: 1, y: 1 },
    ];
    expect(decodeFrames(makeApng({ numFrames: 2, frames }))).toEqual(
      frames.slice(0, 2).map(({ image }) => image.flat(2)),
    );
  });

  test.each([
    ['whose acTL counts 0 frames', 0, 0, 1],
    ['whose acTL counts 2^31 frames', 0x80000000, 0, 1],
    ['whose acTL counts 2^31 plays', 1, 0x80000000, 1],
    ['without fcTL chunks', 1, 0, 0],
  ])('decodes an APNG %s as a static image', (_, numFrames, plays, fcTL) => {
    const staticImage = makeImage(10, 9, rgba(0));
    const frames = [{ image: makeImage(4, 3, rgba(50)) }].slice(0, fcTL);
    const png = new StandalonePNG(
      makeApng({ numFrames, plays, frames, staticImage }),
    );
    expect(png.animation).toBe(null);
    expect(Array.from(png.decode())).toEqual(staticImage.flat(2));
  });

  test('keeps the acTL of an APNG that counts 2^31 - 1 plays', () => {
    const png = new StandalonePNG(
      makeApng({
        plays: 0x7fffffff,
        frames: [{ image: makeImage(4, 3, rgba(50)) }],
      }),
    );
    expect(png.animation.numPlays).toBe(0x7fffffff);
  });

  test('skips an fcTL without IDAT after an acTL that counts 2^31 frames', () => {
    const chunk = (type, payload) => {
      const out = Buffer.alloc(12 + payload.length);
      out.writeUInt32BE(payload.length, 0);
      out.write(type, 4, 'ascii');
      payload.copy(out, 8);
      return out;
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(0x80000000, 0);
    const fctl = Buffer.alloc(26);
    fctl.writeUInt32BE(2, 4);
    fctl.writeUInt32BE(1, 8);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('acTL', actl),
      chunk('fcTL', fctl),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(new StandalonePNG(png).animation).toBe(null);
  });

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

// A 2D context over a width x height RGBA buffer with the canvas operations
// that decodeFrames() and renderFrame() use. drawImage() composites with
// source-over, the canvas default.
function makeContext(width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  const each = (x, y, w, h, fn) => {
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        if (x + col < width && y + row < height) {
          fn(((y + row) * width + x + col) * 4, (row * w + col) * 4);
        }
      }
    }
  };
  return {
    data,
    createImageData,
    clearRect(x, y, w, h) {
      each(x, y, w, h, (i) => data.fill(0, i, i + 4));
    },
    getImageData(x, y, w, h) {
      const imageData = createImageData(w, h);
      each(x, y, w, h, (i, j) =>
        imageData.data.set(data.subarray(i, i + 4), j),
      );
      return imageData;
    },
    putImageData(imageData, x, y) {
      const { width: w, height: h } = imageData;
      each(x, y, w, h, (i, j) =>
        data.set(imageData.data.subarray(j, j + 4), i),
      );
    },
    drawImage({ src, complete }, x, y) {
      if (!complete) return;
      each(x, y, src.width, src.height, (i, j) => {
        const a = src.data[j + 3] / 255;
        const b = (data[i + 3] / 255) * (1 - a);
        const out = a + b;
        for (let c = 0; c < 3; c++) {
          data[i + c] = out && (src.data[j + c] * a + data[i + c] * b) / out;
        }
        data[i + 3] = out * 255;
      });
    },
  };
}

// Decodes the frames of a PNG and waits until their images can be drawn, as
// callers of renderFrame() in a browser must.
async function decodeFrameImages(png, ctx) {
  png.decodeFrames(ctx);
  await Promise.all(png.animation.frames.map(({ image }) => image.decode()));
}

// The canvas after each frame of two plays of an APNG, rendered in order the
// way animate() loops.
async function renderFrames(buffer) {
  const png = new StandalonePNG(buffer);
  const ctx = makeContext(png.width, png.height);
  await decodeFrameImages(png, ctx);
  const { frames } = png.animation;
  return [...frames, ...frames].map((_, i) => {
    png.renderFrame(ctx, i % frames.length);
    return Array.from(ctx.data);
  });
}

const twoPlays = (canvases) => [...canvases, ...canvases];

const APNG_DISPOSE_OP_BACKGROUND = 1;
const APNG_DISPOSE_OP_PREVIOUS = 2;
const APNG_BLEND_OP_OVER = 1;
const red = [255, 0, 0, 255];
const green = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
const white = [255, 255, 255, 255];
const clear = [0, 0, 0, 0];

describe('standalone browser APNG rendering', () => {
  test.each([0, APNG_BLEND_OP_OVER])(
    'reverts a frame with APNG_DISPOSE_OP_PREVIOUS to the canvas before it (blend_op %s)',
    async (blend) => {
      const frames = [
        {
          image: [
            [red, green, red],
            [green, red, green],
          ],
        },
        {
          image: [[blue, white]],
          x: 1,
          y: 1,
          dispose: APNG_DISPOSE_OP_PREVIOUS,
          blend,
        },
        { image: [[white]] },
      ];
      expect(await renderFrames(makeApng({ frames }))).toEqual(
        twoPlays([
          [red, green, red, green, red, green].flat(),
          [red, green, red, green, blue, white].flat(),
          [white, green, red, green, red, green].flat(),
        ]),
      );
    },
  );

  test('reverts consecutive frames with APNG_DISPOSE_OP_PREVIOUS', async () => {
    const frames = [
      { image: [[red, red, red]], dispose: APNG_DISPOSE_OP_BACKGROUND },
      { image: [[green, green]], dispose: APNG_DISPOSE_OP_PREVIOUS },
      { image: [[blue, clear, blue]], dispose: APNG_DISPOSE_OP_PREVIOUS },
      { image: [[white, clear]], x: 1, blend: APNG_BLEND_OP_OVER },
    ];
    expect(await renderFrames(makeApng({ frames }))).toEqual(
      twoPlays([
        [red, red, red].flat(),
        [green, green, clear].flat(),
        [blue, clear, blue].flat(),
        [clear, white, clear].flat(),
      ]),
    );
  });

  test('treats APNG_DISPOSE_OP_PREVIOUS on the first frame as APNG_DISPOSE_OP_BACKGROUND', async () => {
    const frames = [
      {
        image: [
          [red, clear],
          [red, red],
        ],
        dispose: APNG_DISPOSE_OP_PREVIOUS,
        blend: APNG_BLEND_OP_OVER,
      },
      { image: [[green]], x: 1, blend: APNG_BLEND_OP_OVER },
    ];
    expect(await renderFrames(makeApng({ frames }))).toEqual(
      twoPlays([
        [red, clear, red, red].flat(),
        [clear, green, clear, clear].flat(),
      ]),
    );
  });

  // A blue frame with APNG_DISPOSE_OP_PREVIOUS, then a transparent frame.
  const previousThenClear = [
    { image: [[red]] },
    { image: [[green]] },
    { image: [[blue]], dispose: APNG_DISPOSE_OP_PREVIOUS },
    { image: [[clear]], blend: APNG_BLEND_OP_OVER },
  ];

  test('reverts a 1x1 frame with APNG_DISPOSE_OP_PREVIOUS', async () => {
    expect(await renderFrames(makeApng({ frames: previousThenClear }))).toEqual(
      twoPlays([red, green, blue, green]),
    );
  });

  test('reverts to the canvas of the same context when one PNG renders to two', async () => {
    const png = new StandalonePNG(makeApng({ frames: previousThenClear }));
    const first = makeContext(1, 1);
    const second = makeContext(1, 1);
    await decodeFrameImages(png, first);
    [0, 1, 2].forEach((i) => png.renderFrame(first, i));
    png.renderFrame(second, 2);
    png.renderFrame(first, 3);
    png.renderFrame(second, 3);
    expect(Array.from(first.data)).toEqual(green);
    expect(Array.from(second.data)).toEqual(clear);
  });

  test('renders the frame after APNG_DISPOSE_OP_PREVIOUS out of order', () => {
    const png = new StandalonePNG(makeApng({ frames: previousThenClear }));
    const ctx = makeContext(1, 1);
    png.decodeFrames(ctx);
    expect(() => png.renderFrame(ctx, 3)).not.toThrow();
  });

  test('skips the revert when another frame was saved last', async () => {
    const frames = [
      { image: [[red, red]] },
      { image: [[green]], dispose: APNG_DISPOSE_OP_PREVIOUS },
      { image: [[blue, blue]] },
      { image: [[green]], x: 1, dispose: APNG_DISPOSE_OP_PREVIOUS },
      { image: [[clear]], blend: APNG_BLEND_OP_OVER },
    ];
    const png = new StandalonePNG(makeApng({ frames }));
    const ctx = makeContext(2, 1);
    await decodeFrameImages(png, ctx);
    [0, 1, 2].forEach((i) => png.renderFrame(ctx, i));
    png.renderFrame(ctx, 4);
    expect(Array.from(ctx.data)).toEqual([blue, blue].flat());
  });

  test('draws a frame without the pixels of a larger frame before it', async () => {
    const frames = [
      { image: [[red, red, red]], dispose: APNG_DISPOSE_OP_BACKGROUND },
      { image: [[green]], blend: APNG_BLEND_OP_OVER },
    ];
    expect(await renderFrames(makeApng({ frames }))).toEqual(
      twoPlays([[red, red, red].flat(), [green, clear, clear].flat()]),
    );
  });

  test.each([
    [301, 1],
    [1, 151],
  ])('draws a %sx%s frame in full', async (width, height) => {
    const pixel = (x, y) => [x & 255, y & 255, (x + y) & 255, 255];
    const frames = [{ image: makeImage(width, height, pixel) }];
    expect(await renderFrames(makeApng({ frames }))).toEqual(
      twoPlays([frames[0].image.flat(2)]),
    );
  });
});

// A canvas whose 2D context keeps a copy of its pixels after every
// drawImage(), which renderFrame() calls once for each frame.
function recordingCanvas(width, height) {
  const ctx = makeContext(width, height);
  const drawn = [];
  const { drawImage } = ctx;
  ctx.drawImage = (...args) => {
    drawImage(...args);
    drawn.push(Array.from(ctx.data));
  };
  return { canvas: { getContext: () => ctx }, ctx, drawn };
}

describe('standalone browser APNG animation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A 2x1 red frame, then a 1x1 green frame over its left pixel, played twice.
  const redThenGreen = makeApng({
    plays: 2,
    frames: [{ image: [[red, red]] }, { image: [[green]] }],
  });
  const redThenGreenFrames = twoPlays([[red, red].flat(), [green, red].flat()]);

  test('draws every frame of the first play once their images have decoded', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { canvas, drawn } = recordingCanvas(2, 1);
    png.render(canvas);
    await vi.runAllTimersAsync();
    expect(drawn).toEqual(redThenGreenFrames);
  });

  test('resolves render() after drawing the first frame', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { canvas, drawn } = recordingCanvas(2, 1);
    const firstFrame = png.render(canvas).then(() => drawn.length);
    await vi.runAllTimersAsync();
    await expect(firstFrame).resolves.toBe(1);
  });

  test('renders an APNG again to the canvas it is decoding for', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { canvas, drawn } = recordingCanvas(2, 1);
    png.render(canvas);
    png.render(canvas);
    await vi.runAllTimersAsync();
    expect(drawn).toEqual(redThenGreenFrames);
  });

  test('animates one APNG on two canvases at once', async () => {
    const png = new StandalonePNG(redThenGreen);
    const first = recordingCanvas(2, 1);
    const second = recordingCanvas(2, 1);
    png.decodeFrames(first.ctx);
    png.animate(first.ctx);
    png.animate(second.ctx);
    await vi.runAllTimersAsync();
    expect(first.drawn).toEqual(redThenGreenFrames);
    expect(second.drawn).toEqual(redThenGreenFrames);
  });

  test('does not start an animation stopped while its frames decode', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { canvas, drawn } = recordingCanvas(2, 1);
    png.render(canvas);
    png.stopAnimation();
    await vi.runAllTimersAsync();
    expect(drawn).toEqual([]);
  });

  test('does not draw over a PNG rendered to the canvas while it decodes', async () => {
    const first = new StandalonePNG(redThenGreen);
    const second = new StandalonePNG(
      makeApng({ plays: 1, frames: [{ image: [[blue, blue]] }] }),
    );
    const { canvas, drawn } = recordingCanvas(2, 1);
    first.render(canvas);
    second.render(canvas);
    await vi.runAllTimersAsync();
    expect(drawn).toEqual([[blue, blue].flat()]);
  });

  test('waits for every frame image, whichever decodes last', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { ctx, drawn } = recordingCanvas(2, 1);
    png.decodeFrames(ctx);
    const finish = png.animation.frames.map(({ image }) => {
      let resolve;
      image.decode = () => new Promise((r) => (resolve = r));
      return () => resolve();
    });
    png.animate(ctx);
    finish[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual([]);
    finish[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn[0]).toEqual([red, red].flat());
  });

  test('does not start an animation stopped after it was rendered again', async () => {
    const png = new StandalonePNG(redThenGreen);
    const { canvas, drawn } = recordingCanvas(2, 1);
    png.render(canvas);
    png.render(canvas);
    png.stopAnimation();
    await vi.runAllTimersAsync();
    expect(drawn).toEqual([]);
  });

  test.each(['none', 'after IDAT'])(
    'renders a PNG with acTL %s as a static image',
    async (acTL) => {
      const png = new StandalonePNG(
        makeApng({
          acTL,
          plays: 1,
          staticImage: [[red, red]],
          frames: [{ image: [[green, green]] }, { image: [[blue]] }],
        }),
      );
      const { canvas, ctx, drawn } = recordingCanvas(2, 1);
      png.render(canvas);
      await vi.runAllTimersAsync();
      expect(drawn).toEqual([]);
      expect(Array.from(ctx.data)).toEqual([red, red].flat());
    },
  );

  test.each([
    ['3', 3],
    ['2^31 - 1', 0x7fffffff],
  ])(
    'plays the frames of an APNG whose acTL counts %s frames but has 2',
    async (_, numFrames) => {
      const png = new StandalonePNG(
        makeApng({
          numFrames,
          plays: 2,
          frames: [{ image: [[red, red]] }, { image: [[green]] }],
        }),
      );
      const { canvas, drawn } = recordingCanvas(2, 1);
      png.render(canvas);
      await vi.runAllTimersAsync();
      expect(drawn).toEqual(redThenGreenFrames);
    },
  );

  test('plays the first num_frames frames of an APNG with more fcTL chunks', async () => {
    const png = new StandalonePNG(
      makeApng({
        numFrames: 2,
        plays: 2,
        frames: [
          { image: [[red, red]] },
          { image: [[green]] },
          { image: [[blue]] },
        ],
      }),
    );
    const { canvas, drawn } = recordingCanvas(2, 1);
    png.render(canvas);
    await vi.runAllTimersAsync();
    expect(drawn).toEqual(redThenGreenFrames);
  });

  test.each([
    ['whose acTL counts 0 frames', 0, 0, 1],
    ['whose acTL counts 2^31 frames', 0x80000000, 0, 1],
    ['whose acTL counts 2^31 plays', 1, 0x80000000, 1],
    ['without fcTL chunks', 1, 0, 0],
  ])(
    'renders an APNG %s as a static image',
    async (_, numFrames, plays, fcTL) => {
      const frames = [{ image: [[green, green]] }].slice(0, fcTL);
      const png = new StandalonePNG(
        makeApng({ numFrames, plays, frames, staticImage: [[red, red]] }),
      );
      const { canvas, ctx, drawn } = recordingCanvas(2, 1);
      png.render(canvas);
      await vi.runAllTimersAsync();
      expect(drawn).toEqual([]);
      expect(Array.from(ctx.data)).toEqual([red, red].flat());
    },
  );

  test('stops a PNG without animation', () => {
    const png = new StandalonePNG(fs.readFileSync('test/images/rgb-8bit.png'));
    expect(() => png.stopAnimation()).not.toThrow();
  });
});
