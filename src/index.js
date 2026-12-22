import fs from 'fs';
import { inflate as nodeInflate, inflateSync as nodeInflateSync } from 'zlib';
import {
  unzlib as browserInflate,
  unzlibSync as browserInflateSync
} from 'fflate';

const inflate = BROWSER ? browserInflate : nodeInflate;
const inflateSync = BROWSER ? browserInflateSync : nodeInflateSync;

// Decodes an inflated PNG data stream into raw pixel bytes. Takes plain
// image metadata rather than the PNG instance so callers can hand over a
// lightweight object instead of pinning the decoder's whole state.
function decodePixelsData(meta, data) {
  const { width, height, interlaceMethod, pixelBitlength } = meta;

  const pixelBytes = pixelBitlength / 8;

  // Per the PNG spec, filtering treats sub-byte depths as one byte per
  // pixel, and every scanline is padded to a whole byte. Using the
  // rounded values keeps all offsets integral (fractional pixelBytes
  // previously produced garbage neighbor reads and undersized buffers
  // for 1/2/4-bit images).
  const bytesPerPixel = Math.max(1, pixelBytes);
  const fullRowBytes = Math.ceil(pixelBytes * width);

  const pixels = new Uint8Array(height * fullRowBytes);
  const { length } = data;
  let pos = 0;

  // Unfilters one scanline of `data` at `pos` into `row`, with `prev`
  // the unfiltered scanline above (null for the first row of a pass).
  // Scanlines only ever need their predecessor, so neighbor lookups
  // are plain offsets instead of whole-buffer index arithmetic.
  function unfilterRow(filter, rowBytes, row, prev) {
    var i, left, upper, upperLeft;
    switch (filter) {
      case 0: // None
        if (pos + rowBytes <= length) {
          row.set(data.subarray(pos, pos + rowBytes));
        } else {
          // Truncated stream: missing trailing bytes read as zero,
          // matching the filtered paths below.
          row.fill(0);
          row.set(data.subarray(pos, length));
        }
        break;

      case 1: // Sub
        for (i = 0; i < rowBytes; i++) {
          left = i < bytesPerPixel ? 0 : row[i - bytesPerPixel];
          row[i] = (data[pos + i] + left) & 0xff;
        }
        break;

      case 2: // Up
        for (i = 0; i < rowBytes; i++) {
          upper = prev ? prev[i] : 0;
          row[i] = (data[pos + i] + upper) & 0xff;
        }
        break;

      case 3: // Average
        for (i = 0; i < rowBytes; i++) {
          left = i < bytesPerPixel ? 0 : row[i - bytesPerPixel];
          upper = prev ? prev[i] : 0;
          row[i] = (data[pos + i] + ((left + upper) >> 1)) & 0xff;
        }
        break;

      case 4: // Paeth
        for (i = 0; i < rowBytes; i++) {
          left = i < bytesPerPixel ? 0 : row[i - bytesPerPixel];
          if (prev) {
            upper = prev[i];
            upperLeft = i < bytesPerPixel ? 0 : prev[i - bytesPerPixel];
          } else {
            upper = upperLeft = 0;
          }

          const p = left + upper - upperLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - upper);
          const pc = Math.abs(p - upperLeft);

          const paeth =
            pa <= pb && pa <= pc ? left : pb <= pc ? upper : upperLeft;
          row[i] = (data[pos + i] + paeth) & 0xff;
        }
        break;

      default:
        throw new Error(`Invalid filter algorithm: ${filter}`);
    }
    pos += rowBytes;
  }

  function singlePass() {
    const rowBytes = fullRowBytes;
    let offset = 0;
    let row = 0;
    // Rows are contiguous in `pixels`, so unfilter in place using the
    // previous row's slice as the neighbor source.
    while (row < height && pos < length) {
      const filter = data[pos++];
      const cur = pixels.subarray(offset, offset + rowBytes);
      const prev =
        row === 0 ? null : pixels.subarray(offset - rowBytes, offset);
      unfilterRow(filter, rowBytes, cur, prev);
      offset += rowBytes;
      row++;
    }
  }

  function interlaced() {
    // Unfiltering only ever needs the current and previous scanline,
    // so a two-row ring replaces the old whole-pass scratch buffers
    // (which peaked at half the image for the final Adam7 pass).
    const ringA = new Uint8Array(fullRowBytes);
    const ringB = new Uint8Array(fullRowBytes);

    function pass(x0, y0, dx, dy) {
      const w = Math.ceil((width - x0) / dx);
      const h = Math.ceil((height - y0) / dy);
      // An empty pass has no filter-type bytes (PNG spec 9.1).
      if (w <= 0 || h <= 0) return;
      const rowBytes = Math.ceil(pixelBytes * w);
      let cur = ringA.subarray(0, rowBytes);
      let spare = ringB.subarray(0, rowBytes);
      let prev = null;
      let row = 0;
      while (row < h && pos < length) {
        const filter = data[pos++];
        unfilterRow(filter, rowBytes, cur, prev);

        let pixelsPos = ((y0 + row * dy) * width + x0) * pixelBytes;
        if (pixelBitlength < 8) {
          // 1, 2 and 4-bit pixels share bytes, so merge each one into its
          // bit position in the packed output row, as libpng's
          // png_combine_row does.
          const rowStart = (y0 + row * dy) * fullRowBytes;
          const mask = (1 << pixelBitlength) - 1;
          for (let i = 0; i < w; i++) {
            const from = i * pixelBitlength;
            const to = (x0 + i * dx) * pixelBitlength;
            const value =
              (cur[Math.floor(from / 8)] >> (8 - pixelBitlength - (from & 7))) &
              mask;
            pixels[rowStart + Math.floor(to / 8)] |=
              value << (8 - pixelBitlength - (to & 7));
          }
        } else if (dx === 1 && pixelsPos + rowBytes <= pixels.length) {
          pixels.set(cur, pixelsPos);
        } else {
          // Element writes drop out-of-range positions silently instead
          // of throwing.
          let bufferPos = 0;
          for (let i = 0; i < w; i++) {
            for (let j = 0; j < pixelBytes; j++)
              pixels[pixelsPos++] = cur[bufferPos++];
            pixelsPos += (dx - 1) * pixelBytes;
          }
        }

        const next = prev === null ? spare : prev;
        prev = cur;
        cur = next;
        row++;
      }
    }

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
  }

  if (interlaceMethod === 1) {
    interlaced();
  } else {
    singlePass();
  }

  return pixels;
}

// Decodes a byte array as latin1 without spreading it all onto the stack
// (String.fromCharCode has an argument-count limit).
function latin1(bytes) {
  let result = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    result += String.fromCharCode.apply(String, bytes.slice(i, i + 0x8000));
  }
  return result;
}

// Unpacks 1, 2 and 4-bit samples the way libpng's png_do_unpack and
// png_do_expand do, so copyToImageData can read one byte per sample. Rows
// are packed most significant bits first and padded to a byte (PNG spec
// 7.2), grayscale is rescaled to 8 bits (13.12) while palette indices are
// kept, and a grayscale color key adds an alpha byte that is 0 where the
// sample equals the key before rescaling (11.3.1.1).
function unpackPixels(pixels, { width, height, bits, colorType }, key) {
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
}

// The tRNS color key of a grayscale or truecolor image, masked to the bit
// depth as decoders must (PNG spec 11.3.1.1), or null without one.
function colorKey({ bits, transparency }) {
  const max = (1 << bits) - 1;
  if (transparency.grayscale != null) return [transparency.grayscale & max];
  if (transparency.rgb) return transparency.rgb.map((value) => value & max);
  return null;
}

class PNG {
  static async decode(path) {
    if (BROWSER) {
      throw new Error('PNG.decode not available in browser build');
    } else {
      const file = await fs.promises.readFile(path);
      return new PNG(file).decode();
    }
  }

  static load(path) {
    if (BROWSER) {
      throw new Error('PNG.load not available in browser build');
    } else {
      const file = fs.readFileSync(path);
      return new PNG(file);
    }
  }

  constructor(data) {
    let i;
    this.data = data;
    this.pos = 8; // Skip the default header

    this.palette = [];
    this.imgData = [];
    this.transparency = {};
    this.text = {};

    // IDAT payloads are collected as views into the source buffer and
    // concatenated exactly once at IEND, so the compressed stream is never
    // held in more than one copy.
    const idatChunks = [];
    let idatLength = 0;

    if (
      data.length < 8 ||
      data[0] !== 0x89 ||
      data[1] !== 0x50 ||
      data[2] !== 0x4e ||
      data[3] !== 0x47 ||
      data[4] !== 0x0d ||
      data[5] !== 0x0a ||
      data[6] !== 0x1a ||
      data[7] !== 0x0a
    ) {
      throw new Error('Invalid PNG signature');
    }

    while (true) {
      if (this.pos + 8 > this.data.length) {
        throw new Error('Incomplete or corrupt PNG file');
      }

      const chunkSize = this.readUInt32();
      let section = '';
      for (i = 0; i < 4; i++) {
        section += String.fromCharCode(this.data[this.pos++]);
      }

      // The chunk payload and its 4-byte CRC must fit in the remaining
      // data, otherwise a corrupt length would drive huge allocations or
      // out-of-bounds reads below.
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
          if (this.width === 0 || this.height === 0) {
            throw new Error(
              'Invalid PNG dimensions: width and height must be nonzero'
            );
          }
          break;

        case 'PLTE':
          this.palette = this.read(chunkSize);
          break;

        case 'IDAT':
          idatChunks.push(this.data.subarray(this.pos, this.pos + chunkSize));
          idatLength += chunkSize;
          this.pos += chunkSize;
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
          var key = latin1(text.slice(0, index));
          this.text[key] = latin1(text.slice(index + 1));
          break;

        case 'IEND':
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

          this.imgData = new Uint8Array(idatLength);
          var offset = 0;
          for (i = 0; i < idatChunks.length; i++) {
            this.imgData.set(idatChunks[i], offset);
            offset += idatChunks[i].length;
          }

          // Everything kept past construction (imgData, palette,
          // transparency, text) is copied out of the source buffer, so
          // release it rather than pinning the whole file on the instance.
          this.data = null;
          return;
          break;

        default:
          // unknown (or unimportant) section, skip it
          this.pos += chunkSize;
      }

      this.pos += 4; // Skip the CRC
    }
  }

  read(bytes) {
    // Array.from copies, so the result never pins the source buffer.
    // These stay plain arrays: consumers index and push into them.
    const result = Array.from(this.data.subarray(this.pos, this.pos + bytes));
    this.pos += bytes;
    return result;
  }

  readUInt32() {
    const b1 = this.data[this.pos++] << 24;
    const b2 = this.data[this.pos++] << 16;
    const b3 = this.data[this.pos++] << 8;
    const b4 = this.data[this.pos++];
    return (b1 | b2 | b3 | b4) >>> 0;
  }

  async decodePixels() {
    // fflate's async unzlib transfers its input buffer to a worker,
    // detaching it, so the browser build must hand over a throwaway copy.
    // Node's zlib.inflate only reads the buffer.
    const input = BROWSER ? this.imgData.slice() : this.imgData;

    // The inflate callback must reference only this plain metadata, never `this`, so
    // a caller that drops the instance doesn't keep it (and everything it
    // retains) alive through the async inflate.
    const meta = {
      width: this.width,
      height: this.height,
      interlaceMethod: this.interlaceMethod,
      pixelBitlength: this.pixelBitlength
    };

    return new Promise((resolve, reject) => {
      inflate(input, (err, data) => {
        if (err) {
          reject(err);
          return;
        }

        try {
          resolve(decodePixelsData(meta, data));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  decodePixelsSync() {
    // Both sync inflaters only read their input, and `imgData` is already a
    // Uint8Array owned by this instance, so no defensive copy is needed.
    return decodePixelsData(this, inflateSync(this.imgData));
  }

  unpackPaletteIndices(pixels) {
    if (this.colorType !== 3) {
      throw new Error('Palette indices require an indexed PNG');
    }
    return this.bits < 8 ? unpackPixels(pixels, this) : pixels;
  }

  decodePalette() {
    const { palette } = this;
    const { length } = palette;
    const transparency = this.transparency.indexed || [];
    // One RGBA entry per RGB palette entry, with or without tRNS. Like
    // libpng, keep at least 256 entries, where the ones past the palette are
    // opaque black, so an out-of-range index decodes as the PNG spec (13.1)
    // requires.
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

  copyToImageData(imageData, pixels) {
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
      pixels = unpackPixels(pixels, this, key);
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

  async decode() {
    const ret = new Uint8Array(this.width * this.height * 4);
    const pixels = await this.decodePixels();
    this.copyToImageData(ret, pixels);
    return ret;
  }
}

export default PNG;
