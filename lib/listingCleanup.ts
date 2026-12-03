import type { ListingResult } from "@/lib/types";
import { validIsbn } from "./ebay/identifiers";

export function cleanIsbnValue(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  // X is a valid ISBN-10 check digit. Normalize a recognized label and harmless
  // separators only when the entire candidate passes its ISBN checksum. Invalid
  // input stays visible for correction instead of becoming a different number.
  const candidate = raw.replace(/^ISBN(?:[-\s]?1[03])?\s*:?\s*/i, "").trim();
  return validIsbn(candidate) ?? raw;
}

export function cleanListingIdentifiers(listing: ListingResult): ListingResult {
  const itemSpecifics = listing.item_specifics;
  if (!itemSpecifics) return listing;

  let changed = false;
  const nextSpecifics: Record<string, string> = {};
  for (const [key, value] of Object.entries(itemSpecifics)) {
    const nextValue = key.trim().toLowerCase() === "isbn" ? cleanIsbnValue(value) : value;
    if (nextValue !== value) changed = true;
    nextSpecifics[key] = nextValue;
  }

  return changed ? { ...listing, item_specifics: nextSpecifics } : listing;
}
