import { defaultPolicyId } from "./policy-defaults";
import { uploadMediaImage } from "./media";
import { MAX_EBAY_PHOTOS } from "../photoSelection";
import { boundedFetch, withDeadline } from "@/lib/network";
import { validateAspects } from "./draft";
import { parseReviewedAspects } from "./reviewed-aspects";
import { signReview, verifyReview } from "@/lib/ebay/reliability";
import { withPublishOperation, validatePublishInput, ownsInventory, recordInventory, withSkuLock, recordPendingPublish } from "@/lib/ebay/reliability";
// eBay publish pipeline, ported from ebay_lister_v2_robust.py.
// Sequence: upload photos → create inventory item → create offer → publish,
// with recovery for missing item specifics, rejected conditions, and non-leaf
// categories.

import {
  EBAY_ACC_BASE,
  EBAY_CURRENCY,
  EBAY_INV_BASE,
  EBAY_MARKETPLACE_ID,
} from "./config";
import {
  suggestLeafCategories,
  categoryAspects,
  acceptedConditionIds,
  type AspectMeta,
} from "./taxonomy";
import {
  clipAspectValue,
  cleanAspectValue,
  splitAspectValues,
  prepareAspectValues,
  matchAllowed,
  canonicalizeAspectKeys,
  enforceCardinality,
  sanitizeNumericAspects,
} from "./aspects";
import { fillRecommendedAspects } from "./aspectFill";
import { extractProductIdentifiers, hasCatalogIdentifier, realBrand } from "./identifiers";
import { parseMeasurements } from "@/lib/measurements";
import { cleanListingIdentifiers } from "@/lib/listingCleanup";
import { preferredBookCategory } from "@/lib/book-category";
import { APPAREL_CATEGORIES, PANTS_CATEGORIES } from "@/lib/categories";
import type { EbayPolicyOption, EbayPolicyOptions, ListingResult, StagedOffer } from "@/lib/types";

// ── Constants (from the Python script) ───────────────────────────────────────

const CATEGORY_MAP: Record<string, string> = {
  womens_top: "15724", womens_dress: "63861", womens_skirt: "11554",
  womens_pants: "57988", womens_coat: "57990", womens_sweater: "63864",
  womens_jeans: "11554", womens_clothing: "15724", womens_shoes: "3034",
  mens_top: "57991", mens_pants: "57989", mens_coat: "57988",
  mens_sweater: "11484", mens_jeans: "11483", mens_clothing: "1059",
  mens_shoes: "93427", handbag: "169291", wallet: "2996", jewelry: "281",
  scarf: "45238", belt: "2996", sunglasses: "79720", hat: "52382",
  accessory: "4250", doll: "22733", collectible: "1463", collector_plate: "1467",
  toy: "2550", home_decor: "10033", book: EBAY_MARKETPLACE_ID === "EBAY_US" ? "261186" : "267", knife: "7313",
  sporting_goods: "159044", electronics: "293", camera: "625", audio: "293",
  video_game: "139973", media: "11232", vinyl_record: "176985", cd: "176984",
  dvd_bluray: "617", musical_instrument: "619", kitchenware: "20625",
  glassware: "50693", pottery_ceramics: "24", art: "550", craft: "14339",
  tool: "631", automotive: "6028", office: "25298", health_beauty: "26395",
  small_appliance: "20667", lighting: "20697", linens: "20444", holiday: "16086",
  board_game: "233", puzzle: "2613", plush: "2624", action_figure: "246",
  trading_card: "183050", sports_memorabilia: "64482", coin: "11116",
  stamp: "260", ephemera: "165800", other: "99",
};

// NOTE: category fallbacks used to be a static list of unrelated collectible
// leaves (dolls, plush, puzzles…) tried blindly whenever eBay rejected the
// chosen category. Publishing a dress into "Puzzles" technically succeeds and
// commercially fails — so fallbacks now come from eBay's own runner-up
// category suggestions for THIS item, and when none work the publish stops
// with an actionable error instead of landing in a wrong category.

const CONDITION_ALIASES: Record<string, string> = {
  NEW: "NEW_WITH_TAGS",
  NWT: "NEW_WITH_TAGS",
  NEW_WITH_TAGS: "NEW_WITH_TAGS",
  NEW_WITH_BOX: "NEW_WITH_TAGS",
  NEW_WITHOUT_TAGS: "NEW_NO_TAGS",
  NEW_WITHOUT_BOX: "NEW_NO_TAGS",
  NEW_NO_TAGS: "NEW_NO_TAGS",
  NEW_OTHER: "NEW_NO_TAGS",
  OPEN_BOX: "NEW_NO_TAGS",
  LIKE_NEW: "EXCELLENT",
  PREOWNED_EXCELLENT: "EXCELLENT",
  PRE_OWNED_EXCELLENT: "EXCELLENT",
  USED_EXCELLENT: "EXCELLENT",
  EXCELLENT: "EXCELLENT",
  VERY_GOOD: "VERY_GOOD",
  PREOWNED_VERY_GOOD: "VERY_GOOD",
  PRE_OWNED_VERY_GOOD: "VERY_GOOD",
  USED_VERY_GOOD: "VERY_GOOD",
  USED: "GOOD",
  PREOWNED: "GOOD",
  PRE_OWNED: "GOOD",
  USED_GOOD: "GOOD",
  PREOWNED_GOOD: "GOOD",
  PRE_OWNED_GOOD: "GOOD",
  GOOD: "GOOD",
  ACCEPTABLE: "FAIR",
  USED_ACCEPTABLE: "FAIR",
  FAIR: "FAIR",
  PREOWNED_FAIR: "FAIR",
  PRE_OWNED_FAIR: "FAIR",
  USED_FAIR: "FAIR",
};

const CONDITION_ID_ENUM: Record<number, string> = {
  1000: "NEW",
  1500: "NEW_OTHER",
  1750: "NEW_WITH_DEFECTS",
  2750: "LIKE_NEW",
  2990: "PRE_OWNED_EXCELLENT",
  3000: "USED_EXCELLENT",
  3010: "PRE_OWNED_FAIR",
  4000: "USED_VERY_GOOD",
  5000: "USED_GOOD",
  6000: "USED_ACCEPTABLE",
  7000: "FOR_PARTS_OR_NOT_WORKING",
};

const GENERAL_CONDITION_ID_PREFERENCES: Record<string, number[]> = {
  NEW_WITH_TAGS: [1000, 1500, 1750],
  NEW_NO_TAGS: [1500, 1000, 1750],
  EXCELLENT: [3000, 2750, 4000, 5000],
  VERY_GOOD: [4000, 3000, 5000, 2750],
  GOOD: [5000, 4000, 3000, 6000],
  FAIR: [6000, 5000, 4000, 3000],
};

const APPAREL_CONDITION_ID_PREFERENCES: Record<string, number[]> = {
  NEW_WITH_TAGS: [1000, 1500, 1750],
  NEW_NO_TAGS: [1500, 1000, 1750],
  EXCELLENT: [2990, 3000, 3010],
  // eBay has no apparel "Very Good" tier. Use Good before overgrading as Excellent.
  VERY_GOOD: [3000, 2990, 3010],
  GOOD: [3000, 3010, 2990],
  FAIR: [3010, 3000, 2990],
};

const GENERAL_SAFE_CONDITION_IDS = [3000, 4000, 5000, 6000, 2750, 1500, 1000, 1750, 7000];
const APPAREL_SAFE_CONDITION_IDS = [3000, 2990, 3010, 1500, 1000, 1750];

const ASPECT_DEFAULTS: Record<string, string> = {
  "Skirt Length": "Knee-Length", "Dress Length": "Knee-Length", Rise: "Mid Rise",
  "Leg Style": "Straight", Closure: "Pull-On", "Shoe Width": "Medium",
  "Heel Height": "Flat", "Toe Shape": "Round", Adjustable: "Yes",
  "Exterior Pockets": "Yes", Lining: "Lined", Hood: "No Hood", "Bag Closure": "Zip",
  "Strap Type": "Adjustable", "Hat Style": "Baseball Cap", "Brim Style": "Curved Bill",
  "Size Type": "Regular", Style: "Casual", Department: "Unisex Adult",
  Type: "Item", Brand: "Unbranded", Color: "Multicolor", Material: "Mixed Materials",
};

// eBay's size standardization (enforced July 2026) blocks or holds listings
// whose Size is a placeholder or non-standard value, so size aspects are only
// ever filled from real listing data — never from defaults or guesses.
// "Size Type" (Regular/Plus/Petite/…) is exempt: it's a fit class, not a size.
function isSizeAspect(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes("size") && !n.includes("size type");
}

const PLACEHOLDER_SIZE_RE =
  /^(see\s|refer\s|check\s|unknown\b|n\/?a\b|none\b|not\s|no\s(size|tag)|[-?]+$|tbd\b)/i;

function cleanSize(raw: unknown): string {
  const s = String(raw || "").trim();
  return PLACEHOLDER_SIZE_RE.test(s) ? "" : s;
}

// ── eBay REST client (token-authed) ──────────────────────────────────────────

interface EbayResp {
  ok: boolean;
  status: number;
  json: any;
  text: string;
}

async function ebayRequest(
  accessToken: string,
  method: string,
  url: string,
  opts: { body?: unknown; extraHeaders?: Record<string, string> } = {}
): Promise<EbayResp> {
  const resp = await boundedFetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      // Node's fetch defaults Accept-Language to "*", which eBay rejects
      // (error 25709). Pin it to a valid locale.
      "Accept-Language": "en-US",
      ...(opts.extraHeaders || {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await resp.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON (e.g. empty 204) */
  }
  return { ok: resp.ok, status: resp.status, json, text };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// The price the seller reviewed and approved is the price that publishes.
// (This used to silently apply an 18% markup and quietly default a missing
// price to $29.99 → $35.39 — hiding unidentified items behind a made-up
// number instead of stopping for review.) Returns null when there is no
// usable price, which blocks the publish with an actionable error.
export function validListingPrice(raw: number | string | undefined): number | null {
  const base = typeof raw === "string" ? Number(raw) : raw;
  if (base === undefined || !Number.isFinite(base) || base <= 0) return null;
  const rounded = Math.round(base * 100) / 100;
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

// eBay's CALCULATED-shipping business policies REQUIRE package weight (and
// dimensions) on the inventory item, or publish fails with error 25020 ("package
// weight is not valid or is missing"). Flat-rate policies don't need it.
//
// One 16 oz / 12×9×3 default for everything undercharged shipping badly for
// coats, boots, appliances, and framed art, so defaults are now profiled by
// item class. The seller can still refine weight/size on the listing afterward.
// Explicitly-set EBAY_DEFAULT_PACKAGE_* env vars override every profile.
// Weight is in ounces (16 oz = 1 lb); dimensions in inches.
//
// packageType is ALWAYS "PACKAGE_THICK_ENVELOPE" — eBay US's generic
// "Package (or thick envelope)" type used for ordinary boxes too. Other enum
// values from the Inventory API schema (e.g. MAILING_BOX) are rejected by the
// US marketplace with error 25101 "Invalid <ShippingPackage>", and only
// weight + dimensions actually drive calculated-shipping cost.
export const SAFE_PACKAGE_TYPE = "PACKAGE_THICK_ENVELOPE";

interface PackageProfile {
  oz: number;
  l: number;
  w: number;
  h: number;
}

const DEFAULT_PACKAGE: PackageProfile = { oz: 16, l: 12, w: 9, h: 3 };

const PACKAGE_PROFILES: Record<string, PackageProfile> = (() => {
  const size = (oz: number, l: number, w: number, h: number): PackageProfile => ({
    oz, l, w, h,
  });
  const profiles: Record<string, PackageProfile> = {};
  const assign = (keys: string[], p: PackageProfile) =>
    keys.forEach((k) => (profiles[k] = p));
  assign(["womens_coat", "mens_coat"], size(40, 16, 12, 5));
  assign(["womens_shoes", "mens_shoes"], size(48, 14, 10, 6));
  assign(["handbag"], size(24, 14, 11, 4));
  assign(
    ["small_appliance", "electronics", "camera", "audio", "musical_instrument", "tool", "automotive", "kitchenware", "sporting_goods"],
    size(48, 14, 11, 6)
  );
  assign(["art", "collector_plate"], size(48, 20, 16, 4));
  assign(["glassware", "pottery_ceramics", "doll", "collectible", "holiday", "home_decor", "lighting"], size(32, 12, 10, 8));
  assign(["book", "media", "cd", "dvd_bluray", "video_game"], size(12, 12, 9, 2));
  assign(["vinyl_record"], size(16, 14, 14, 2));
  assign(["linens", "plush"], size(20, 14, 11, 4));
  return profiles;
})();

export function defaultPackageWeightAndSize(catKey: string): Record<string, unknown> {
  const profile = PACKAGE_PROFILES[catKey] ?? DEFAULT_PACKAGE;
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    weight: {
      value: num(process.env.EBAY_DEFAULT_PACKAGE_WEIGHT_OZ, profile.oz),
      unit: "OUNCE",
    },
    dimensions: {
      length: num(process.env.EBAY_DEFAULT_PACKAGE_LENGTH_IN, profile.l),
      width: num(process.env.EBAY_DEFAULT_PACKAGE_WIDTH_IN, profile.w),
      height: num(process.env.EBAY_DEFAULT_PACKAGE_HEIGHT_IN, profile.h),
      unit: "INCH",
    },
    packageType: SAFE_PACKAGE_TYPE,
  };
}

function positiveNumber(raw: number | string | undefined): number | null {
  const n = typeof raw === "string" ? Number(raw) : raw;
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : null;
}

export function packageWeightAndSizeForListing(
  catKey: string,
  listing: ListingResult
): Record<string, unknown> {
  const base = defaultPackageWeightAndSize(catKey) as {
    weight: { value: number; unit: "OUNCE" };
    dimensions: { length: number; width: number; height: number; unit: "INCH" };
    packageType: string;
  };
  return {
    weight: {
      value: positiveNumber(listing.package_weight_oz) ?? base.weight.value,
      unit: "OUNCE",
    },
    dimensions: {
      length: positiveNumber(listing.package_length_in) ?? base.dimensions.length,
      width: positiveNumber(listing.package_width_in) ?? base.dimensions.width,
      height: positiveNumber(listing.package_height_in) ?? base.dimensions.height,
      unit: "INCH",
    },
    packageType: base.packageType,
  };
}

function normalizeConditionInput(value: string | undefined): string {
  const cleaned = (value || "GOOD")
    .trim()
    .toUpperCase()
    .replace(/['’]/g, "")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return CONDITION_ALIASES[cleaned] || "GOOD";
}

function isApparelConditionPolicy(acceptedIds: Set<number>): boolean {
  return acceptedIds.has(2990) || acceptedIds.has(3010);
}

function conditionIdsForGrade(
  grade: string,
  acceptedIds: Set<number>,
  catKey: string
): number[] {
  // When eBay's condition metadata is unavailable, fall back to the category
  // key so apparel still prefers 2990 (Pre-owned – Excellent). Without this,
  // a silent metadata failure sent every clothing item as id 3000 — which eBay
  // displays as "Pre-owned – Good" in fashion categories, whatever the grade.
  const apparel =
    isApparelConditionPolicy(acceptedIds) ||
    (!acceptedIds.size && APPAREL_CATEGORIES.has(catKey));
  const preferences = apparel ? APPAREL_CONDITION_ID_PREFERENCES : GENERAL_CONDITION_ID_PREFERENCES;
  const safeIds = apparel ? APPAREL_SAFE_CONDITION_IDS : GENERAL_SAFE_CONDITION_IDS;
  const preferred = preferences[grade] || preferences.GOOD;

  if (!acceptedIds.size) return preferred;

  const out: number[] = [];
  const add = (id: number) => {
    if (acceptedIds.has(id) && CONDITION_ID_ENUM[id] && !out.includes(id)) out.push(id);
  };
  for (const id of preferred) add(id);
  for (const id of safeIds) add(id);
  for (const id of acceptedIds) add(id);
  return out.length ? out : preferred;
}

// Ordered eBay Inventory condition enums to try for an internal grade. The grade
// comes from photo analysis; the allowed IDs come from the chosen leaf category's
// Metadata policy, so apparel/books/electronics/etc. can each resolve differently.
function conditionCandidates(
  grade: string | undefined,
  acceptedIds: Set<number>,
  catKey: string
): string[] {
  const desired = normalizeConditionInput(grade);
  const out: string[] = [];
  for (const id of conditionIdsForGrade(desired, acceptedIds, catKey)) {
    const en = CONDITION_ID_ENUM[id];
    if (en && !out.includes(en)) out.push(en);
  }
  return out.length ? out : ["USED_GOOD"];
}

// Offline/static category resolution — used only when eBay's Taxonomy
// suggestions are unavailable.
function staticCategory(listing: ListingResult): string {
  const explicit = (listing.category_id || "").toString().trim();
  const catKey = (listing.category || "other").toString();
  return explicit || CATEGORY_MAP[catKey] || CATEGORY_MAP.other;
}

// First clean value of a possibly-compound field ("Cotton / Poly" → "Cotton").
// Placeholder phrases ("See tag in photos") come back as "".
function singleValue(v: unknown): string {
  return splitAspectValues(v)[0] || "";
}

function departmentForCategory(catKey: string): string {
  if (catKey.startsWith("womens_")) return "Women";
  if (catKey.startsWith("mens_")) return "Men";
  return "Unisex Adult";
}

// Build the item-specifics (aspects) map from the listing. Values are kept as
// full arrays here ("Cotton / Polyester" → both parts survive); once eBay's
// aspect metadata arrives, enforceCardinality() trims single-value aspects.
// Placeholder phrases ("See tag in photos") never become aspect values —
// cleanAspectValue/splitAspectValues drop them at the door.
function buildAspects(listing: ListingResult, catKey: string, meta: AspectMeta[] = []): Record<string, string[]> {
  const aspects: Record<string, string[]> = {};
  const byName = new Map(meta.map(a => [a.name.toLowerCase(), a]));
  const putOne = (k: string, v: string) => {
    const val = cleanAspectValue(v);
    if (val) aspects[k] = [val];
  };
  const putMany = (k: string, v: unknown) => {
    const vals = prepareAspectValues(v, byName.get(k.toLowerCase()));
    if (vals.length) aspects[k] = vals;
  };

  putOne("Brand", String(listing.brand || "").trim());
  putOne("Size", cleanSize(listing.size));
  putMany("Color", listing.color);
  putMany("Material", listing.material);
  putOne("Type", String(listing.item_type || "").trim());

  const feats = Array.isArray(listing.key_features) ? listing.key_features : [];
  const cleanFeats = feats.map((f) => cleanAspectValue(String(f))).filter(Boolean).slice(0, 5);
  if (cleanFeats.length) aspects.Features = cleanFeats;

  if (APPAREL_CATEGORIES.has(catKey) || catKey === "accessory") {
    aspects.Department = [departmentForCategory(catKey)];
  }

  // Measurements go to eBay aspects only when explicitly labeled — never the
  // whole free-text blob (which once produced Inseam = "Waist 32 in, rise 11…").
  if (PANTS_CATEGORIES.has(catKey)) {
    const parsed = parseMeasurements(listing.measurements);
    if (parsed.inseam) aspects.Inseam = [parsed.inseam];
    if (parsed.waist && !aspects["Waist Size"]) aspects["Waist Size"] = [parsed.waist];
    if (parsed.rise && !aspects.Rise) aspects.Rise = [parsed.rise];
  }

  // Merge in the model-provided item specifics (skip blanks + section labels).
  for (const [k, v] of Object.entries(listing.item_specifics || {})) {
    if (!k || k.startsWith("---")) continue;
    const vals = prepareAspectValues(v, byName.get(k.toLowerCase()));
    if (vals.length) aspects[k] = vals;
  }
  return aspects;
}

// ── Required-aspect reconciliation (driven by eBay's Taxonomy data) ──────────
//
// The static defaults above can't know what each leaf category requires, nor
// which values its SELECTION_ONLY aspects accept. We ask eBay for both and make
// every required aspect valid before publishing — eliminating the 25002 errors.

// Choose a valid Department from the category's own allowed values, biased by
// the item's gender cues. Kids categories only allow Boys/Girls/Unisex Kids, so
// a blind "Unisex Adults" default would still fail — we match against the list.
function pickDepartment(allowed: string[], listing: ListingResult, catKey: string): string {
  const text = `${catKey} ${listing.title || ""} ${listing.item_type || ""} ${
    listing.item_specifics?.Department || ""
  }`.toLowerCase();
  const women = catKey.startsWith("womens_") || /\b(women|woman|ladies|female|girl)\b/.test(text);
  const men = catKey.startsWith("mens_") || /\b(men|man|male|boy)\b/.test(text);
  const pref = women
    ? ["Women", "Women's", "Girls", "Unisex Adults", "Unisex Kids", "Unisex"]
    : men
      ? ["Men", "Men's", "Boys", "Unisex Adults", "Unisex Kids", "Unisex"]
      : ["Unisex Adults", "Unisex Kids", "Unisex", "Women", "Men"];
  for (const p of pref) {
    const m = matchAllowed(p, allowed);
    if (m) return m;
  }
  return allowed[0] || "";
}

// Best free-text fill for a required aspect we don't already have, drawn from
// the listing itself. eBay accepts any string for FREE_TEXT aspects.
// "Unbranded"/"Multicolor" are eBay's own canonical values for genuinely
// unbranded/multicolored items; placeholder phrases are filtered out so
// "See tag in photos" can never become a searchable specific.
function freeTextDefault(name: string, listing: ListingResult): string {
  const n = name.toLowerCase();
  const clean = (v: unknown) => cleanAspectValue(String(v ?? "").trim());
  if (n.includes("brand")) return clean(listing.brand) || "Unbranded";
  if (n.includes("color")) return singleValue(listing.color) || "Multicolor";
  if (n.includes("shoe size") || n === "size") return cleanSize(listing.size);
  if (n.includes("material")) return singleValue(listing.material);
  if (n.includes("style")) return clean(listing.item_specifics?.Style || listing.item_type);
  if (n.includes("type")) return clean(listing.item_type);
  return "";
}

// Make every REQUIRED aspect present and valid. Mutates `aspects` in place.
function reconcileAspects(
  aspects: Record<string, string[]>,
  meta: AspectMeta[],
  listing: ListingResult,
  catKey: string
): void {
  for (const a of meta) {
    if (!a.required || !a.name) continue;
    const current = aspects[a.name] ?? [];

    if (a.mode === "SELECTION_ONLY") {
      // Must be one of eBay's allowed values, or the publish 25002-fails.
      // Keep every valid value the listing already has (MULTI aspects may
      // legitimately carry several).
      const valid: string[] = [];
      for (const v of current) {
        const m = matchAllowed(v, a.values);
        if (m && !valid.includes(m)) valid.push(m);
      }
      if (valid.length) {
        aspects[a.name] = valid;
        continue;
      }
      // Size aspects never fall back to a guessed value — a wrong size
      // mislabels the item and trips eBay's standardization enforcement.
      const canonical = isSizeAspect(a.name)
        ? ""
        : matchAllowed(ASPECT_DEFAULTS[a.name] || "", a.values) ||
          (a.name === "Department" ? pickDepartment(a.values, listing, catKey) : "") ||
          a.values[0] ||
          "";
      if (canonical) aspects[a.name] = [canonical];
      else if (isSizeAspect(a.name)) delete aspects[a.name];
    } else if (!current.length) {
      // FREE_TEXT and unset — fill from the listing or a sensible default.
      const fromListing = freeTextDefault(a.name, listing);
      const v =
        fromListing ||
        (isSizeAspect(a.name) ? "" : ASPECT_DEFAULTS[a.name] || a.values[0] || "");
      const clipped = clipAspectValue(v, a.maxLength);
      if (clipped) aspects[a.name] = [clipped];
    }
  }
}

// ── eBay error parsing (from the script) ─────────────────────────────────────

function errorIds(r: EbayResp): number[] {
  try {
    return (r.json?.errors || []).map((e: any) => Number(e.errorId || 0));
  } catch {
    return [];
  }
}

// eBay's Inventory API intermittently fails with 25001 ("A system error has
// occurred. Core Inventory Service internal error") or a bare 5xx. These are
// eBay-side blips that normally succeed on retry (issue #16), so every write
// call gets a short backoff-and-retry before we surface the failure.
const TRANSIENT_RETRIES = 2;
const TRANSIENT_BASE_DELAY_MS = 1500;

function isTransientEbayError(r: EbayResp): boolean {
  return r.status >= 500 || errorIds(r).includes(25001);
}

async function withTransientRetry(
  call: () => Promise<EbayResp>,
  label: string,
  sku: string
): Promise<EbayResp> {
  let r = await call();
  for (let attempt = 1; attempt <= TRANSIENT_RETRIES && isTransientEbayError(r); attempt++) {
    console.warn(
      `[ebay/publish] sku=${sku} ${label} hit transient eBay error ` +
        `(status=${r.status} ids=${errorIds(r).join(",") || "none"}) — retry ${attempt}/${TRANSIENT_RETRIES}`
    );
    await new Promise((res) => setTimeout(res, TRANSIENT_BASE_DELAY_MS * 2 ** (attempt - 1)));
    r = await call();
  }
  return r;
}

// Extra guidance for eBay errors that a seller can act on directly. Keyed by
// errorId; appended to the raw eBay message when surfaced in the UI.
const EBAY_ERROR_HINTS: Record<number, string> = {
  25001:
    "This is a temporary glitch on eBay's side (we already retried automatically). Wait a minute and hit Post again — the listing data itself is fine.",
  25019:
    "eBay rejected the listing's content — usually a restricted or trademarked word in the title/description, or the item is already listed. Edit the title/description and try again.",
};

// Pull eBay's primary error (id + human message) from a failed response, so we
// can log it and show it cleanly instead of dumping raw JSON at the user.
function primaryEbayError(r: EbayResp): { errorId: number; message: string } {
  const err = r.json?.errors?.[0];
  if (err) {
    return {
      errorId: Number(err.errorId || 0),
      message: String(err.longMessage || err.message || "").trim(),
    };
  }
  return { errorId: 0, message: (r.text || "").slice(0, 300) };
}

// One structured log line per publish failure, so Vercel Function Logs actually
// show what eBay rejected. Without this the whole path logged nothing, which is
// why failed requests showed "No logs found for this request".
function logPublishFailure(stage: string, sku: string, r: EbayResp): void {
  const { errorId, message } = primaryEbayError(r);
  console.error(
    `[ebay/publish] ${stage} failed sku=${sku} http=${r.status} errorId=${errorId || "?"} ${message}`
  );
}

// User-facing one-liner: eBay's own reason, tagged with its errorId, plus an
// actionable hint when we have one.
function publishErrorMessage(stage: string, r: EbayResp): string {
  const { errorId, message } = primaryEbayError(r);
  const detail = message || `HTTP ${r.status}`;
  const head = errorId ? `${stage} (eBay error ${errorId}): ${detail}` : `${stage} (${r.status}): ${detail}`;
  const hint = errorId ? EBAY_ERROR_HINTS[errorId] : undefined;
  return hint ? `${head} ${hint}` : head;
}

function extractExistingOfferId(r: EbayResp): string | null {
  for (const err of r.json?.errors || []) {
    if (err.errorId === 25002) {
      for (const p of err.parameters || []) {
        if (p.name === "offerId") return String(p.value);
      }
    }
  }
  return null;
}

function extractMissingAspects(r: EbayResp): string[] {
  const missing: string[] = [];
  for (const err of r.json?.errors || []) {
    const pieces = [err.message, err.longMessage].concat(
      (err.parameters || []).map((p: any) => String(p.value || ""))
    );
    const hay = pieces.join(" | ");
    const re = /item specific ([^|.,;]+?) is missing/gi;
    let m;
    while ((m = re.exec(hay))) {
      const name = m[1].trim();
      if (name) missing.push(name);
    }
  }
  return missing;
}

function addMissingAspects(
  aspects: Record<string, string[]>,
  missing: string[],
  listing: ListingResult
): string[] {
  const added: string[] = [];
  for (const field of missing) {
    // Never stamp a default into a size aspect — let eBay's "missing item
    // specific" error surface so the seller supplies the real size.
    if (isSizeAspect(field)) continue;
    // Real listing data or a known safe default only. Stamping "Unbranded"
    // into arbitrary fields (the old fallback) produced junk like
    // Type = "Unbranded"; if nothing sensible exists, let eBay's error
    // surface and tell the seller exactly which specific is missing.
    const def = ASPECT_DEFAULTS[field] || freeTextDefault(field, listing);
    if (!def) continue;
    aspects[field] = [def];
    added.push(`${field}=${def}`);
  }
  return added;
}

// eBay rejected the VALUE of a specific aspect we sent (25002 "A user error
// has occurred. Fabric weight must be greater than 0. Enter up to 1 number
// after the decimal."). Find which sent aspect the error message names so the
// recovery can drop it and retry — the aspect name must appear as a whole
// word/phrase alongside validation-ish language. "Missing" errors are
// deliberately excluded (extractMissingAspects owns those), and word
// boundaries keep "Brand" from matching eBay's "<BrandMPN>" tag errors.
const ASPECT_VALUE_ERROR_RE =
  /must be|invalid|format|greater than|less than|number|decimal|numeric/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findInvalidValueAspects(
  r: EbayResp,
  aspects: Record<string, string[]>
): string[] {
  const hits: string[] = [];
  for (const err of r.json?.errors || []) {
    for (const piece of [err.message, err.longMessage]) {
      const msg = String(piece || "");
      if (!msg || !ASPECT_VALUE_ERROR_RE.test(msg) || /is missing/i.test(msg)) continue;
      for (const name of Object.keys(aspects)) {
        if (name.length < 3) continue;
        const re = new RegExp(`\\b${escapeRegExp(name)}\\b`, "i");
        if (re.test(msg) && !hits.includes(name)) hits.push(name);
      }
    }
  }
  return hits;
}

// Recovery: drop the named aspects and retry once. Losing one searchable
// specific beats failing the whole publish; if the aspect was REQUIRED, eBay's
// next error says exactly which specific is missing, which the seller can act
// on directly.
export function applyInvalidAspectFallback(
  inventoryItem: { product: { aspects?: Record<string, string[]> } },
  aspects: Record<string, string[]>,
  names: string[],
  sku: string
): void {
  for (const n of names) {
    console.warn(
      `[ebay/publish] sku=${sku} eBay rejected the value of aspect "${n}" (${JSON.stringify(
        aspects[n] ?? []
      )}) — retrying without it`
    );
    delete aspects[n];
  }
  inventoryItem.product.aspects = aspects;
}

// eBay's Brand/MPN pair validation (25002, tag <BrandMPN>): fires when an MPN
// arrives without a brand, when the pair doesn't match a catalog product, or
// when a category requires the Brand/MPN aspects and one is absent.
export function isBrandMpnError(r: EbayResp): boolean {
  return /BrandMPN/i.test(r.text || "");
}

// Recovery for a rejected Brand/MPN pair: drop the product-level pair and fall
// back to eBay's own aspect conventions — a Brand (or "Unbranded") plus MPN
// "Does Not Apply". Both are canonical eBay values, not placeholders.
export function applyBrandMpnFallback(
  inventoryItem: { product: { aspects?: Record<string, string[]>; brand?: string; mpn?: string } },
  aspects: Record<string, string[]>,
  listing: ListingResult,
  sku: string
): void {
  console.warn(
    `[ebay/publish] sku=${sku} eBay rejected the Brand/MPN pair (<BrandMPN>) — retrying with aspect-level fallbacks`
  );
  delete inventoryItem.product.brand;
  delete inventoryItem.product.mpn;
  if (!aspects.Brand?.length) {
    aspects.Brand = [cleanAspectValue(String(listing.brand || "").trim()) || "Unbranded"];
  }
  if (!aspects.MPN?.length) aspects.MPN = ["Does Not Apply"];
  inventoryItem.product.aspects = aspects;
}

// eBay rejected the package type for this marketplace (error 25101
// "Invalid <ShippingPackage>") — e.g. an enum value that exists in the
// Inventory API schema but isn't accepted by eBay US.
export function isShippingPackageError(r: EbayResp): boolean {
  return errorIds(r).includes(25101) || /Invalid\s*<?ShippingPackage/i.test(r.text || "");
}

// Recovery for a rejected package: first snap the type to the one value eBay
// US always accepts; if it already was that value, drop the package block
// entirely — flat-rate policies publish fine without it, and calculated ones
// then surface eBay's clearer "package weight is missing" (25020) instead.
export function applyShippingPackageFallback(
  inventoryItem: { packageWeightAndSize?: { packageType?: string } },
  sku: string
): void {
  const pkg = inventoryItem.packageWeightAndSize;
  if (pkg && pkg.packageType !== SAFE_PACKAGE_TYPE) {
    console.warn(
      `[ebay/publish] sku=${sku} eBay rejected packageType ${pkg.packageType} — retrying as ${SAFE_PACKAGE_TYPE}`
    );
    pkg.packageType = SAFE_PACKAGE_TYPE;
  } else {
    console.warn(
      `[ebay/publish] sku=${sku} eBay rejected the shipping package — retrying without packageWeightAndSize`
    );
    delete inventoryItem.packageWeightAndSize;
  }
}

function updateOfferBody(offer: Record<string, unknown>): Record<string, unknown> {
  const skip = new Set(["sku", "marketplaceId", "format"]);
  return Object.fromEntries(Object.entries(offer).filter(([k]) => !skip.has(k)));
}

// ── Policies & location ──────────────────────────────────────────────────────

export interface AccountSetup {
  fulfillmentPolicyId: string;
  paymentPolicyId: string;
  returnPolicyId: string;
  locationKey: string;
}

function pickFirstPolicy(r: EbayResp, listKey: string, idField: string): string {
  if (!r.ok) return "";
  const list = r.json?.[listKey] || [];
  return list.length ? String(list[0][idField] || "") : "";
}

function policyOptions(r: EbayResp, listKey: string, idField: string): EbayPolicyOption[] {
  if (!r.ok) return [];
  const list = r.json?.[listKey] || [];
  return list
    .map((p: any) => {
      const id = String(p?.[idField] || "");
      return {
        id,
        name: String(p?.name || p?.policyName || id),
      };
    })
    .filter((p: EbayPolicyOption) => p.id);
}

// Policies and location change rarely; refetching them for every item of a
// batch adds four eBay calls per publish. Cache per access token for 10 min.
const setupCache = new Map<string, { setup: AccountSetup; expiresAt: number }>();
const SETUP_TTL_MS = 10 * 60_000;

export async function fetchAccountSetup(accessToken: string): Promise<AccountSetup> {
  const cached = setupCache.get(accessToken);
  if (cached && cached.expiresAt > Date.now()) return cached.setup;
  const setup = await fetchAccountSetupUncached(accessToken);
  // Only cache complete setups — a transient miss shouldn't stick for 10 min.
  if (setup.fulfillmentPolicyId && setup.paymentPolicyId && setup.returnPolicyId) {
    if (setupCache.size > 50) setupCache.clear();
    setupCache.set(accessToken, { setup, expiresAt: Date.now() + SETUP_TTL_MS });
  }
  return setup;
}

async function fetchAccountSetupUncached(accessToken: string): Promise<AccountSetup> {
  const policies = await fetchAccountPolicyOptions(accessToken);
  return { ...policies.defaults, locationKey: await fetchOrCreateLocation(accessToken) };
}

export async function fetchAccountPolicyOptions(
  accessToken: string
): Promise<EbayPolicyOptions> {
  const mp = `marketplace_id=${EBAY_MARKETPLACE_ID}`;
  const [ful, pay, ret] = await Promise.all([
    ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/fulfillment_policy?${mp}`),
    ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/payment_policy?${mp}`),
    ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/return_policy?${mp}`),
  ]);
  const fulfillmentPolicies = policyOptions(ful, "fulfillmentPolicies", "fulfillmentPolicyId");
  const paymentPolicies = policyOptions(pay, "paymentPolicies", "paymentPolicyId");
  const returnPolicies = policyOptions(ret, "returnPolicies", "returnPolicyId");
  return {
    marketplaceId:EBAY_MARKETPLACE_ID,
    fulfillmentPolicies,
    paymentPolicies,
    returnPolicies,
    defaults: {
      fulfillmentPolicyId: defaultPolicyId(fulfillmentPolicies, "Free - Media Mail", process.env.EBAY_DEFAULT_FULFILLMENT_POLICY_ID, process.env.EBAY_DEFAULT_FULFILLMENT_POLICY_NAME),
      paymentPolicyId: defaultPolicyId(paymentPolicies, "Managed Payments", process.env.EBAY_DEFAULT_PAYMENT_POLICY_ID, process.env.EBAY_DEFAULT_PAYMENT_POLICY_NAME),
      returnPolicyId: defaultPolicyId(returnPolicies, "Default Return Policy", process.env.EBAY_DEFAULT_RETURN_POLICY_ID, process.env.EBAY_DEFAULT_RETURN_POLICY_NAME),
    },
  };
}

async function fetchOrCreateLocation(accessToken: string): Promise<string> {
  const list = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/location`);
  if (list.ok) {
    for (const loc of list.json?.locations || []) {
      if (loc.merchantLocationStatus === "ENABLED" && loc.merchantLocationKey) {
        return loc.merchantLocationKey;
      }
    }
  }
  if (!list.ok) throw new Error("Could not verify your shipping origin. Retry later.");
  const postalCode = process.env.EBAY_LOCATION_POSTAL_CODE?.trim();
  if (!postalCode) throw new Error("Create an eBay inventory location or set EBAY_LOCATION_POSTAL_CODE to your actual ZIP code.");
  const key = "HOME_OFFICE";
  const payload = {
    name: "Home Office",
    merchantLocationStatus: "ENABLED",
    locationTypes: ["WAREHOUSE"],
    location: {
      address: {
        // Set EBAY_LOCATION_POSTAL_CODE to your own ZIP. Only used the first
        // time, to create an inventory location if you don't already have one.
        postalCode,
        country: "US",
      },
    },
  };
  const created = await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/location/${key}`, {
    body: payload,
    extraHeaders: { "Content-Language": "en-US" },
  });
  if (!created.ok) throw new Error("eBay could not create your shipping origin. Check the ZIP and account settings.");
  return key;
}

// ── The full publish flow for one item ───────────────────────────────────────

export interface PublishInput {
  sku: string;
  listing: ListingResult;
  // Base64 photos to upload to eBay in this request (legacy single-request
  // flow — the whole payload counts against Vercel's 4.5 MB body limit).
  images?: { mediaType: string; data: string }[];
  // eBay-hosted photo URLs from /api/ebay/upload-photos. The preferred flow:
  // photos ship in small batches beforehand, so the publish body stays tiny.
  imageUrls?: string[];
  expectedPhotoCount?: number;
  requestId?: string;
  accountScope?: string;
  // Verified server-only aliases for this seller's pre-upgrade cookie scopes.
  legacyAccountScopes?: string[];
  // Set only from the server's interrupted-operation receipt.
  reconcileOfferId?: string;
  review?: { categoryId: string; expiresAt: number; signature: string };
}

// Only accept photo URLs that eBay Picture Services itself minted — anything
// else in `imageUrls` is a malformed or tampered request, not our upload flow.
export function sanitizeEbayImageUrls(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  for (const raw of urls) {
    if (typeof raw !== "string") continue;
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      const isEps = host === "ebayimg.com" || host.endsWith(".ebayimg.com");
      if (u.protocol === "https:" && isEps && !u.username && !u.password &&
          (!u.port || u.port === "443") && !out.includes(raw)) out.push(raw);
    } catch {
      /* not a URL — skip */
    }
  }
  return out.slice(0, MAX_EBAY_PHOTOS);
}

export interface PublishResult {
  success: boolean;
  sku: string;
  listingId?: string;
  offerId?: string;
  draft?: boolean;
  error?: string;
  // The SKU already has a LIVE eBay listing — a duplicate bin batch, not a
  // transient failure. The client uses this to avoid clobbering the earlier item.
  alreadyListed?: boolean;
  // Non-fatal quality problems (e.g. eBay's aspect schema couldn't be
  // retrieved, so the listing published with generic specifics). Surfaced in
  // the UI so degraded listings stop failing silently.
  warnings?: string[];
}

function offerToStagedOffer(raw: any): StagedOffer {
  const price = raw?.pricingSummary?.price;
  return {
    offerId: String(raw?.offerId || ""),
    sku: String(raw?.sku || ""),
    status: String(raw?.status || "UNKNOWN"),
    title: raw?.listingDescription ? String(raw.listingDescription).slice(0, 120) : undefined,
    price: price?.value !== undefined ? String(price.value) : undefined,
    currency: price?.currency ? String(price.currency) : undefined,
    listingId: raw?.listing?.listingId ? String(raw.listing.listingId) : undefined,
  };
}

export interface StagedOffersPage {
  offers: StagedOffer[];
  complete: boolean;
  nextOffset?: number;
  warning?: string;
  // Inventory SKUs verified in this response; nextOffset addresses inventory records.
  scanned: number;
}
const STAGED_PAGE_SIZE = 20;
const STAGED_MAX_SKUS = 80;
const STAGED_MAX_INVENTORY_PAGES = 4;
const STAGED_FANOUT = 4;
const STAGED_BUDGET_MS = 60_000;

function pageTotal(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if ((typeof raw !== "number" && (typeof raw !== "string" || !/^\d+$/.test(raw))) ||
      !Number.isSafeInteger(Number(raw)) || Number(raw) < 0) throw new Error("Unreadable page total.");
  return Number(raw);
}

async function offersForInventorySku(accessToken: string, sku: string): Promise<StagedOffer[]> {
  const found = new Map<string,StagedOffer>();
  let offset = 0;
  // getOffers requires one SKU. Its pagination is independent of inventory pagination.
  for (let page = 0; page < 4; page++) {
    const r = await ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}&limit=25&offset=${offset}`);
    if (!r.ok) {
      if (offset === 0 && (r.status === 404 || errorIds(r).includes(25713))) return [];
      throw new Error("Could not verify this SKU's offers.");
    }
    const rows = r.json?.offers, total = pageTotal(r.json?.total);
    if (!Array.isArray(rows) || rows.length > 25 || rows.some((row:any) =>
        !row || typeof row.offerId !== "string" || !row.offerId.trim() || row.sku !== sku ||
        !["PUBLISHED","UNPUBLISHED"].includes(row.status)))
      throw new Error("Unreadable offers for an inventory SKU.");
    for (const row of rows) found.set(row.offerId,offerToStagedOffer(row));
    offset += rows.length;
    const more = (total !== undefined && offset < total) ||
      (typeof r.json?.next === "string" && Boolean(r.json.next.trim())) ||
      (total === undefined && rows.length === 25);
    if (!more) return [...found.values()];
    if (!rows.length) throw new Error("An offer page was empty while more offers were reported.");
  }
  throw new Error("Too many offers to verify for this SKU in one request.");
}

export async function listStagedOffers(accessToken: string, startOffset = 0): Promise<StagedOffersPage> {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0)
    throw new Error("Invalid staged-offer page offset.");
  return withDeadline(STAGED_BUDGET_MS, async () => {
    const deadline = Date.now() + STAGED_BUDGET_MS;
    const found = new Map<string, StagedOffer>();
    let offset = startOffset, scanned = 0;
    const result = (complete: boolean, warning?: string): StagedOffersPage => ({
      offers: [...found.values()].filter(offer => offer.status.toUpperCase() !== "PUBLISHED"),
      complete, scanned, ...(complete ? {} : {nextOffset:offset}), ...(warning ? {warning} : {}),
    });
    for (let page = 0; page < STAGED_MAX_INVENTORY_PAGES && scanned < STAGED_MAX_SKUS; page++) {
      if (Date.now() >= deadline - 100)
        return result(false,"Only part of your offers could be checked in this request. Load more to continue.");
      let r: EbayResp;
      try {
        // Enumerate seller inventory, then query the required SKU for each offer.
        // Never follow response.next with a bearer token on either endpoint.
        r = await ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/inventory_item?limit=${STAGED_PAGE_SIZE}&offset=${offset}`);
      } catch {
        if (!scanned) throw new Error("Could not load staged offers. Check the connection and retry.");
        return result(false,"A later page could not be loaded. Results shown are incomplete; load more to retry that page.");
      }
      if (!r.ok) {
        if (!scanned) throw new Error(publishErrorMessage("Could not load staged offers",r));
        return result(false,"A later page could not be loaded. Results shown are incomplete; load more to retry that page.");
      }
      const rows = r.json?.inventoryItems;
      let total: number | undefined;
      try { total = pageTotal(r.json?.total); }
      catch {
        if (!scanned) throw new Error("eBay returned unreadable inventory pagination. Retry before continuing.");
        return result(false,"A later page was unreadable. Results shown are incomplete; load more to retry that page.");
      }
      if (!Array.isArray(rows) || rows.length > STAGED_PAGE_SIZE ||
          rows.some((row:any) => !row || typeof row.sku !== "string" || !row.sku.trim() || row.sku.length > 50)) {
        if (!scanned) throw new Error("eBay returned an unreadable staged-offer inventory page. Retry before continuing.");
        return result(false,"A later page was unreadable. Results shown are incomplete; load more to retry that page.");
      }
      const nextOffset = offset + rows.length;
      if (!Number.isSafeInteger(nextOffset))
        return result(false,"The next offer page could not be determined safely. Refresh the list before continuing.");
      for (let index = 0; index < rows.length; index += STAGED_FANOUT) {
        if (Date.now() >= deadline - 100)
          return result(false,"Only part of your offers could be checked in this request. Load more to continue.");
        const batch = rows.slice(index,index + STAGED_FANOUT);
        const checked = await Promise.allSettled(batch.map((row:any) => offersForInventorySku(accessToken,row.sku)));
        // Commit only the contiguous successful prefix. A failed SKU and later
        // concurrent results are retried from this inventory offset, never skipped.
        for (const item of checked) {
          if (item.status === "rejected")
            return result(false,"Some SKU offers could not be verified. Results shown are incomplete; load more to retry the unfinished SKU.");
          for (const offer of item.value) found.set(offer.offerId,offer);
          offset++;scanned++;
        }
      }
      const more = (total !== undefined && nextOffset < total) ||
        (typeof r.json?.next === "string" && Boolean(r.json.next.trim())) ||
        (total === undefined && rows.length === STAGED_PAGE_SIZE);
      if (!more) return result(true);
      if (!rows.length)
        return result(false,"eBay returned an empty page while reporting more offers. Results are incomplete; load more to retry.");
    }
    return result(false,"More offers remain to be checked. Load more to continue.");
  });
}

export async function deleteStagedOffer(accessToken: string, offerId: string): Promise<PublishResult> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(offerId)) throw new Error("Invalid offer ID.");
  const url = `${EBAY_INV_BASE}/offer/${encodeURIComponent(offerId)}`;
  const initial = await ebayRequest(accessToken,"GET",url);
  if (!initial.ok || !initial.json?.sku) throw new Error("Could not verify this staged offer. Retry later.");
  const sku = String(initial.json.sku);
  return withSkuLock(sku,async () => {
    const offer = await ebayRequest(accessToken,"GET",url);
    if (!offer.ok || offer.json?.sku !== sku || offer.json?.status !== "UNPUBLISHED")
      throw new Error("Only a verified unpublished offer can be deleted from staged offers.");
    const r = await ebayRequest(accessToken,"DELETE",url);
    return r.ok ? {success:true,sku,offerId,draft:true} : {success:false,sku,offerId,error:publishErrorMessage("Could not delete staged offer",r)};
  });
}

export async function publishStagedOffer(accessToken: string, offerId: string): Promise<PublishResult> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(offerId)) throw new Error("Invalid offer ID.");
  const offer = await ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/offer/${encodeURIComponent(offerId)}`);
  if (!offer.ok || !offer.json?.sku) throw new Error("Could not verify this staged offer. Retry later.");
  return withSkuLock(String(offer.json.sku),() => withDeadline(240_000,() => publishVerifiedStagedOffer(accessToken,offerId)));
}
interface ReviewedPublishSnapshot { offer: Record<string,any>; inventory: Record<string,any> }
const canonical = (value: unknown): string => {
  const visit=(raw: any): any => Array.isArray(raw) ? raw.map(visit) : raw && typeof raw === "object"
    ? Object.fromEntries(Object.keys(raw).sort().map(key=>[key,visit(raw[key])])) : raw;
  return JSON.stringify(visit(value));
};
function aspectsSnapshot(aspects: any) {
  return aspects && typeof aspects === "object" && !Array.isArray(aspects)
    ? Object.fromEntries(Object.entries(aspects).map(([key,values])=>[key,Array.isArray(values) ? [...values].sort() : values])) : aspects;
}
function packageSnapshot(raw: any) {
  if (!raw || typeof raw !== "object") return raw;
  const numeric=(value: unknown) => typeof value === "string" || typeof value === "number" ? Number(value) : null;
  return {packageType:raw.packageType || "",weight:{value:numeric(raw.weight?.value),unit:raw.weight?.unit},
    dimensions:{length:numeric(raw.dimensions?.length),width:numeric(raw.dimensions?.width),height:numeric(raw.dimensions?.height),unit:raw.dimensions?.unit}};
}
function reviewedSnapshot(offer: any, inventory: any) {
  const product=inventory?.product;
  const ids=(value: any) => value === undefined ? [] : Array.isArray(value) ? [...value].sort() : value;
  // Compare the actual numeric amount; rounding could hide an unreviewed change.
  const price=Number(offer?.pricingSummary?.price?.value);
  return {sku:offer?.sku,marketplaceId:offer?.marketplaceId,format:offer?.format,
    categoryId:String(offer?.categoryId || ""),description:offer?.listingDescription,location:offer?.merchantLocationKey,
    price,currency:typeof offer?.pricingSummary?.price?.currency === "string" ? offer.pricingSummary.price.currency.toUpperCase() : offer?.pricingSummary?.price?.currency,
    policies:{fulfillment:offer?.listingPolicies?.fulfillmentPolicyId,payment:offer?.listingPolicies?.paymentPolicyId,returns:offer?.listingPolicies?.returnPolicyId},
    title:product?.title,inventoryDescription:product?.description,images:product?.imageUrls,
    aspects:aspectsSnapshot(product?.aspects),upc:ids(product?.upc),ean:ids(product?.ean),isbn:ids(product?.isbn),
    brand:product?.brand || "",mpn:product?.mpn || "",condition:inventory?.condition,conditionDescription:inventory?.conditionDescription || "",
    quantity:Number(inventory?.availability?.shipToLocationAvailability?.quantity),package:packageSnapshot(inventory?.packageWeightAndSize)};
}
function verifyReviewedSnapshot(expected: ReviewedPublishSnapshot,offer: any,inventory: any): void {
  if (canonical(reviewedSnapshot(expected.offer,expected.inventory)) !== canonical(reviewedSnapshot(offer,inventory)))
    throw new Error("The staged listing changed after review. Reload and review its price, condition, category, policies and photos before publishing.");
}
async function publishVerifiedStagedOffer(accessToken: string, offerId: string, expected?: ReviewedPublishSnapshot): Promise<PublishResult> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(offerId)) throw new Error("Invalid offer ID.");
  const url = `${EBAY_INV_BASE}/offer/${encodeURIComponent(offerId)}`;
  const current = await ebayRequest(accessToken,"GET",url);
  if (!current.ok || !current.json?.sku) throw new Error("Could not verify this staged offer. Retry later.");
  const sku = String(current.json.sku);
  if (current.json.status === "PUBLISHED" && current.json.listing?.listingId)
    return {success:true,sku,offerId,listingId:String(current.json.listing.listingId)};
  if (current.json.status !== "UNPUBLISHED")
    throw new Error("This offer's publication state is unconfirmed. Check it on eBay before retrying.");
  const categoryId = String(current.json.categoryId || "");
  if (!/^\d+$/.test(categoryId) || validListingPrice(current.json.pricingSummary?.price?.value) === null)
    throw new Error("The staged offer needs a category and valid price before publication.");
  const [inventory, meta, conditions, policies, location] = await Promise.all([
    ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`),
    categoryAspects(categoryId,true), acceptedConditionIds(categoryId,accessToken,true), fetchAccountPolicyOptions(accessToken),
    ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/location/${encodeURIComponent(String(current.json.merchantLocationKey || ""))}`),
  ]);
  if (!inventory.ok || !meta.length || !conditions.size || !location.ok || location.json?.merchantLocationStatus !== "ENABLED")
    throw new Error("Could not verify this staged offer's inventory, category or shipping origin. Retry later.");
  const product = inventory.json?.product;
  if (typeof product?.title !== "string" || !product.title.trim() || product.title.length > 80 ||
      typeof product.description !== "string" || !product.description.trim() ||
      product.description !== current.json.listingDescription)
    throw new Error("Review the staged title and description before publication.");
  const urls = sanitizeEbayImageUrls(product.imageUrls);
  if (!urls.length || urls.length !== product.imageUrls?.length)
    throw new Error("The staged offer has missing or invalid photos. Review it before publication.");
  if (![...conditions].some(id => CONDITION_ID_ENUM[id] === inventory.json?.condition))
    throw new Error("Review the staged condition before publication.");
  if (!product.aspects || typeof product.aspects !== "object" || Array.isArray(product.aspects) ||
      Object.values(product.aspects).some(v => !Array.isArray(v) || v.some(x => typeof x !== "string")))
    throw new Error("The staged item specifics could not be verified.");
  const issues = validateAspects(product.aspects,meta);
  if (issues.length) throw new Error(issues.join("; "));
  const selected = current.json.listingPolicies;
  if (!policies.fulfillmentPolicies.some(p => p.id === selected?.fulfillmentPolicyId) ||
      !policies.paymentPolicies.some(p => p.id === selected?.paymentPolicyId) ||
      !policies.returnPolicies.some(p => p.id === selected?.returnPolicyId))
    throw new Error("A staged business policy is missing or unavailable. Review it before publication.");
  if (expected) verifyReviewedSnapshot(expected,current.json,inventory.json);
  let response: EbayResp | undefined;
  try { response = await ebayRequest(accessToken,"POST",`${url}/publish`,{extraHeaders:CL}); } catch { /* reconcile */ }
  if (response?.ok && response.json?.listingId)
    return {success:true,sku,offerId,listingId:String(response.json.listingId)};
  let verified: EbayResp | undefined;
  try { verified = await ebayRequest(accessToken,"GET",url); } catch { /* report uncertainty */ }
  if (verified?.ok && verified.json?.status === "PUBLISHED" && verified.json?.listing?.listingId)
    return {success:true,sku,offerId,listingId:String(verified.json.listing.listingId)};
  return {success:false,sku,offerId,error:response && response.status < 500 && verified?.ok
    ? publishErrorMessage("Publish rejected; review the staged offer",response)
    : "The publish outcome is unconfirmed. Your draft is saved. Retry to check eBay before posting again."};
}

// EBAY_STRICT_QUALITY=1 turns quality warnings into publish failures: better a
// stopped listing than one that quietly published without searchable specifics.
function strictQualityMode(): boolean {
  return process.env.EBAY_STRICT_QUALITY === "1" || /^true$/i.test(process.env.EBAY_STRICT_QUALITY || "");
}

const CL = { "Content-Language": "en-US" };

// A published offer already exists for this SKU (e.g. the same bin code was
// reused for a second batch). Publishing again would silently overwrite the
// LIVE listing's photos/title with the new item's — so we refuse instead.
async function findPublishedOffer(
  accessToken: string,
  sku: string
): Promise<{ offerId: string; listingId: string } | null> {
  const r = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
  );
  if (!r.ok) {
    if (r.status === 404 || errorIds(r).includes(25713)) return null;
    throw new Error("Could not verify existing listings for this SKU. Retry before posting.");
  }
  if (!Array.isArray(r.json?.offers)) throw new Error("eBay returned an unreadable offer state. Retry before posting.");
  if (r.json.offers.some((o:any) => !o?.offerId || !["PUBLISHED","UNPUBLISHED"].includes(String(o.status))))
    throw new Error("eBay returned an unconfirmed offer state. Retry before posting.");
  for (const o of r.json?.offers ?? []) {
    if (String(o?.status || "").toUpperCase() === "PUBLISHED") {
      return {
        offerId: String(o.offerId || ""),
        listingId: String(o?.listing?.listingId || ""),
      };
    }
  }
  return null;
}

// Keep the legacy prefix plus every confirmed indexed upload. Missing photos
// must be retried explicitly; successful later photos are never uploaded again.
export class PhotoUploadError extends Error {
  constructor(message: string, public urls: string[], public receipts: { index: number; url: string }[] = []) { super(message); }
}

export async function uploadPhotos(
  accessToken: string,
  images: { mediaType: string; data: string }[],
  sku: string,
  nameOffset = 0,
  photoIndices?: number[],
): Promise<string[]> {
  const results: (string | undefined)[] = new Array(images.length);
  const failures: (Error | undefined)[] = new Array(images.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, images.length) }, async () => {
    while (cursor < images.length) {
      const i = cursor++;
      try { results[i] = await uploadMediaImage(accessToken, images[i].data,
        images[i].mediaType, `${sku}-${(photoIndices?.[i] ?? nameOffset + i) + 1}.jpg`); }
      catch (error) { failures[i] = error instanceof Error ? error : new Error("eBay photo upload failed."); }
    }
  }));
  const firstFailure = failures.findIndex(Boolean);
  if (firstFailure >= 0)
    throw new PhotoUploadError(failures[firstFailure]!.message, results.slice(0, firstFailure) as string[],
      results.flatMap((url, i) => url ? [{ index: photoIndices?.[i] ?? nameOffset + i, url }] : []));
  return results as string[];
}

const activeSkus = new Set<string>();

export async function prepareListing(accessToken: string, raw: ListingResult, images: {mediaType:string;data:string}[] = []) {
  const listing = cleanListingIdentifiers(raw);
  const suggested = await suggestLeafCategories(`${listing.category_hint || ""} ${listing.title || ""}`, 5);
  const bookCategory = preferredBookCategory(listing,EBAY_MARKETPLACE_ID);
  const categories = bookCategory ? [bookCategory,...suggested.filter(c=>c.id !== bookCategory.id)] : suggested;
  const catId = listing.category_id || categories[0]?.id;
  if (!catId || !/^\d+$/.test(catId)) throw new Error("eBay category suggestions are unavailable. Retry later.");
  const [meta, accepted] = await Promise.all([
    categoryAspects(catId, true), acceptedConditionIds(catId, accessToken, true),
  ]);
  if (!meta.length || !accepted.size) throw new Error("eBay category requirements are unavailable. Retry later.");
  const aspects = buildAspects(listing, String(listing.category || "other"), meta);
  canonicalizeAspectKeys(aspects, meta);
  // Prepare formatting for review, without inventing missing facts.
  for (const a of meta) {
    if (a.mode === "SELECTION_ONLY" && aspects[a.name]) {
      aspects[a.name] = aspects[a.name].map(v => matchAllowed(v, a.values) || v);
    }
  }
  // Keep the existing provider-aware enrichment, but show its output to the
  // seller before writes instead of adding facts inside publication.
  if (images.length) await fillRecommendedAspects(listing,aspects,meta,"review",images);
  enforceCardinality(aspects,meta);
  for (const a of meta) if (a.required && !aspects[a.name]) aspects[a.name] = [];
  const conditions = [...accepted].filter(id => CONDITION_ID_ENUM[id]).map(id => ({
    value: CONDITION_ID_ENUM[id], label: CONDITION_ID_ENUM[id].replace(/_/g, " "),
  }));
  // Only the first semantic mapping is allowed: no stepping down to another grade.
  const preferences = isApparelConditionPolicy(accepted) ? APPAREL_CONDITION_ID_PREFERENCES : GENERAL_CONDITION_ID_PREFERENCES;
  const preferredId = preferences[normalizeConditionInput(listing.condition)]?.[0];
  const proposed = listing.ebay_condition || (listing.condition && accepted.has(preferredId) ? CONDITION_ID_ENUM[preferredId] : "");
  const prepared: ListingResult = { ...listing, category_id: catId,
    category_name: categories.find(c => c.id === catId)?.path || listing.category_name || catId,
    ebay_condition: proposed,
    item_specifics: Object.fromEntries(Object.entries(aspects).map(([k,v]) => [k,v.join(" | ")])),
  };
  const issues = validateAspects(aspects, meta);
  if (!conditions.some(c => c.value === proposed)) issues.push("Choose a condition supported by this category.");
  const expiresAt = Date.now() + 23 * 60 * 60_000;
  return { listing: cleanListingIdentifiers(prepared), review: { categoryId: catId, expiresAt, signature: signReview(catId, expiresAt) },
    preparation: { categories, conditions, aspects: meta.map(a => ({ name:a.name,required:a.required,usage:a.usage,values:a.values,mode:a.mode })), issues } };
}

export async function publishListing(accessToken: string, setup: AccountSetup, input: PublishInput,
  options: { publish?: boolean } = {}): Promise<PublishResult> {
  validatePublishInput(input);
  const activeKey = input.sku;
  if (activeSkus.has(activeKey)) throw new Error("This SKU is already being saved. Wait for that attempt to finish.");
  activeSkus.add(activeKey);
  try {
    return await withPublishOperation(input, options.publish !== false, () =>
      withDeadline(240_000, () => publishReviewedListing(accessToken, setup, input, options.publish !== false)));
  } finally { activeSkus.delete(activeKey); }
}

async function publishReviewedListing(accessToken: string, setup: AccountSetup, input: PublishInput,
  shouldPublish: boolean): Promise<PublishResult> {
  const { sku, listing } = input;
  const catId = listing.category_id!;
  if (!input.review || input.review.categoryId !== catId ||
      !verifyReview(catId, input.review.expiresAt, input.review.signature)) {
    throw new Error("Prepare this category for review before saving to eBay.");
  }
  const photoUrls = sanitizeEbayImageUrls(input.imageUrls);
  if (photoUrls.length !== input.expectedPhotoCount || photoUrls.length !== input.imageUrls?.length)
    throw new Error("Every selected photo must upload before saving to eBay. Retry the failed uploads.");
  const [meta, accepted, policies] = await Promise.all([
    categoryAspects(catId, true), acceptedConditionIds(catId, accessToken, true), fetchAccountPolicyOptions(accessToken),
  ]);
  if (!meta.length || !accepted.size) throw new Error("eBay category requirements are unavailable. Retry later.");
  const condition = listing.ebay_condition;
  if (![...accepted].some(id => CONDITION_ID_ENUM[id] === condition))
    throw new Error("Choose a condition supported by this category.");
  const aspects = parseReviewedAspects(listing.item_specifics);
  const issues = validateAspects(aspects, meta);
  if (issues.length) throw new Error(issues.join("; "));
  const selected = {
    fulfillmentPolicyId: listing.fulfillment_policy_id || setup.fulfillmentPolicyId,
    paymentPolicyId: listing.payment_policy_id || setup.paymentPolicyId,
    returnPolicyId: listing.return_policy_id || setup.returnPolicyId,
  };
  if (!policies.fulfillmentPolicies.some(p => p.id === selected.fulfillmentPolicyId) ||
      !policies.paymentPolicies.some(p => p.id === selected.paymentPolicyId) ||
      !policies.returnPolicies.some(p => p.id === selected.returnPolicyId))
    throw new Error("A selected business policy is missing or unavailable. Reload policies and select it again.");
  if (!setup.locationKey) throw new Error("A verified shipping origin is required.");
  const existing = await findPublishedOffer(accessToken, sku);
  if (existing?.offerId === input.reconcileOfferId && existing?.listingId)
    return {success:true,sku,...existing};
  if (existing) return { success:false,sku,alreadyListed:true,...existing,
    error:"This SKU is already live. Open the existing listing before posting again." };
  const inventoryUrl = `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`;
  const prior = await ebayRequest(accessToken,"GET",inventoryUrl);
  if (!prior.ok && prior.status !== 404 && !errorIds(prior).includes(25713))
    throw new Error("Could not verify the inventory SKU before writing. Retry later.");
  if (prior.ok && (prior.json?.product?.title !== listing.title || prior.json?.product?.description !== listing.description ||
      JSON.stringify(prior.json?.product?.imageUrls) !== JSON.stringify(photoUrls)) && !await ownsInventory(input,prior.json?.product))
    throw new Error("This SKU contains a different draft. Use a unique SKU to preserve the existing item.");
  const identifiers = extractProductIdentifiers(listing), brand = realBrand(listing);
  const inventoryItem = {
    product: { title:listing.title, description:listing.description, aspects,imageUrls:photoUrls,
      ...(identifiers.upc ? {upc:[identifiers.upc]} : {}), ...(identifiers.ean ? {ean:[identifiers.ean]} : {}),
      ...(identifiers.isbn ? {isbn:[identifiers.isbn]} : {}), ...(identifiers.mpn && brand ? {brand,mpn:identifiers.mpn} : {}) },
    condition, conditionDescription:listing.condition_notes || "",
    availability:{shipToLocationAvailability:{quantity:1}},
    packageWeightAndSize:packageWeightAndSizeForListing(String(listing.category || "other"),listing),
  };
  // Recheck state immediately before writes; never change reviewed facts to recover.
  const offers = await ebayRequest(accessToken,"GET",`${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`);
  if (!offers.ok && offers.status !== 404 && !errorIds(offers).includes(25713))
    throw new Error("Could not confirm existing offers. Retry before creating one.");
  if (offers.ok && !Array.isArray(offers.json?.offers)) throw new Error("eBay returned an unreadable offer state.");
  const rows = offers.json?.offers || [];
  if (rows.some((o:any) => !o?.offerId || !["PUBLISHED","UNPUBLISHED"].includes(String(o.status))))
    throw new Error("eBay returned an unconfirmed offer state. Retry before writing.");
  if (rows.some((o:any) => o.status === "PUBLISHED")) throw new Error("This SKU is already live. Reload before posting again.");
  if (rows.length > 1) throw new Error("Multiple offers use this SKU. Resolve them in eBay before saving.");
  if (rows.length && rows[0].format !== "FIXED_PRICE") throw new Error("This SKU has a different offer format. Use a unique SKU.");
  const written = await withTransientRetry(() => ebayRequest(accessToken,"PUT",inventoryUrl,{body:inventoryItem,extraHeaders:CL}),"inventory item",sku);
  if (!written.ok) return {success:false,sku,error:publishErrorMessage("Inventory rejected; review the listing",written)};
  await recordInventory(input,inventoryItem.product);
  const offerBody = { sku,marketplaceId:EBAY_MARKETPLACE_ID,format:"FIXED_PRICE",listingDescription:listing.description,
    pricingSummary:{price:{value:validListingPrice(listing.suggested_price)!.toFixed(2),currency:EBAY_CURRENCY}},
    quantityLimitPerBuyer:1,categoryId:catId,merchantLocationKey:setup.locationKey,listingPolicies:selected,
    includeCatalogProductDetails:false };
  let offerId = rows[0]?.offerId ? String(rows[0].offerId) : "";
  // Non-idempotent create/publish calls are made once, then reconciled on eBay.
  let offerResp: EbayResp;
  try {
    offerResp = offerId
      ? await ebayRequest(accessToken,"PUT",`${EBAY_INV_BASE}/offer/${encodeURIComponent(offerId)}`,{body:updateOfferBody(offerBody),extraHeaders:CL})
      : await ebayRequest(accessToken,"POST",`${EBAY_INV_BASE}/offer`,{body:offerBody,extraHeaders:CL});
  } catch { throw new Error("The offer response was interrupted. Retry to check the saved offer before creating another."); }
  if (!offerResp.ok) return {success:false,sku,offerId,error:publishErrorMessage("Offer rejected; review the listing",offerResp)};
  offerId = offerId || String(offerResp.json?.offerId || "");
  if (!offerId) throw new Error("eBay did not return an offer ID. Retry to reconcile the saved draft.");
  if (!shouldPublish) return {success:true,sku,offerId,draft:true};
  await recordPendingPublish(input,offerId);
  return publishVerifiedStagedOffer(accessToken,offerId,{offer:offerBody,inventory:inventoryItem});
}
