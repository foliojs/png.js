/*
 * MIT LICENSE
 * Copyright (c) 2011 Devon Govett
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this
 * software and associated documentation files (the "Software"), to deal in the Software
 * without restriction, including without limitation the rights to use, copy, modify, merge,
 * publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
 * to whom the Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 * BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

window.PNG = (function () {
  let APNG_DISPOSE_OP_NONE = 0;
  let APNG_DISPOSE_OP_BACKGROUND = 1;
  let APNG_DISPOSE_OP_PREVIOUS = 2;
  let APNG_BLEND_OP_SOURCE = 0;
  let APNG_BLEND_OP_OVER = 1;
  // The canvas region under the last frame with APNG_DISPOSE_OP_PREVIOUS that
  // was rendered to each 2D context, so every canvas reverts to its own.
  let previousRegions = new WeakMap();
  let scratchCanvas = document.createElement('canvas');
  let scratchCtx = scratchCanvas.getContext('2d');
  let makeImage = function (imageData) {
    scratchCanvas.width = imageData.width;
    scratchCanvas.height = imageData.height;
    scratchCtx.clearRect(0, 0, imageData.width, imageData.height);
    scratchCtx.putImageData(imageData, 0, 0);

    const img = new Image();
    img.src = scratchCanvas.toDataURL();
    return img;
  };

  // Unpacks 1, 2 and 4-bit samples the way libpng's png_do_unpack and
  // png_do_expand do, so copyToImageData can read one byte per sample. Rows
  // are packed most significant bits first and padded to a byte (PNG spec
  // 7.2), grayscale is rescaled to 8 bits (13.12) while palette indices are
  // kept, and a grayscale color key adds an alpha byte that is 0 where the
  // sample equals the key before rescaling (11.3.1.1).
  let unpackPixels = function (
    pixels,
    { width, height, bits, colorType },
    key,
  ) {
    const max = (1 << bits) - 1;
    const scale = colorType === 0 ? 255 / max : 1;
    const rowBytes = Math.ceil((width * bits) / 8);
    const out = new Uint8Array(width * height * (key ? 2 : 1));
    let o = 0;

    for (let y = 0; y < height; y++) {
      let p = y * rowBytes;
      let shift = 8 - bits;
      for (let x = 0; x < width; x++) {
        const sample = (pixels[p] >> shift) & max;
        if (shift === 0) {
          shift = 8 - bits;
          p++;
        } else {
          shift -= bits;
        }

        out[o++] = sample * scale;
        if (key) out[o++] = sample === key[0] ? 0 : 255;
      }
    }

    return out;
  };

  // The tRNS color key of a grayscale or truecolor image, masked to the bit
  // depth as decoders must (PNG spec 11.3.1.1), or null without one.
  let colorKey = function ({ bits, transparency }) {
    const max = (1 << bits) - 1;
    if (transparency.grayscale != null) return [transparency.grayscale & max];
    if (transparency.rgb) return transparency.rgb.map((value) => value & max);
    return null;
  };

  class PNG {
    static load(url, canvas) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.onload = async () => {
          if (xhr.status < 200 || xhr.status >= 300) {
            reject(new Error(`Failed to load PNG: HTTP ${xhr.status}`));
            return;
          }
          try {
            const response = xhr.response || xhr.mozResponseArrayBuffer;
            if (!response || response.byteLength === 0) {
              throw new Error('Failed to load PNG: empty response');
            }
            const png = new PNG(new Uint8Array(response));
            if (typeof (canvas && canvas.getContext) === 'function') {
              await png.render(canvas);
            }
            resolve(png);
          } catch (err) {
            reject(err);
          }
        };
        xhr.onerror = () =>
          reject(new Error('Failed to load PNG: network error'));
        xhr.onabort = () =>
          reject(new Error('Failed to load PNG: request aborted'));
        xhr.ontimeout = () =>
          reject(new Error('Failed to load PNG: request timed out'));
        xhr.send(null);
      });
    }

    constructor(data1) {
      let i;
      this.data = data1;
      this.pos = 8; // Skip the default header

      this.palette = [];
      this.imgData = [];
      this.transparency = {};
      this.animation = null;
      this.text = {};
      let frame = null;
      let idatSeen = false;

      while (true) {
        const chunkStart = this.pos;
        if (this.pos + 8 > this.data.length) {
          throw new Error('Incomplete or corrupt PNG file');
        }

        var data;
        let chunkSize = this.readUInt32();
        let section = '';
        for (i = 0; i < 4; i++) {
          section += String.fromCharCode(this.data[this.pos++]);
        }

        // Validate the payload and CRC before reading, allocating, or seeking.
        if (chunkSize > this.data.length - this.pos - 4) {
          throw new Error('Incomplete or corrupt PNG file');
        }

        switch (section) {
          case 'IHDR':
            // we can grab  interesting values from here (like width, height, etc)
            this.width = this.readUInt32();
            this.height = this.readUInt32();
            this.bits = this.data[this.pos++];
            this.colorType = this.data[this.pos++];
            this.compressionMethod = this.data[this.pos++];
            this.filterMethod = this.data[this.pos++];
            this.interlaceMethod = this.data[this.pos++];
            break;

          case 'acTL':
            // To be recognized as an APNG, an acTL chunk must appear before
            // any IDAT chunk (PNG spec 4.9.1), so one after IDAT is skipped.
            if (idatSeen) {
              this.pos += chunkSize;
              break;
            }

            var numFrames = this.readUInt32();
            var numPlays = this.readUInt32();

            // num_frames and num_plays are PNG four-byte unsigned integers,
            // which are at most 2^31 - 1 (PNG spec 7.1). Like the Rust png
            // crate, skip an acTL chunk with a larger value, which leaves a
            // static image.
            if (numFrames > 0x7fffffff || numPlays > 0x7fffffff) {
              break;
            }

            // we have an animated PNG
            this.animation = {
              numFrames,
              numPlays: numPlays || Infinity,
              frames: [],
            };
            break;

          case 'PLTE':
            this.palette = this.read(chunkSize);
            break;

          case 'fcTL':
            // Without an acTL chunk before the IDAT chunks the image is not an
            // APNG, so its fcTL and fdAT chunks are skipped like unknown
            // chunks.
            if (idatSeen && !this.animation) {
              this.pos += chunkSize;
              break;
            }

            // A second fcTL chunk before IDAT replaces the first, as in
            // Chromium.
            if (frame && idatSeen) {
              this.animation.frames.push(frame);
            }

            this.pos += 4; // skip sequence number
            frame = {
              width: this.readUInt32(),
              height: this.readUInt32(),
              xOffset: this.readUInt32(),
              yOffset: this.readUInt32(),
            };

            var delayNum = this.readUInt16();
            var delayDen = this.readUInt16() || 100;
            frame.delay = (1000 * delayNum) / delayDen;

            frame.disposeOp = this.data[this.pos++];
            frame.blendOp = this.data[this.pos++];
            frame.data = [];
            break;

          case 'IDAT':
          case 'fdAT':
            if (section === 'IDAT') {
              idatSeen = true;
              if (!this.animation) frame = null;
            } else if (!this.animation) {
              this.pos += chunkSize;
              break;
            }

            if (section === 'fdAT') {
              this.pos += 4; // skip sequence number
              chunkSize -= 4;
            } else if (frame) {
              // IDAT always holds the static image. An fcTL before it makes
              // that image the first frame too (PNG spec 4.9.1).
              frame.data = this.imgData;
            }

            data = (frame && frame.data) || this.imgData;
            for (i = 0; i < chunkSize; i++) {
              data.push(this.data[this.pos++]);
            }
            break;

          case 'tRNS':
            // This chunk can only occur once and it must occur after the
            // PLTE chunk and before the IDAT chunk.
            this.transparency = {};
            switch (this.colorType) {
              case 3:
                // Indexed color, RGB. Each byte in this chunk is an alpha for
                // the palette index in the PLTE ("palette") chunk up until the
                // last non-opaque entry. Like libpng, keep an alpha for all 256
                // possible indices, where omitted entries are opaque (255), and
                // ignore a chunk with more entries than the palette.
                var alphas = this.read(chunkSize);
                if (chunkSize <= Math.ceil(this.palette.length / 3)) {
                  this.transparency.indexed = alphas;
                  var short = 256 - alphas.length;
                  if (short > 0) {
                    for (i = 0; i < short; i++) {
                      alphas.push(255);
                    }
                  }
                }
                break;
              case 0:
                // Greyscale. Corresponding to entries in the PLTE chunk.
                // Grey is two bytes, range 0 .. (2 ^ bit-depth) - 1
                // Like libpng, ignore a chunk of any other length.
                var grey = this.read(chunkSize);
                if (chunkSize === 2) {
                  this.transparency.grayscale = (grey[0] << 8) | grey[1];
                }
                break;
              case 2:
                // Truecolor. One 2-byte sample per channel, range 0 .. (2 ^ bit-depth) - 1
                // Like libpng, ignore a chunk of any other length.
                var rgb = this.read(chunkSize);
                if (chunkSize === 6) {
                  this.transparency.rgb = [
                    (rgb[0] << 8) | rgb[1],
                    (rgb[2] << 8) | rgb[3],
                    (rgb[4] << 8) | rgb[5],
                  ];
                }
                break;
            }
            break;

          case 'tEXt':
            var text = this.read(chunkSize);
            var index = text.indexOf(0);
            var key = String.fromCharCode.apply(String, text.slice(0, index));
            this.text[key] = String.fromCharCode.apply(
              String,
              text.slice(index + 1),
            );
            break;

          case 'IEND':
            if (frame && this.animation) {
              this.animation.frames.push(frame);
            }

            // num_frames in acTL must equal the number of fcTL chunks, and 0
            // is not valid (PNG spec 11.3.6.1). Like Chromium and Firefox,
            // keep the frames there are, up to num_frames, and show the
            // static image when that leaves none (13.1).
            if (this.animation) {
              this.animation.frames.splice(this.animation.numFrames);
              if (this.animation.frames.length === 0) this.animation = null;
            }

            // we've got everything we need!
            switch (this.colorType) {
              case 0:
              case 3:
              case 4:
                this.colors = 1;
                break;
              case 2:
              case 6:
                this.colors = 3;
                break;
            }

            this.hasAlphaChannel = [4, 6].includes(this.colorType);
            var colors = this.colors + (this.hasAlphaChannel ? 1 : 0);
            this.pixelBitlength = this.bits * colors;

            switch (this.colors) {
              case 1:
                this.colorSpace = 'DeviceGray';
                break;
              case 3:
                this.colorSpace = 'DeviceRGB';
                break;
            }

            this.imgData = new Uint8Array(this.imgData);
            return;
            break;

          default:
            // unknown (or unimportant) section, skip it
            this.pos += chunkSize;
        }

        this.pos += 4; // Skip the CRC

        if (this.pos <= chunkStart || this.pos > this.data.length) {
          throw new Error('Incomplete or corrupt PNG file');
        }
      }
    }

    read(bytes) {
      const result = new Array(bytes);
      for (let i = 0; i < bytes; i++) {
        result[i] = this.data[this.pos++];
      }
      return result;
    }

    readUInt32() {
      const b1 = this.data[this.pos++] << 24;
      const b2 = this.data[this.pos++] << 16;
      const b3 = this.data[this.pos++] << 8;
      const b4 = this.data[this.pos++];
      return (b1 | b2 | b3 | b4) >>> 0;
    }

    readUInt16() {
      const b1 = this.data[this.pos++] << 8;
      const b2 = this.data[this.pos++];
      return b1 | b2;
    }

    // APNG frames are decoded at their own fcTL size (PNG spec 11.3.6.3).
    decodePixels(data, width = this.width, height = this.height) {
      if (data == null) {
        data = this.imgData;
      }
      if (data.length === 0) {
        return new Uint8Array(0);
      }

      data = new FlateStream(data);
      data = data.getBytes();

      const { pixelBitlength } = this;
      // Filtering treats sub-byte depths as one byte per pixel, and every
      // scanline is padded to a whole byte (PNG spec 7.2, 9.2).
      const pixelBytes = Math.max(1, pixelBitlength / 8);
      const rowBytes = (w) => Math.ceil((pixelBitlength * w) / 8);

      const pixels = new Uint8Array(height * rowBytes(width));
      const { length } = data;
      let pos = 0;

      function pass(x0, y0, dx, dy, singlePass = false) {
        const w = Math.ceil((width - x0) / dx);
        const h = Math.ceil((height - y0) / dy);
        // An empty pass has no filter-type bytes (PNG spec 9.1).
        if (w <= 0 || h <= 0) return;
        const scanlineLength = rowBytes(w);
        const buffer = singlePass ? pixels : new Uint8Array(scanlineLength * h);
        let row = 0;
        let c = 0;
        while (row < h && pos < length) {
          var byte, col, i, left, upper;
          switch (data[pos++]) {
            case 0: // None
              for (i = 0; i < scanlineLength; i++) {
                buffer[c++] = data[pos++];
              }
              break;

            case 1: // Sub
              for (i = 0; i < scanlineLength; i++) {
                byte = data[pos++];
                left = i < pixelBytes ? 0 : buffer[c - pixelBytes];
                buffer[c++] = (byte + left) % 256;
              }
              break;

            case 2: // Up
              for (i = 0; i < scanlineLength; i++) {
                byte = data[pos++];
                col = (i - (i % pixelBytes)) / pixelBytes;
                upper =
                  row &&
                  buffer[
                    (row - 1) * scanlineLength +
                      col * pixelBytes +
                      (i % pixelBytes)
                  ];
                buffer[c++] = (upper + byte) % 256;
              }
              break;

            case 3: // Average
              for (i = 0; i < scanlineLength; i++) {
                byte = data[pos++];
                col = (i - (i % pixelBytes)) / pixelBytes;
                left = i < pixelBytes ? 0 : buffer[c - pixelBytes];
                upper =
                  row &&
                  buffer[
                    (row - 1) * scanlineLength +
                      col * pixelBytes +
                      (i % pixelBytes)
                  ];
                buffer[c++] = (byte + Math.floor((left + upper) / 2)) % 256;
              }
              break;

            case 4: // Paeth
              for (i = 0; i < scanlineLength; i++) {
                var paeth, upperLeft;
                byte = data[pos++];
                col = (i - (i % pixelBytes)) / pixelBytes;
                left = i < pixelBytes ? 0 : buffer[c - pixelBytes];

                if (row === 0) {
                  upper = upperLeft = 0;
                } else {
                  upper =
                    buffer[
                      (row - 1) * scanlineLength +
                        col * pixelBytes +
                        (i % pixelBytes)
                    ];
                  upperLeft =
                    col &&
                    buffer[
                      (row - 1) * scanlineLength +
                        (col - 1) * pixelBytes +
                        (i % pixelBytes)
                    ];
                }

                const p = left + upper - upperLeft;
                const pa = Math.abs(p - left);
                const pb = Math.abs(p - upper);
                const pc = Math.abs(p - upperLeft);

                if (pa <= pb && pa <= pc) {
                  paeth = left;
                } else if (pb <= pc) {
                  paeth = upper;
                } else {
                  paeth = upperLeft;
                }

                buffer[c++] = (byte + paeth) % 256;
              }
              break;

            default:
              throw new Error(`Invalid filter algorithm: ${data[pos - 1]}`);
          }

          if (!singlePass && pixelBitlength < 8) {
            // 1, 2 and 4-bit pixels share bytes, so merge each one into its
            // bit position in the packed output row, as libpng's
            // png_combine_row does.
            const rowStart = (y0 + row * dy) * rowBytes(width);
            const bufferStart = row * scanlineLength;
            const mask = (1 << pixelBitlength) - 1;
            for (i = 0; i < w; i++) {
              const from = i * pixelBitlength;
              const to = (x0 + i * dx) * pixelBitlength;
              const value =
                (buffer[bufferStart + Math.floor(from / 8)] >>
                  (8 - pixelBitlength - (from & 7))) &
                mask;
              pixels[rowStart + Math.floor(to / 8)] |=
                value << (8 - pixelBitlength - (to & 7));
            }
          } else if (!singlePass) {
            let pixelsPos = ((y0 + row * dy) * width + x0) * pixelBytes;
            let bufferPos = row * scanlineLength;
            for (i = 0; i < w; i++) {
              for (let j = 0; j < pixelBytes; j++)
                pixels[pixelsPos++] = buffer[bufferPos++];
              pixelsPos += (dx - 1) * pixelBytes;
            }
          }

          row++;
        }
      }

      if (this.interlaceMethod === 1) {
        /*
          1 6 4 6 2 6 4 6
          7 7 7 7 7 7 7 7
          5 6 5 6 5 6 5 6
          7 7 7 7 7 7 7 7
          3 6 4 6 3 6 4 6
          7 7 7 7 7 7 7 7
          5 6 5 6 5 6 5 6
          7 7 7 7 7 7 7 7
        */
        pass(0, 0, 8, 8); // 1
        pass(4, 0, 8, 8); // 2
        pass(0, 4, 4, 8); // 3
        pass(2, 0, 4, 4); // 4
        pass(0, 2, 2, 4); // 5
        pass(1, 0, 2, 2); // 6
        pass(0, 1, 1, 2); // 7
      } else {
        pass(0, 0, 1, 1, true);
      }

      return pixels;
    }

    decodePalette() {
      const { palette } = this;
      const { length } = palette;
      const transparency = this.transparency.indexed || [];
      // One RGBA entry per RGB palette entry, with or without tRNS. Like
      // libpng, keep at least 256 entries, where the ones past the palette
      // are opaque black, so an out-of-range index decodes as the PNG spec
      // (13.1) requires.
      const ret = new Uint8Array(Math.max(256, Math.ceil(length / 3)) * 4);
      let pos = 0;
      let c = 0;

      for (let i = 0; i < length; i += 3) {
        var left;
        ret[pos++] = palette[i];
        ret[pos++] = palette[i + 1];
        ret[pos++] = palette[i + 2];
        ret[pos++] = (left = transparency[c++]) != null ? left : 255;
      }

      for (; pos < ret.length; pos += 4) {
        ret[pos + 3] = 255;
      }

      return ret;
    }

    copyToImageData(
      imageData,
      pixels,
      width = this.width,
      height = this.height,
    ) {
      let j, k;
      let { colors } = this;
      let palette = null;
      let alpha = this.hasAlphaChannel;

      if (this.colorType === 3) {
        palette =
          this._decodedPalette || (this._decodedPalette = this.decodePalette());
        colors = 4;
        alpha = true;
      }

      // 1, 2 and 4-bit samples are unpacked first; 8 and 16-bit samples
      // are read as they are.
      const key = colorKey(this);
      const packed = this.bits < 8;
      if (packed) {
        const { bits, colorType } = this;
        pixels = unpackPixels(pixels, { width, height, bits, colorType }, key);
        if (key) alpha = true;
      }

      const data = imageData.data || imageData;
      const { length } = data;
      const input = palette || pixels;
      // PNG stores 16-bit samples most-significant byte first. Keep that byte
      // when reducing to the 8-bit channels used by ImageData.
      const sampleBytes = this.bits === 16 ? 2 : 1;
      let i = (j = 0);

      if (colors === 1) {
        while (i < length) {
          k = palette ? pixels[i / 4] * 4 : j;
          const v = input[k];
          k += sampleBytes;
          data[i++] = v;
          data[i++] = v;
          data[i++] = v;
          data[i++] = alpha ? input[k] : 255;
          if (alpha) k += sampleBytes;
          j = k;
        }
      } else {
        while (i < length) {
          k = palette ? pixels[i / 4] * 4 : j;
          data[i++] = input[k];
          k += sampleBytes;
          data[i++] = input[k];
          k += sampleBytes;
          data[i++] = input[k];
          k += sampleBytes;
          data[i++] = alpha ? input[k] : 255;
          if (alpha) k += sampleBytes;
          j = k;
        }
      }

      if (key && !packed) {
        // 8 and 16-bit pixels are compared with the key's big-endian bytes in
        // place, as libpng's png_do_expand does, stopping at the first byte
        // that differs.
        const keyBytes = key.flatMap((value) =>
          sampleBytes === 2 ? [value >> 8, value & 0xff] : [value],
        );
        const step = keyBytes.length;
        for (let n = 3, p = 0; n < length; n += 4, p += step) {
          let c = 0;
          while (c < step && pixels[p + c] === keyBytes[c]) c++;
          if (c === step) data[n] = 0;
        }
      }
    }

    decode() {
      const ret = new Uint8Array(this.width * this.height * 4);
      this.copyToImageData(ret, this.decodePixels());
      return ret;
    }

    decodeFrames(ctx) {
      if (!this.animation) {
        return;
      }

      for (let i = 0; i < this.animation.frames.length; i++) {
        const frame = this.animation.frames[i];
        const imageData = ctx.createImageData(frame.width, frame.height);
        const pixels = this.decodePixels(
          new Uint8Array(frame.data),
          frame.width,
          frame.height,
        );

        this.copyToImageData(imageData, pixels, frame.width, frame.height);
        frame.imageData = imageData;
        frame.image = makeImage(imageData);
      }
    }

    renderFrame(ctx, number) {
      const { frames } = this.animation;
      const frame = frames[number];
      const prev = frames[number - 1];

      // if we're on the first frame, clear the canvas
      if (number === 0) {
        ctx.clearRect(0, 0, this.width, this.height);
      }

      // check the previous frame's dispose operation
      if ((prev && prev.disposeOp) === APNG_DISPOSE_OP_BACKGROUND) {
        ctx.clearRect(prev.xOffset, prev.yOffset, prev.width, prev.height);
      } else if ((prev && prev.disposeOp) === APNG_DISPOSE_OP_PREVIOUS) {
        const region = previousRegions.get(ctx);
        if (region && region.frame === prev) {
          ctx.putImageData(region.imageData, prev.xOffset, prev.yOffset);
        }
      }

      // APNG_DISPOSE_OP_PREVIOUS reverts the frame's region to what it was
      // before the frame was drawn (PNG spec 11.3.6.2). The canvas is clear
      // on the first frame, which makes it APNG_DISPOSE_OP_BACKGROUND there.
      if (frame.disposeOp === APNG_DISPOSE_OP_PREVIOUS) {
        previousRegions.set(ctx, {
          frame,
          imageData: ctx.getImageData(
            frame.xOffset,
            frame.yOffset,
            frame.width,
            frame.height,
          ),
        });
      }

      // APNG_BLEND_OP_SOURCE overwrites the previous data
      if (frame.blendOp === APNG_BLEND_OP_SOURCE) {
        ctx.clearRect(frame.xOffset, frame.yOffset, frame.width, frame.height);
      }

      // draw the current frame
      return ctx.drawImage(frame.image, frame.xOffset, frame.yOffset);
    }

    animate(ctx) {
      let frameNumber = 0;
      const { frames, numPlays, _stops: stops } = this.animation;
      const numFrames = frames.length;

      const doFrame = () => {
        const f = frameNumber++ % numFrames;
        const frame = frames[f];
        this.renderFrame(ctx, f);

        if (numFrames > 1 && frameNumber / numFrames < numPlays) {
          this.animation._timeout = setTimeout(doFrame, frame.delay);
        }
      };

      // The frame images decode their data URLs in parallel, and drawImage()
      // draws nothing until an image is fully decodable (HTML, "check the
      // usability of the image argument"), so start once all of them are,
      // unless the animation was stopped.
      return Promise.all(frames.map((frame) => frame.image.decode())).then(
        () => {
          if (this.animation._stops === stops) doFrame();
        },
      );
    }

    stopAnimation() {
      if (this.animation) {
        this.animation._stops = (this.animation._stops || 0) + 1;
      }
      return clearTimeout(this.animation && this.animation._timeout);
    }

    render(canvas) {
      // if this canvas was displaying another image before,
      // stop the animation on it
      if (canvas._png) {
        canvas._png.stopAnimation();
      }

      canvas._png = this;
      canvas.width = this.width;
      canvas.height = this.height;
      const ctx = canvas.getContext('2d');

      if (this.animation) {
        this.decodeFrames(ctx);
        return this.animate(ctx);
      } else {
        const data = ctx.createImageData(this.width, this.height);
        this.copyToImageData(data, this.decodePixels());
        return ctx.putImageData(data, 0, 0);
      }
    }
  }
  return PNG;
})();
