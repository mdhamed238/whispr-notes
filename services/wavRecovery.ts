/**
 * How much of a recording file is audio that can be kept. Pure.
 *
 * The recorder writes a 44-byte header with no length in it, then the
 * samples, and fills the length in when the take stops (see wavEncoder). A
 * take the app died on therefore has every sample on disk and a header that
 * says it is empty. Its real length follows from the file's size.
 */

export const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2; // 16-bit mono
const SAMPLE_RATE = 16000;

/**
 * Bytes of whole samples after the header, or 0 when there is less than a
 * second of them (Whisper's minimum, and not worth a note).
 */
export function recoverablePcmBytes(fileSize: number, sampleRate: number = SAMPLE_RATE): number {
  const bytes = Math.max(0, fileSize - WAV_HEADER_BYTES);
  const whole = bytes - (bytes % BYTES_PER_SAMPLE);
  return whole >= sampleRate * BYTES_PER_SAMPLE ? whole : 0;
}
