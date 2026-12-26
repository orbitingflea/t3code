const PNG_IHDR_PREFIX = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const PNG_IDAT_TYPE = Buffer.from("49444154", "hex");
const PNG_IEND_CHUNK = Buffer.from("0000000049454e44ae426082", "hex");
// 8-byte signature + 25-byte IHDR + 12-byte IDAT framing + 12-byte IEND.
const MIN_OPAQUE_RGB_PNG_BYTES = 57;

/**
 * Conservative fast-path check for Chromium's opaque RGB PNG layout: signature, 13-byte
 * type-2 IHDR, immediately adjacent non-empty IDAT (ruling out any pre-IDAT tRNS chunk),
 * declared IDAT bytes within bounds, and a complete trailing IEND chunk.
 */
export const isOpaqueRgbPng = (bytes: Buffer): boolean => {
  if (bytes.length < MIN_OPAQUE_RGB_PNG_BYTES) return false;
  if (bytes.compare(PNG_IHDR_PREFIX, 0, 16, 0, 16) !== 0) return false;
  if (bytes[25] !== 2) return false;
  if (bytes.compare(PNG_IDAT_TYPE, 0, 4, 37, 41) !== 0) return false;
  const idatLength = bytes.readUInt32BE(33);
  if (idatLength === 0 || MIN_OPAQUE_RGB_PNG_BYTES + idatLength > bytes.length) return false;
  return bytes.compare(PNG_IEND_CHUNK, 0, 12, bytes.length - 12, bytes.length) === 0;
};

/**
 * Composites a premultiplied 4-channel bitmap, such as `NativeImage.toBitmap()`, onto
 * white in place. Returns false, leaving it untouched, when it is already opaque.
 */
export const flattenBitmapOntoWhite = (bitmap: Uint8Array) => {
  let opaque = true;
  for (let index = 3; index < bitmap.length; index += 4) {
    if (bitmap[index] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) return false;
  // premultiplied channels gain the share of white the pixel leaves uncovered
  for (let index = 0; index < bitmap.length; index += 4) {
    const uncovered = 255 - bitmap[index + 3]!;
    bitmap[index] = bitmap[index]! + uncovered;
    bitmap[index + 1] = bitmap[index + 1]! + uncovered;
    bitmap[index + 2] = bitmap[index + 2]! + uncovered;
    bitmap[index + 3] = 255;
  }
  return true;
};
