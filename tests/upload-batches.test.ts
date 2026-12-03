import { describe, expect, test } from "vitest";
import {
  chunkImagesForUpload, normalizePhotoUploadReceipts, mergePhotoUploadReceipts, missingPhotoUploadIndices, orderedPhotoUploadUrls,
  MAX_BATCH_BASE64_CHARS,
  MAX_BATCH_PHOTOS,
} from "../lib/uploadBatches";

const img = (id: string, chars: number) => ({
  mediaType: "image/jpeg",
  data: id.repeat(chars),
});

describe("chunkImagesForUpload", () => {
  test("returns no batches for no images", () => {
    expect(chunkImagesForUpload([])).toEqual([]);
  });

  test("keeps a small set in a single batch", () => {
    const images = [img("a", 100), img("b", 100), img("c", 100)];
    expect(chunkImagesForUpload(images)).toEqual([images]);
  });

  test("caps the number of photos per batch", () => {
    const images = Array.from({ length: 9 }, (_, i) => img(String(i), 10));
    const batches = chunkImagesForUpload(images);
    expect(batches.map((b) => b.length)).toEqual([4, 4, 1]);
  });

  test("starts a new batch when the base64 budget would overflow", () => {
    const third = Math.ceil(MAX_BATCH_BASE64_CHARS / 3);
    // Two fit under the budget; the third would overflow it.
    const images = [img("a", third), img("b", third), img("c", third)];
    const batches = chunkImagesForUpload(images);
    expect(batches.map((b) => b.length)).toEqual([2, 1]);
  });

  test("ships an oversize single photo alone instead of dropping it", () => {
    const images = [img("a", MAX_BATCH_BASE64_CHARS + 10), img("b", 100)];
    const batches = chunkImagesForUpload(images);
    expect(batches.map((b) => b.length)).toEqual([1, 1]);
    expect(batches[0][0].data.length).toBeGreaterThan(MAX_BATCH_BASE64_CHARS);
  });

  test("preserves photo order across batches", () => {
    const images = Array.from({ length: MAX_BATCH_PHOTOS * 2 + 1 }, (_, i) =>
      img(`${i}`, 10)
    );
    const flattened = chunkImagesForUpload(images).flat();
    expect(flattened).toEqual(images);
  });

  test("honors custom limits", () => {
    const images = [img("a", 5), img("b", 5), img("c", 5)];
    expect(chunkImagesForUpload(images, 100, 2).map((b) => b.length)).toEqual([2, 1]);
    expect(chunkImagesForUpload(images, 9, 4).map((b) => b.length)).toEqual([1, 1, 1]);
  });
});


describe("indexed photo upload receipts", () => {
  const url = (index:number) => `https://i.ebayimg.com/photo${index}.jpg`;
  test("migrates old prefix arrays and retries only missing photo indices", () => {
    const existing = normalizePhotoUploadReceipts({urls:[url(0)]},4);
    const confirmed = mergePhotoUploadReceipts(existing,[{index:3,url:url(3)},{index:2,url:url(2)}],4,[1,2,3]);
    expect(missingPhotoUploadIndices(confirmed,4)).toEqual([1]);
    expect(() => orderedPhotoUploadUrls(confirmed,4)).toThrow("Every selected photo");
    const complete = mergePhotoUploadReceipts(confirmed,[{index:1,url:url(1)}],4,[1]);
    expect(orderedPhotoUploadUrls(complete,4)).toEqual([url(0),url(1),url(2),url(3)]);
    expect(normalizePhotoUploadReceipts({receipts:complete},4)).toEqual(complete);
  });
  test("keeps successful photos after a failed cover photo without promoting another image", () => {
    const confirmed = mergePhotoUploadReceipts([],[{index:2,url:url(2)},{index:1,url:url(1)}],3,[0,1,2]);
    expect(missingPhotoUploadIndices(confirmed,3)).toEqual([0]);
    expect(() => orderedPhotoUploadUrls(confirmed,3)).toThrow("Every selected photo");
    expect(orderedPhotoUploadUrls(mergePhotoUploadReceipts(confirmed,[{index:0,url:url(0)}],3,[0]),3))
      .toEqual([url(0),url(1),url(2)]);
  });
  test("rejects conflicting confirmations instead of silently replacing photos", () => {
    const confirmed = [{index:0,url:url(0)}];
    expect(() => mergePhotoUploadReceipts(confirmed,[{index:0,url:url(1)}],2)).toThrow("conflict");
    expect(() => mergePhotoUploadReceipts(confirmed,[{index:1,url:url(0)}],2)).toThrow("conflict");
    expect(mergePhotoUploadReceipts(confirmed,confirmed,2)).toEqual(confirmed);
  });
  test("rejects out-of-range or unrelated receipts and unsafe returned URLs", () => {
    expect(() => mergePhotoUploadReceipts([],[{index:2,url:url(2)}],2)).toThrow("invalid");
    expect(() => mergePhotoUploadReceipts([],[{index:0,url:url(0)}],2,[1])).toThrow("invalid");
    for (const unsafe of ["http://i.ebayimg.com/photo.jpg","https://ebayimg.com.attacker.example/photo.jpg","https://user:pass@i.ebayimg.com/photo.jpg"])
      expect(() => mergePhotoUploadReceipts([],[{index:0,url:unsafe}],2)).toThrow("invalid");
    expect(() => normalizePhotoUploadReceipts({urls:[url(0),url(1)]},1)).toThrow("invalid");
  });
});
