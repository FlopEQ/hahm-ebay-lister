// Split a listing's photos into upload batches that stay far under Vercel's
// 4.5 MB serverless request-body limit.
//
// New photos carry private asset references; legacy photos carry small base64
// images. Publishing receives only confirmed eBay-hosted URLs.

export interface UploadImage {
  mediaType: string;
  data: string; // raw base64, no data-url prefix
}

export type PhotoUpload = UploadImage | { assetId: string; rotation: number };

// ~2.8 MB of base64 (~2.1 MB of image data) per request. Browser-resized
// photos run ~200–800 KB of base64 each, so batches hold 3–4 photos and even
// a worst-case single photo stays nowhere near the 4.5 MB platform limit.
export const MAX_BATCH_BASE64_CHARS = 2_800_000;
// Bound the count too, so many tiny photos don't pile into one slow request.
export const MAX_BATCH_PHOTOS = 4;

export function chunkImagesForUpload<T extends PhotoUpload>(
  images: T[],
  maxChars: number = MAX_BATCH_BASE64_CHARS,
  maxPhotos: number = MAX_BATCH_PHOTOS
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;

  for (const img of images) {
    const size = "data" in img ? img.data.length : 128;
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= maxPhotos || currentChars + size > maxChars);
    if (wouldOverflow) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    // Keep oversize single images intact; the endpoint rejects unsupported sizes.
    current = [...current, img];
    currentChars += size;
  }
  if (current.length) batches.push(current);
  return batches;
}


export interface PhotoUploadReceipt { index: number; url: string }
export interface SavedPhotoUploadReceipts {
  urls?: string[];
  receipts?: PhotoUploadReceipt[];
}

function receiptUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") &&
      (url.hostname.toLowerCase() === "ebayimg.com" || url.hostname.toLowerCase().endsWith(".ebayimg.com"));
  } catch { return false; }
}

/** Merge only confirmed receipts; a conflict must never silently replace a cover photo. */
export function mergePhotoUploadReceipts(
  existing: readonly PhotoUploadReceipt[], incoming: unknown, total: number,
  expectedIndices?: readonly number[],
): PhotoUploadReceipt[] {
  if (!Number.isInteger(total) || total < 1 || total > 24 || !Array.isArray(incoming))
    throw new Error("Saved photo receipts are invalid. Review the photo selection before retrying.");
  const byIndex = new Map<number,string>();
  const indexByUrl = new Map<string,number>();
  const add = (raw: unknown, isIncoming: boolean) => {
    const r = raw as Partial<PhotoUploadReceipt> | null;
    if (!r || !Number.isInteger(r.index) || r.index! < 0 || r.index! >= total || !receiptUrl(r.url) ||
        (isIncoming && expectedIndices && !expectedIndices.includes(r.index!)))
      throw new Error("The upload returned an invalid photo receipt. Review the photo selection before retrying.");
    if ((byIndex.has(r.index!) && byIndex.get(r.index!) !== r.url) ||
        (indexByUrl.has(r.url) && indexByUrl.get(r.url) !== r.index))
      throw new Error("Saved photo receipts conflict. Review the photo selection before retrying.");
    byIndex.set(r.index!,r.url);
    indexByUrl.set(r.url,r.index!);
  };
  existing.forEach(r => add(r,false));
  incoming.forEach(r => add(r,true));
  return [...byIndex].sort(([a],[b]) => a-b).map(([index,url]) => ({index,url}));
}

/** Old saved URL arrays describe an ordered prefix. Bind them to those exact indices. */
export function normalizePhotoUploadReceipts(saved: SavedPhotoUploadReceipts | undefined, total: number): PhotoUploadReceipt[] {
  if (!saved) return [];
  if (saved.receipts !== undefined) return mergePhotoUploadReceipts([],saved.receipts,total);
  if (!Array.isArray(saved.urls)) throw new Error("Saved photo receipts are invalid. Review the photo selection before retrying.");
  return mergePhotoUploadReceipts([],saved.urls.map((url,index) => ({index,url})),total);
}

export function missingPhotoUploadIndices(receipts: readonly PhotoUploadReceipt[], total: number): number[] {
  const confirmed = new Set(mergePhotoUploadReceipts([],receipts,total).map(r => r.index));
  return Array.from({length:total},(_,index) => index).filter(index => !confirmed.has(index));
}

/** Publication requires a complete ordered set, including the original cover photo. */
export function orderedPhotoUploadUrls(receipts: readonly PhotoUploadReceipt[], total: number): string[] {
  const ordered = mergePhotoUploadReceipts([],receipts,total);
  if (ordered.length !== total || ordered.some((r,index) => r.index !== index))
    throw new Error("Every selected photo must upload before saving to eBay. Retry the unfinished uploads.");
  return ordered.map(r => r.url);
}


/** One explicit save attempt: reuse confirmations, upload only gaps, never retry a POST. */
export async function recoverPhotoUploads(
  images: PhotoUpload[], saved: SavedPhotoUploadReceipts | undefined,
  uploadBatch: (batch: PhotoUpload[], photoIndices: number[]) => Promise<unknown>,
  persistReceipts: (receipts: PhotoUploadReceipt[]) => Promise<void>,
): Promise<string[]> {
  let receipts = normalizePhotoUploadReceipts(saved, images.length);
  const pending = missingPhotoUploadIndices(receipts, images.length)
    .map(index => ({ ...images[index], photoIndex:index }));
  for (const batch of chunkImagesForUpload(pending)) {
    const photoIndices = batch.map(image => image.photoIndex);
    const raw = await uploadBatch(batch.map(({photoIndex,...image}) => image), photoIndices);
    const data = raw && typeof raw === "object" ? raw as Record<string,unknown> : undefined;
    if (data && typeof data.ok === "boolean" && Array.isArray(data.receipts)) {
      receipts = mergePhotoUploadReceipts(receipts, data.receipts, images.length, photoIndices);
      // Confirmations remain durable even if another photo in this response failed.
      await persistReceipts([...receipts]);
    }
    if (data?.ok !== true || !photoIndices.every(index => receipts.some(r => r.index === index)))
      throw new Error(typeof data?.error === "string" && data.error.trim()
        ? data.error : "Some photos failed to upload. Retry; confirmed photos are saved.");
  }
  return orderedPhotoUploadUrls(receipts, images.length);
}
