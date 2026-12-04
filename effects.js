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

/**
 * Creates a stateful per-session media processor so multiple rooms don't share frame/phase state.
 */
export function createEffectProcessor() {
  let prevFrame = null;
  let robotPhase = 0;

  /**
   * Process an incoming RGB24 (BGR byte order) video frame.
   * @param {Uint8Array | Buffer} input
   * @param {number} width
   * @param {number} height
   * @param {string} mode - 'ascii-green' | 'ascii-color' | 'motion' | 'raw'
   * @returns {Buffer}
   */
  function processVideoFrame(input, width, height, mode = 'ascii-green') {
    if (mode === 'raw') {
      prevFrame = null;
      return Buffer.from(input);
    }

    if (mode === 'motion') {
      return renderMotionDiff(input, width, height);
    }

    prevFrame = null;
    return renderAsciiBgr24(input, width, height, { color: mode === 'ascii-color' });
  }

  function renderAsciiBgr24(input, width, height, { color = false } = {}) {
    const output = Buffer.alloc(width * height * 3);
    const stride = width * 3;
    const maxGlyphIdx = GLYPHS.length - 1;

    for (let cy = 0; cy + CELL_H <= height; cy += CELL_H) {
      for (let cx = 0; cx + CELL_W <= width; cx += CELL_W) {
        const sampleX = cx + (CELL_W >> 1);
        const sampleY = cy + (CELL_H >> 1);
        const sIdx = sampleY * stride + sampleX * 3;

        // Video Connector RGB24 uses BGR byte order
        const b = input[sIdx];
        const g = input[sIdx + 1];
        const r = input[sIdx + 2];

        const luma = (r * 54 + g * 183 + b * 19) >> 8;
        const glyph = GLYPHS[Math.min(maxGlyphIdx, (luma * GLYPHS.length) >> 8)];

        const outB = color ? b : 0;
        const outG = color ? g : Math.min(255, luma + 45);
        const outR = color ? r : 0;

        for (let gy = 0; gy < GLYPH_H; gy++) {
          const rowBits = glyph[gy];
          if (rowBits === 0) continue;

          const py = cy + 1 + gy;
          const rowOffset = py * stride;

          for (let gx = 0; gx < GLYPH_W; gx++) {
            if (rowBits & (1 << (GLYPH_W - 1 - gx))) {
              const pIdx = rowOffset + (cx + 1 + gx) * 3;
              output[pIdx] = outB;
              output[pIdx + 1] = outG;
              output[pIdx + 2] = outR;
            }
          }
        }
      }
    }

    return output;
  }

  function renderMotionDiff(input, width, height) {
    const len = width * height * 3;
    const output = Buffer.alloc(len);

    if (!prevFrame || prevFrame.length !== len) {
      prevFrame = Buffer.from(input);
      return output;
    }

    for (let i = 0; i < len; i += 3) {
      const diff =
        Math.abs(input[i] - prevFrame[i]) +
        Math.abs(input[i + 1] - prevFrame[i + 1]) +
        Math.abs(input[i + 2] - prevFrame[i + 2]);

      if (diff > 45) {
        // Neon cyan-magenta highlight in BGR order
        const intensity = Math.min(255, diff * 2);
        output[i] = intensity;                  // B
        output[i + 1] = intensity >> 1;         // G
        output[i + 2] = Math.min(255, diff);    // R
      }

      // Smooth temporal decay into previous frame for a ghost-trail effect
      prevFrame[i] = (prevFrame[i] * 3 + input[i]) >> 2;
      prevFrame[i + 1] = (prevFrame[i + 1] * 3 + input[i + 1]) >> 2;
      prevFrame[i + 2] = (prevFrame[i + 2] * 3 + input[i + 2]) >> 2;
    }

    return output;
  }

  /**
   * Process incoming 16-bit signed Linear PCM audio.
   * Returns null when muted so the connector falls back to silence automatically.
   * @param {Buffer | Int16Array | Uint8Array} sampleBuffer
   * @param {number} sampleRate
   * @param {string} mode - 'mute' | 'echo' | 'bitcrush' | 'robot'
   * @returns {Int16Array | null}
   */
  function processAudioSamples(sampleBuffer, sampleRate = 16000, mode = 'mute') {
    if (mode === 'mute') return null;

    const input =
      sampleBuffer instanceof Int16Array
        ? sampleBuffer
        : new Int16Array(
            sampleBuffer.buffer,
            sampleBuffer.byteOffset,
            Math.floor(sampleBuffer.byteLength / 2)
          );

    if (mode === 'echo') {
      return new Int16Array(input);
    }

    const output = new Int16Array(input.length);

    if (mode === 'bitcrush') {
      // Sample-and-hold (4x downsampling) + 6-bit quantization for retro arcade voice
      const holdFactor = 4;
      const quantStep = 512;
      let held = 0;

      for (let i = 0; i < input.length; i++) {
        if (i % holdFactor === 0) {
          held = Math.round(input[i] / quantStep) * quantStep;
        }
        output[i] = held;
      }
      return output;
    }

    if (mode === 'robot') {
      // Ring modulation against a 65 Hz sine carrier
      const carrierHz = 65;
      const phaseStep = (2 * Math.PI * carrierHz) / sampleRate;

      for (let i = 0; i < input.length; i++) {
        output[i] = Math.round(input[i] * Math.sin(robotPhase));
        robotPhase += phaseStep;
        if (robotPhase >= 2 * Math.PI) robotPhase -= 2 * Math.PI;
      }
      return output;
    }

    return new Int16Array(input);
  }

  return { processVideoFrame, processAudioSamples };
}