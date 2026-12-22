## png.js changelog

### Unreleased

#### Fixed

- Decode a palette index past the last `PLTE` entry as opaque black, as libpng does and the PNG specification requires. `decode()` returned transparent black for it.
- Ignore a `tRNS` chunk with more entries than the palette on indexed images, as libpng does, instead of applying its alphas.

### [3.2.0] - 20-12-2026

#### Added

- Add `unpackPaletteIndices(pixels)` to the packaged decoder to read one index per pixel from decoded indexed PNG rows.

#### Fixed

- Decode 1, 2 and 4-bit grayscale and indexed images into RGBA pixels with `decode()` in the packaged and standalone browser decoders. Their packed samples were read as whole bytes and grayscale was not rescaled to 8 bits, so `decode()` returned wrong colors, and `decodePixels()` scrambled Adam7 interlaced ones.
- Apply the `tRNS` color key of grayscale and truecolor images in `decode()`. Pixels that match the key are now transparent instead of opaque, and 16-bit images are matched on the full 16-bit sample.
- Ignore a `tRNS` chunk of the wrong length on grayscale and truecolor images, as libpng does, instead of reading a color key from missing bytes.
- Decode every palette entry of indexed images that have no `tRNS` chunk. The last quarter of the palette decoded as transparent black.
- Pad `transparency.indexed` with opaque entries to 256 entries instead of 255, as libpng does, so palette index 255 of a 256-color image is no longer decoded as transparent (#16).
- Decode APNG frames that are smaller than the image in the standalone browser decoder. Their data was unfiltered at the image size instead of the frame's `fcTL` size, so `decodeFrames()` returned garbage pixels or failed with `Invalid filter algorithm`.
- Decode the static image of APNGs whose first frame is the static image in the standalone browser decoder. Its `IDAT` data was only kept as the first frame, so `imgData` was empty, `decode()` returned a blank image and `decodePixels()` an empty array.
- Revert frames with `APNG_DISPOSE_OP_PREVIOUS` to the canvas as it was before the frame in the standalone browser decoder, and clear them when they are the first frame. `renderFrame()` put the frame's own pixels back, so the frame stayed on the canvas.
- Draw APNG frames at their own size in the standalone browser decoder. `decodeFrames()` set the width and height of its scratch canvas on the 2D context instead of the canvas, so every frame image was 300x150: frames larger than that were cut off, and smaller frames drew pixels of the larger frames before them onto the canvas.
- Draw the first frame of APNGs on their first play in the standalone browser decoder. `animate()` drew it before its image had decoded, so browsers drew nothing and the frames after it were drawn without its pixels. For APNGs, `render()` and `animate()` now return a Promise that resolves once every frame image has decoded and the first frame is drawn, and rejects on errors in it, and `PNG.load()` resolves after it.
- Decode PNGs without an `acTL` chunk before their `IDAT` chunks as static images in the standalone browser decoder, as the PNG spec requires to recognize an APNG. Their `fcTL` and `fdAT` chunks made the constructor throw when there was no `acTL` chunk, and an `acTL` chunk after `IDAT` animated the frames instead of showing the static image.
- Play the frames an APNG has when its `acTL` chunk counts more in the standalone browser decoder, and show the static image when it counts 0 frames, has a `num_frames` or `num_plays` above 2^31 - 1, or the APNG has no `fcTL` chunk. `animate()` looped over the `num_frames` of `acTL`, so it threw a `TypeError` at the first missing frame: the animation stopped after its first play, or `render()` rejected and drew nothing. APNGs with a `num_plays` above 2^31 - 1 played before and now show the static image, as in Chromium. `animation.frames` now also stops at `num_frames`, as `animate()` already did.

### [3.1.0] - 06-12-2026

#### Fixed

- Decode 16-bit grayscale, RGB, and alpha samples into 8-bit RGBA pixels in the packaged and standalone browser decoders (#13).
- Read the `tRNS` color key of grayscale and truecolor images as full 2-byte samples. `transparency.grayscale` was the high byte only (0 for images of 8 bits or less) and `transparency.rgb` held the raw 6 bytes; it now holds one value per channel.
- Decode Adam7 interlaced images less than five pixels wide. Their empty passes no longer read a filter-type byte, which made valid images fail with `Invalid filter algorithm`.

### [3.0.0] - 07-11-2026

#### Breaking changes

- Replace callbacks with Promises for packaged `PNG.decode(path)`, `png.decode()`, and `png.decodePixels()`. Await the result and handle errors with `try`/`catch`.
- Replace the standalone browser `PNG.load(url, canvas, callback)` callback with a Promise that resolves to the PNG instance. The packaged Node.js `PNG.load(path)` remains synchronous.
- Release the source buffer after parsing; `png.data` is now `null` on packaged PNG instances.
- Correct the package's Node.js engine declaration to `>=18`.

#### Added

- Add `png.decodePixelsSync()` for synchronous raw pixel decoding (#92).
- Add CPU and memory benchmarks (#99).

#### Fixed and improved

- Reject invalid PNG signatures, out-of-bounds chunks, and zero-dimension images in the packaged decoder (#100).
- Fix unfiltering of sub-byte images with non-byte-aligned scanlines (#102).
- Reduce decoding memory usage by concatenating IDAT data once and unfiltering scanlines in place (#101, #102).
- Propagate asynchronous read, decompression, and decoding errors through Promise rejections; standalone browser loading also rejects HTTP and network errors.
- Build package entry points during prepack so installations from Git work (#98).
- Declare the MIT license in package metadata (#94) and update dependencies.
- Migrate tests from Jest to Vitest (#97) and expand chunk decoding coverage (#107).

### [v2.0.0] - 14-04-2026

- Remove Buffer usage in favor of Uint8Array
- Replace browserify-zlib with fflate
- Add esm and cjs builds for node and browser (#81)

### [v1.0.0] - 17-11-2019

- Initial release of version 1.0.0
