// 10 luminance levels from dark to bright (5x7 bitmap glyphs)
const GLYPHS = [
  [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000], // ' '
  [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00110], // '.'
  [0b00000, 0b00110, 0b00110, 0b00000, 0b00110, 0b00110, 0b00000], // ':'
  [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000], // '-'
  [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000], // '='
  [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000], // '+'
  [0b00000, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0b00000], // '*'
  [0b01010, 0b01010, 0b11111, 0b01010, 0b11111, 0b01010, 0b01010], // '#'
  [0b11001, 0b11010, 0b00100, 0b00100, 0b01011, 0b10011, 0b00000], // '%'
  [0b01110, 0b10001, 0b10111, 0b10101, 0b10110, 0b10000, 0b01111], // '@'
];

const CELL_W = 8;
const CELL_H = 10;
const GLYPH_W = 5;
const GLYPH_H = 7;

export const VIDEO_EFFECTS = ['ascii-green', 'ascii-color', 'motion', 'raw'];
export const AUDIO_EFFECTS = ['mute', 'echo', 'bitcrush', 'robot'];

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Sample Y, U, V at (sx, sy) from YUV420P, RGB24, or ARGB32 input buffers.
 */
function sampleYuv(input, inW, inH, sx, sy, format) {
  if (format === 'YUV420P') {
    const ySize = inW * inH;
    const uvW = inW >> 1;
    const uvSize = uvW * (inH >> 1);
    const uvIdx = (sy >> 1) * uvW + (sx >> 1);
    return [
      input[sy * inW + sx],
      input[ySize + uvIdx],
      input[ySize + uvSize + uvIdx],
    ];
  }

  const isArgb = format === 'ARGB32';
  const bpp = isArgb ? 4 : 3;
  const idx = (sy * inW + sx) * bpp + (isArgb ? 1 : 0);
  const r = input[idx];
  const g = input[idx + 1];
  const b = input[idx + 2];

  const y = clampByte(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
  const u = clampByte(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
  const v = clampByte(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
  return [y, u, v];
}

/**
 * Creates a stateful per-session processor so multiple rooms don't share frame/phase state.
 */
export function createEffectProcessor(outW = 640, outH = 480) {
  const ySize = outW * outH;
  const uvW = outW >> 1;
  const uvH = outH >> 1;
  const uvSize = uvW * uvH;
  const uOffset = ySize;
  const vOffset = ySize + uvSize;
  const outByteLength = ySize + uvSize * 2;

  let prevLumaGrid = null;
  let robotPhase = 0;

  function allocateBlackYuv420() {
    const buf = Buffer.allocUnsafe(outByteLength);
    buf.fill(16, 0, ySize);      // Video black luma
    buf.fill(128, ySize);        // Neutral chroma
    return buf;
  }

  /**
   * Process an incoming VideoFrame into a YUV420P Buffer sized to (outW x outH).
   */
  function processVideoFrame(frame, mode = 'ascii-green') {
    const { data: input, width: inW, height: inH, format = 'YUV420P' } = frame;

    if (mode === 'raw') {
      prevLumaGrid = null;
      return renderRawYuv420(input, inW, inH, format);
    }

    if (mode === 'motion') {
      return renderMotionYuv420(input, inW, inH, format);
    }

    prevLumaGrid = null;
    return renderAsciiYuv420(input, inW, inH, format, { color: mode === 'ascii-color' });
  }

  function renderRawYuv420(input, inW, inH, format) {
    if (format === 'YUV420P' && inW === outW && inH === outH) {
      return Buffer.from(input);
    }

    const output = allocateBlackYuv420();
    for (let oy = 0; oy < outH; oy++) {
      const sy = Math.floor((oy * inH) / outH);
      const outRow = oy * outW;
      const outUvRow = (oy >> 1) * uvW;

      for (let ox = 0; ox < outW; ox++) {
        const sx = Math.floor((ox * inW) / outW);
        const [y, u, v] = sampleYuv(input, inW, inH, sx, sy, format);
        output[outRow + ox] = y;

        if ((oy & 1) === 0 && (ox & 1) === 0) {
          const uvIdx = outUvRow + (ox >> 1);
          output[uOffset + uvIdx] = u;
          output[vOffset + uvIdx] = v;
        }
      }
    }
    return output;
  }

  function renderAsciiYuv420(input, inW, inH, format, { color = false } = {}) {
    const output = allocateBlackYuv420();
    const maxGlyphIdx = GLYPHS.length - 1;

    for (let cy = 0; cy + CELL_H <= outH; cy += CELL_H) {
      const sy = Math.min(inH - 1, Math.floor(((cy + (CELL_H >> 1)) * inH) / outH));

      for (let cx = 0; cx + CELL_W <= outW; cx += CELL_W) {
        const sx = Math.min(inW - 1, Math.floor(((cx + (CELL_W >> 1)) * inW) / outW));
        const [y, u, v] = sampleYuv(input, inW, inH, sx, sy, format);

        const glyph = GLYPHS[Math.min(maxGlyphIdx, (y * GLYPHS.length) >> 8)];
        if (glyph === GLYPHS[0]) continue;

        // Phosphor green in YUV is roughly (U=54, V=34); Color mode preserves sampled chroma
        const outY = color ? Math.min(235, Math.max(70, y + 25)) : Math.min(235, Math.max(50, y + 40));
        const outU = color ? u : 54;
        const outV = color ? v : 34;

        for (let gy = 0; gy < GLYPH_H; gy++) {
          const rowBits = glyph[gy];
          if (rowBits === 0) continue;

          const py = cy + 1 + gy;
          const yRow = py * outW;
          const uvRow = (py >> 1) * uvW;

          for (let gx = 0; gx < GLYPH_W; gx++) {
            if (rowBits & (1 << (GLYPH_W - 1 - gx))) {
              const px = cx + 1 + gx;
              output[yRow + px] = outY;
              const uvIdx = uvRow + (px >> 1);
              output[uOffset + uvIdx] = outU;
              output[vOffset + uvIdx] = outV;
            }
          }
        }
      }
    }

    return output;
  }

  function renderMotionYuv420(input, inW, inH, format) {
    const output = allocateBlackYuv420();
    const firstFrame = !prevLumaGrid;
    if (firstFrame) {
      prevLumaGrid = Buffer.alloc(uvSize);
    }

    // Operate on 2x2 luma blocks (matches YUV420P chroma grid and runs ~4x faster)
    for (let by = 0; by < uvH; by++) {
      const oy = by << 1;
      const sy = Math.min(inH - 1, Math.floor((oy * inH) / outH));
      const rowTop = oy * outW;
      const rowBot = (oy + 1) * outW;
      const uvRow = by * uvW;

      for (let bx = 0; bx < uvW; bx++) {
        const ox = bx << 1;
        const sx = Math.min(inW - 1, Math.floor((ox * inW) / outW));
        const [y] = sampleYuv(input, inW, inH, sx, sy, format);

        const blockIdx = uvRow + bx;
        if (firstFrame) {
          prevLumaGrid[blockIdx] = y;
          continue;
        }

        const diff = Math.abs(y - prevLumaGrid[blockIdx]);
        if (diff > 18) {
          const bright = Math.min(235, 60 + diff * 3);
          output[rowTop + ox] = bright;
          output[rowTop + ox + 1] = bright;
          output[rowBot + ox] = bright;
          output[rowBot + ox + 1] = bright;
          // Neon violet/cyan accent
          output[uOffset + blockIdx] = 210;
          output[vOffset + blockIdx] = 185;
        }

        // Smooth decay for ghost trail
        prevLumaGrid[blockIdx] = (prevLumaGrid[blockIdx] * 3 + y) >> 2;
      }
    }

    return output;
  }

  /**
   * Process incoming AudioData (PCM16 LE Buffer) and return a fresh Buffer, or null if muted.
   */
  function processAudioSamples(audioData, mode = 'mute') {
    if (mode === 'mute') return null;

    // Copy immediately so we never mutate or retain the native callback buffer
    const copy = Buffer.from(audioData.data);
    if (mode === 'echo') return copy;

    const samples = new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength >> 1);
    const out = new Int16Array(samples.length);

    if (mode === 'bitcrush') {
      const holdFactor = 4;
      const quantStep = 512;
      let held = 0;

      for (let i = 0; i < samples.length; i++) {
        if (i % holdFactor === 0) {
          held = Math.round(samples[i] / quantStep) * quantStep;
        }
        out[i] = held;
      }
      return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    }

    if (mode === 'robot') {
      const carrierHz = 65;
      const phaseStep = (2 * Math.PI * carrierHz) / audioData.sampleRate;

      for (let i = 0; i < samples.length; i++) {
        out[i] = Math.round(samples[i] * Math.sin(robotPhase));
        robotPhase += phaseStep;
        if (robotPhase >= 2 * Math.PI) robotPhase -= 2 * Math.PI;
      }
      return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    }

    return copy;
  }

  return { processVideoFrame, processAudioSamples };
}