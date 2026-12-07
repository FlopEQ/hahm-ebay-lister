import type { ListingResult } from "@/lib/types";
import { validIsbn } from "./ebay/identifiers";

export function cleanIsbnValue(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  // Formatting and checksum validation are separate. Preserve every digit and
  // the ISBN-10 X; an invalid checksum still gets the normal review warning.
  const candidate = raw.replace(/^ISBN(?:[-\s]?1[03])?\s*:?\s*/i, "").trim();
  const compact = candidate.replace(/[\s\-\u2010-\u2015\u2212.]/g, "").toUpperCase();
  return /^\d+X?$/.test(compact) ? compact : raw;
}

const SEPARATOR = "[ \\t\\u00a0\\u202f.\\-\\u2010-\\u2015\\u2212]*";
const ISBN_IN_TEXT = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:9${SEPARATOR}7${SEPARATOR}[89](?:${SEPARATOR}\\d){10}|\\d(?:${SEPARATOR}\\d){8}${SEPARATOR}[\\dXx])(?![\\p{L}\\p{N}])`, "gu",
);

export function cleanDescriptionIsbns(description: string, knownIsbns: string[] = []): string {
  return description.replace(ISBN_IN_TEXT, (candidate: string, offset: number) => {
    const compact = cleanIsbnValue(candidate);
    const labelled = /\bISBN(?:[-\s]?1[03])?\s*:?\s*$/i.test(description.slice(Math.max(0, offset - 24), offset));
    // Unlabelled ISBN-10 numbers need a matching item specific so phone numbers
    // and other prose are not reformatted merely because a checksum happens to fit.
    return labelled || knownIsbns.includes(compact) || (/^97[89]\d{10}$/.test(compact) && validIsbn(compact))
      ? compact : candidate;
  });
}

export function cleanListingIdentifiers(listing: ListingResult): ListingResult {
  const itemSpecifics = listing.item_specifics;
  let changed = false;
  const nextSpecifics: Record<string, string> = {};
  const knownIsbns: string[] = [];
  for (const [key, value] of Object.entries(itemSpecifics || {})) {
    const nextValue = key.trim().toLowerCase() === "isbn" ? cleanIsbnValue(value) : value;
    if (key.trim().toLowerCase() === "isbn") knownIsbns.push(nextValue);
    if (nextValue !== value) changed = true;
    nextSpecifics[key] = nextValue;
  }

  const description = cleanDescriptionIsbns(listing.description, knownIsbns);
  return changed || description !== listing.description
    ? { ...listing, description, ...(itemSpecifics ? {item_specifics:nextSpecifics} : {}) } : listing;
}
