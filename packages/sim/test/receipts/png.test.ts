import { inflateSync } from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import { crc32, encodeGrayPng, PNG_SIGNATURE } from "@kernel/sim/receipts/png";

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

/** The chunks of a PNG after its signature: type, data and stored CRC. */
const chunks = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Array<{ type: string; data: Uint8Array; crc: number; typeAndData: Uint8Array }> = [];
  let offset = 8;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    const crc = view.getUint32(offset + 8 + length);
    out.push({ type, data, crc, typeAndData: png.subarray(offset + 4, offset + 8 + length) });
    offset += 12 + length;
  }
  return out;
};

describe("the PNG encoder (AD-22)", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(ascii("123456789"))).toBe(0xcbf43926);
    expect(crc32(ascii("IEND"))).toBe(0xae426082);
  });

  it("writes the signature, IHDR, IDAT and IEND with valid CRCs", () => {
    const pixels = Uint8Array.from({ length: 6 }, (_, i) => i * 40);
    const png = encodeGrayPng({ width: 3, height: 2, pixels });
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(Array.from(png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const parts = chunks(png);
    expect(parts.map((part) => part.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    for (const part of parts) expect(crc32(part.typeAndData)).toBe(part.crc);

    const header = new DataView(parts[0]?.data.buffer ?? new ArrayBuffer(0), parts[0]?.data.byteOffset);
    expect(header.getUint32(0)).toBe(3);
    expect(header.getUint32(4)).toBe(2);
    expect(Array.from(parts[0]?.data.subarray(8) ?? [])).toEqual([8, 0, 0, 0, 0]);

    const raw = new Uint8Array(inflateSync(parts[1]?.data ?? new Uint8Array(0)));
    expect(Array.from(raw)).toEqual([0, 0, 40, 80, 0, 120, 160, 200]);
    expect(parts[2]?.data.length).toBe(0);
  });

  it("gives the same bytes for the same pixels", () => {
    const pixels = Uint8Array.from({ length: 100 }, (_, i) => (i * 7) % 256);
    expect(encodeGrayPng({ width: 10, height: 10, pixels })).toEqual(encodeGrayPng({ width: 10, height: 10, pixels }));
  });

  it("refuses pixels that do not match the size", () => {
    expect(() => encodeGrayPng({ width: 3, height: 3, pixels: new Uint8Array(8) })).toThrow(RangeError);
    expect(() => encodeGrayPng({ width: 0, height: 3, pixels: new Uint8Array(0) })).toThrow(RangeError);
  });
});
