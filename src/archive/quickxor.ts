/**
 * QuickXorHash (OneDrive for Business / SharePoint) – Microsofts Prüfsumme für Dateien.
 * Graph liefert sie als driveItem.file.hashes.quickXorHash (Base64). Referenz: Microsoft-Spezifikation,
 * Testvektoren aus rclone (tests/fixtures-quickxor.json).
 */
import { createReadStream } from "node:fs";

const WIDTH = 160;
const SHIFT = 11;
const MASK64 = (1n << 64n) - 1n;

export class QuickXorHash {
  private data = [0n, 0n, 0n];
  private length = 0n;
  private shiftSoFar = 0;

  update(buf: Uint8Array): this {
    const cb = buf.length;
    let vectorArrayIndex = Math.floor(this.shiftSoFar / 64);
    let vectorOffset = this.shiftSoFar % 64;
    const iterations = Math.min(cb, WIDTH);
    for (let i = 0; i < iterations; i++) {
      const isLast = vectorArrayIndex === this.data.length - 1;
      const bits = isLast ? 32 : 64;
      if (vectorOffset <= bits - 8) {
        let x = 0;
        for (let j = i; j < cb; j += WIDTH) x ^= buf[j];
        this.data[vectorArrayIndex] = (this.data[vectorArrayIndex] ^ (BigInt(x) << BigInt(vectorOffset))) & MASK64;
      } else {
        const i1 = vectorArrayIndex;
        const i2 = isLast ? 0 : vectorArrayIndex + 1;
        const low = bits - vectorOffset;
        let x = 0;
        for (let j = i; j < cb; j += WIDTH) x ^= buf[j];
        this.data[i1] = (this.data[i1] ^ (BigInt(x) << BigInt(vectorOffset))) & MASK64;
        this.data[i2] = (this.data[i2] ^ (BigInt(x) >> BigInt(low))) & MASK64;
      }
      vectorOffset += SHIFT;
      while (vectorOffset >= bits) {
        vectorArrayIndex = isLast ? 0 : vectorArrayIndex + 1;
        vectorOffset -= bits;
      }
    }
    this.shiftSoFar = (this.shiftSoFar + SHIFT * (cb % WIDTH)) % WIDTH;
    this.length += BigInt(cb);
    return this;
  }

  digest(): Buffer {
    const out = Buffer.alloc(20);
    out.writeBigUInt64LE(this.data[0], 0);
    out.writeBigUInt64LE(this.data[1], 8);
    out.writeUInt32LE(Number(this.data[2] & 0xffffffffn), 16);
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(this.length & MASK64);
    for (let i = 0; i < 8; i++) out[12 + i] ^= len[i];
    return out;
  }

  digestBase64(): string {
    return this.digest().toString("base64");
  }
}

export function quickXorBase64(buf: Uint8Array): string {
  return new QuickXorHash().update(buf).digestBase64();
}

export async function quickXorFile(path: string): Promise<string> {
  const h = new QuickXorHash();
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer);
  return h.digestBase64();
}
