/**
 * Internal attachment integrity checksum helper.
 * Works identically across browsers, React Native, Edge runtimes, and Node.js.
 * @internal
 */

const CRC32C_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 1) !== 0 ? 0x82f63b78 ^ (crc >>> 1) : crc >>> 1;
  }
  CRC32C_TABLE[i] = crc >>> 0;
}

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function computeCrc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    crc = (crc >>> 8) ^ CRC32C_TABLE[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32cToBase64(crc: number): string {
  const b0 = (crc >>> 24) & 0xff;
  const b1 = (crc >>> 16) & 0xff;
  const b2 = (crc >>> 8) & 0xff;
  const b3 = crc & 0xff;

  const c0 = B64_ALPHABET[b0 >>> 2]!;
  const c1 = B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)]!;
  const c2 = B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)]!;
  const c3 = B64_ALPHABET[b2 & 0x3f]!;
  const c4 = B64_ALPHABET[b3 >>> 2]!;
  const c5 = B64_ALPHABET[(b3 & 0x03) << 4]!;
  return `${c0}${c1}${c2}${c3}${c4}${c5}==`;
}

export function computeCrc32cBase64(bytes: Uint8Array): string {
  return crc32cToBase64(computeCrc32c(bytes));
}

function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  if (typeof FileReader !== "undefined") {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error("FileReader did not return an ArrayBuffer"));
        }
      };
      reader.onerror = () =>
        reject(reader.error ?? new Error("Failed to read Blob"));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Response(blob).arrayBuffer();
}

export async function calculateBlobCrc32cBase64(blob: Blob): Promise<string> {
  const buffer = await readBlobAsArrayBuffer(blob);
  return computeCrc32cBase64(new Uint8Array(buffer));
}
