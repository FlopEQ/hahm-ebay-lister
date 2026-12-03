import type { ListingResult } from "./types";

const TEXT_FIELDS = ["title", "description", "category", "category_hint", "category_id", "category_name",
  "ebay_condition", "brand", "item_type", "size", "material", "condition", "condition_notes",
  "measurements", "item_profile", "fulfillment_policy_id", "payment_policy_id", "return_policy_id"] as const;
const NUMBER_FIELDS = ["suggested_price", "package_weight_oz", "package_length_in", "package_width_in", "package_height_in"] as const;
const LIST_FIELDS = ["seo_keywords", "key_features"] as const;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown): value is string | number | boolean => typeof value === "string" || typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

export class ListingShapeError extends Error {
  constructor(field = "listing") {
    super(`The AI returned an invalid ${field} value. Review this item or rewrite it when ready; no automatic retry was made.`);
    this.name = "ListingShapeError";
  }
}

/** TypeScript casts do not validate model output. Reject malformed fields before cleanup or rendering. */
export function validateModelListing(raw: unknown): ListingResult {
  if (!record(raw)) throw new ListingShapeError();
  for (const key of ["title", "description"] as const)
    if (typeof raw[key] !== "string" || !raw[key].trim()) throw new ListingShapeError(key);
  const result: Record<string, unknown> = {};
  for (const key of TEXT_FIELDS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new ListingShapeError(key);
    result[key] = value;
  }
  for (const key of NUMBER_FIELDS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "number" && !Number.isFinite(value)) ||
      (typeof value === "string" && value.trim() && !Number.isFinite(Number(value)))) throw new ListingShapeError(key);
    result[key] = value;
  }
  for (const key of LIST_FIELDS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) throw new ListingShapeError(key);
    result[key] = [...value];
  }
  if (raw.color !== undefined && raw.color !== null) {
    if (typeof raw.color !== "string" && (!Array.isArray(raw.color) || raw.color.some(entry => typeof entry !== "string")))
      throw new ListingShapeError("color");
    result.color = raw.color;
  }
  if (raw.item_specifics !== undefined && raw.item_specifics !== null) {
    if (!record(raw.item_specifics) || Object.values(raw.item_specifics).some(value => typeof value !== "string"))
      throw new ListingShapeError("item specifics");
    result.item_specifics = {...raw.item_specifics};
  }
  return result as unknown as ListingResult;
}

/** Keep legacy scalar text editable; never render an object as a claimed product fact. */
export function normalizeListingForReview(raw: unknown): { listing: ListingResult; issues: string[] } {
  const source = record(raw) ? raw : {};
  const result: Record<string, unknown> = {title:"",description:""};
  const issues: string[] = record(raw) ? [] : ["listing"];
  for (const key of TEXT_FIELDS) {
    const value=source[key];
    if (value === undefined) continue;
    if (typeof value !== "string") issues.push(key);
    result[key] = scalar(value) ? String(value) : "";
  }
  for (const key of NUMBER_FIELDS) {
    const value=source[key];
    if (value === undefined) continue;
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) result[key]=value;
    else issues.push(key);
  }
  for (const key of LIST_FIELDS) {
    const value=source[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) issues.push(key);
    result[key] = (Array.isArray(value) ? value : [value]).filter(scalar).map(String);
  }
  if (source.color !== undefined) {
    const value=source.color;
    if (typeof value === "string") result.color=value;
    else if (Array.isArray(value)) {
      if (value.some(entry=>typeof entry!=="string")) issues.push("color");
      result.color=value.filter(scalar).map(String);
    } else { issues.push("color"); result.color=scalar(value) ? String(value) : ""; }
  }
  if (source.item_specifics !== undefined) {
    if (!record(source.item_specifics)) { issues.push("item specifics"); result.item_specifics={}; }
    else result.item_specifics=Object.fromEntries(Object.entries(source.item_specifics).map(([key,value])=>{
      if (typeof value!=="string") issues.push(`item specifics: ${key}`);
      return [key,scalar(value) ? String(value) : ""];
    }));
  }
  return {listing:result as unknown as ListingResult,issues};
}
