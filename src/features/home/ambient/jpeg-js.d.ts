/**
 * Minimal local typings for jpeg-js (pure-JS JPEG codec, no
 * bundled types). Only the decode surface the ambient extractor
 * uses is declared.
 */
declare module 'jpeg-js' {
  export interface JpegImageData {
    width: number;
    height: number;
    /** RGBA pixels, stride 4. */
    data: Uint8Array;
  }
  export function decode(
    data: Uint8Array,
    options?: { useTArray?: boolean; formatAsRGBA?: boolean; tolerantDecoding?: boolean },
  ): JpegImageData;
  export function encode(
    imageData: { width: number; height: number; data: Uint8Array },
    quality?: number,
  ): { data: Uint8Array };
}
