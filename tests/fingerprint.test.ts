import { createHash, webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fingerprint, sha256Bytes } from "@/lib/fingerprint";
import { photoFingerprintSource } from "@/lib/photo-fingerprint";
const reference = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
afterEach(() => vi.unstubAllGlobals());

describe("LAN-safe SHA-256 fingerprints", () => {
  it("matches standard empty and abc vectors", () => {
    expect(sha256Bytes(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Bytes(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it.each([55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 100_000])(
    "matches the platform hash across padding and block boundaries (%i bytes)", length => {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 53 + 19) % 256);
      expect(sha256Bytes(bytes)).toBe(reference(bytes));
    },
  );
  it("hashes a typed-array slice without including surrounding bytes", () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 256).subarray(13, 246);
    expect(sha256Bytes(bytes)).toBe(reference(bytes));
  });
  it("preserves the existing JSON fingerprint for Unicode and legacy photo receipts on HTTP", async () => {
    const photo = { id: "photo-1", mediaType: "image/jpeg", data: "aGVsbG8=", previewUrl: "data:image/jpeg;base64,aGVsbG8=" };
    const values: unknown[] = [
      { title: "Édition 📚 日本語", description: "e\u0301\nquoted \"text\"" },
      [photoFingerprintSource(photo, 90)],
      { mode: "publish", sku: "BIN-2", listing: { title: "Book", suggested_price: 20 }, imageUrls: ["https://i.ebayimg.com/book.jpg"] },
    ];
    for (const value of values) {
      const expected = reference(new TextEncoder().encode(JSON.stringify(value)));
      vi.stubGlobal("crypto", webcrypto);
      expect(await fingerprint(value)).toBe(expected);
      vi.stubGlobal("crypto", {});
      expect(await fingerprint(value)).toBe(expected);
      vi.stubGlobal("crypto", undefined);
      expect(await fingerprint(value)).toBe(expected);
    }
  });
});
