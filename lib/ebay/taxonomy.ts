import { boundedFetch } from "@/lib/network";
import { metadataHttpFailure, metadataUnavailable, readMetadata } from "./metadata-request";
// eBay Taxonomy API: resolve the correct LEAF category and its REQUIRED item
// specifics (aspects) with valid values — instead of guessing from a static map.
//
// This fixes the two publish failure modes:
//   • 25005 "not a leaf category" — the static map held parent categories
//     (e.g. womens_shoes → 3034 "Women's Shoes"); eBay only accepts leaves.
//   • 25002 "<aspect> is missing" — required specifics vary per leaf category
//     and SELECTION_ONLY aspects only accept values from eBay's own list
//     (e.g. Department must be "Unisex Adults", never "Unisex Adult").
//
// These endpoints are read-only, app-level data. We authenticate with a
// client-credentials app token (minted + cached here), independent of the
// seller's user token — so this never needs a re-auth or a new user scope.

import {
  EBAY_TAX_BASE,
  EBAY_META_BASE,
  EBAY_MARKETPLACE_ID,
  EBAY_CATEGORY_TREE_ID,
  EBAY_TOKEN_URL,
  basicAuthHeader,
  getEbayCreds,
} from "./config";

export type AspectMode = "FREE_TEXT" | "SELECTION_ONLY";
export type AspectUsage = "REQUIRED" | "RECOMMENDED" | "OPTIONAL";
export type AspectCardinality = "SINGLE" | "MULTI";

export interface AspectMeta {
  name: string;
  required: boolean;
  usage: AspectUsage;
  mode: AspectMode;
  // eBay allows one value or several for this aspect. Flattening a MULTI aspect
  // ("Cotton/Polyester") to its first value loses searchable data.
  cardinality: AspectCardinality;
  maxLength?: number;
  // eBay validates value FORMAT at publish time for typed aspects — a prose
  // value in a NUMBER aspect ("Fabric Weight" = "Heavyweight") hard-fails the
  // publish with 25002 ("Fabric weight must be greater than 0").
  dataType?: string; // e.g. "STRING" | "NUMBER" | "DATE"
  format?: string; // e.g. "int32" | "double"
  constraints?: Record<string, { name: string; values: string[] }[]>;
  values: string[]; // eBay's allowed/suggested values (full list for SELECTION_ONLY)
}

export interface CategorySuggestion {
  id: string;
  name: string;
  path: string;
}

// ── App token (client-credentials), cached in the warm lambda ────────────────

let cachedToken: { token: string; expiresAt: number } | null = null;

// Exported for other read-only eBay APIs that accept the same client-credentials
// scope (e.g. Browse-API comp searches).
export async function appToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 60_000)
    return cachedToken.token;
  const creds = getEbayCreds();
  let resp: Response;
  try { resp = await boundedFetch(EBAY_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuthHeader(creds),
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "https://api.ebay.com/oauth/api_scope",
    }).toString(),
    redirect: "error",
  }); } catch { metadataUnavailable("eBay application authorization", "Could not connect to eBay's token service. Check the server's internet connection and retry."); }
  const data = await resp.json().catch(() => null) as {
    access_token: string;
    expires_in: number;
  } | null;
  if (!resp.ok) metadataHttpFailure(resp,data,"eBay application authorization",[basicAuthHeader(creds)]);
  if (!data || typeof data.access_token !== "string" || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0)
    metadataUnavailable("eBay application authorization", "eBay did not return a valid application token. Check the server's Production eBay credentials.");
  cachedToken = {
    token: data.access_token,
    expiresAt: now + data.expires_in * 1000,
  };
  return data.access_token;
}

async function taxGet(path: string, context = "eBay category suggestions"): Promise<any> {
  const token = await appToken();
  return readMetadata(
    `${EBAY_TAX_BASE}/category_tree/${EBAY_CATEGORY_TREE_ID}/${path}`,
    token, context, async () => {
      if (cachedToken?.token === token) cachedToken = null;
      return appToken();
    },
  );
}

// ── Public API ───────────────────────────────────────────────────────────────

// Resolve the best LEAF categories for a free-text query (title + hint), best
// match first. eBay only suggests leaf categories, so every hit is publish-safe.
// The runners-up double as *relevant* fallbacks if eBay rejects the first pick —
// far better than the old static list of unrelated collectible categories.
export async function suggestLeafCategories(
  query: string,
  limit = 3,
): Promise<CategorySuggestion[]> {
  const q = (query || "").trim().slice(0, 350);
  if (!q) return [];
  try {
    const data = await taxGet(
      `get_category_suggestions?q=${encodeURIComponent(q)}`,
    );
    const out: CategorySuggestion[] = [];
    for (const s of data?.categorySuggestions ?? []) {
      const id = s?.category?.categoryId;
      if (!id) continue;
      out.push({
        id: String(id),
        name: String(s?.category?.categoryName ?? ""),
        path: [...(s.categoryTreeNodeAncestors ?? [])]
          .reverse()
          .map((a: any) =>
            String(a.categoryName ?? a.category?.categoryName ?? ""),
          )
          .concat(String(s.category.categoryName ?? ""))
          .filter(Boolean)
          .join(" > "),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function suggestLeafCategory(
  query: string,
): Promise<string | null> {
  const suggestions = await suggestLeafCategories(query, 1);
  return suggestions[0]?.id ?? null;
}

const aspectCache = new Map<string, { value: AspectMeta[]; expires: number }>();

// Required + optional aspects for a leaf category, with eBay's allowed values.
export async function categoryAspects(
  categoryId: string,
  fresh = false,
): Promise<AspectMeta[]> {
  if (!categoryId) return [];
  const cached = aspectCache.get(categoryId);
  if (!fresh && cached && cached.expires > Date.now()) return cached.value;
  {
    const data = await taxGet(
      `get_item_aspects_for_category?category_id=${encodeURIComponent(categoryId)}`,
      `eBay item specifics for category ${categoryId} (tree ${EBAY_CATEGORY_TREE_ID}, ${EBAY_MARKETPLACE_ID})`,
    );
    if (!Array.isArray(data.aspects) || !data.aspects.length)
      metadataUnavailable(`eBay item specifics for category ${categoryId}`, "No verifiable item specifics were returned. Check that this is a leaf category in the configured marketplace.");
    const out: AspectMeta[] = [];
    for (const a of data?.aspects ?? []) {
      if (!a || typeof a !== "object" || (a.aspectValues !== undefined && !Array.isArray(a.aspectValues)))
        metadataUnavailable(`eBay item specifics for category ${categoryId}`, "eBay returned malformed item specifics. Retry preparation; no requirements were assumed.");
      const con = a?.aspectConstraint ?? {};
      const name = String(a?.localizedAspectName ?? "").trim();
      if (!name) continue;
      const required = Boolean(con?.aspectRequired);
      const maxLen = Number(con?.aspectMaxLength);
      out.push({
        name,
        required,
        usage: required
          ? "REQUIRED"
          : con?.aspectUsage === "RECOMMENDED"
            ? "RECOMMENDED"
            : "OPTIONAL",
        mode:
          con?.aspectMode === "SELECTION_ONLY" ? "SELECTION_ONLY" : "FREE_TEXT",
        cardinality:
          con?.itemToAspectCardinality === "MULTI" ? "MULTI" : "SINGLE",
        maxLength: Number.isFinite(maxLen) && maxLen > 0 ? maxLen : undefined,
        dataType: con?.aspectDataType ? String(con.aspectDataType) : undefined,
        format: con?.aspectFormat ? String(con.aspectFormat) : undefined,
        constraints: Object.fromEntries(
          (a?.aspectValues ?? [])
            .filter((v: any) => v.valueConstraints?.length)
            .map((v: any) => [
              v.localizedValue,
              v.valueConstraints.map((d: any) => ({
                name: d.applicableForLocalizedAspectName,
                values: d.applicableForLocalizedAspectValues ?? [],
              })),
            ]),
        ),
        values: (a?.aspectValues ?? [])
          .map((v: any) => String(v?.localizedValue ?? "").trim())
          .filter(Boolean),
      });
    }
    if (!out.length)
      metadataUnavailable(`eBay item specifics for category ${categoryId}`, "eBay returned no named item specifics. Retry preparation; no requirements were assumed.");
    if (out.length) {
      if (aspectCache.size > 500) aspectCache.clear();
      aspectCache.set(categoryId, {
        value: out,
        expires: Date.now() + 3600_000,
      });
    }
    return out;
  }
}

const condCache = new Map<string, { value: Set<number>; expires: number }>();

// Numeric condition IDs eBay accepts for a leaf category (Sell Metadata API).
// Lets us pick a condition the category actually allows — fashion leaves reject
// the classic USED_VERY_GOOD/GOOD/ACCEPTABLE ids (4000/5000/6000), accepting
// only New variants plus 2990/3000/3010, which is the source of error 25021.
//
// Prefer the seller's user token when the caller has one: the client-credentials
// app token can be rejected by the Metadata API (scope), and a silent failure
// here is what made every apparel item publish as generic id 3000 — which eBay
// displays as "Pre-owned – Good" in clothing categories regardless of the item's
// real grade.
export async function acceptedConditionIds(
  categoryId: string,
  userToken?: string,
  fresh = false,
): Promise<Set<number>> {
  if (!categoryId) return new Set();
  const cached = condCache.get(categoryId);
  if (!fresh && cached && cached.expires > Date.now()) return cached.value;
  {
    const token = userToken || (await appToken());
    const url =
      `${EBAY_META_BASE}/marketplace/${EBAY_MARKETPLACE_ID}` +
      `/get_item_condition_policies?filter=categoryIds:%7B${encodeURIComponent(categoryId)}%7D`;
    const context = `eBay condition policies for category ${categoryId} (${EBAY_MARKETPLACE_ID})`;
    const data = await readMetadata(url,token,context);
    if (!Array.isArray(data.itemConditionPolicies))
      metadataUnavailable(context,"eBay returned unreadable condition policies. No condition was assumed; retry preparation.");
    const matching = data.itemConditionPolicies.filter((policy: any) => String(policy?.categoryId) === categoryId);
    if (data.itemConditionPolicies.length && !matching.length)
      metadataUnavailable(context,"eBay returned policies for a different category. Retry preparation; no condition was assumed.");
    const ids = new Set<number>();
    for (const p of matching) {
      if (!p || !Array.isArray(p.itemConditions))
        metadataUnavailable(context,"eBay returned malformed condition policies. Retry preparation; no condition was assumed.");
      for (const c of p.itemConditions) {
        const n = Number(c?.conditionId);
        if (Number.isSafeInteger(n) && n > 0) ids.add(n);
      }
    }
    if (!ids.size) {
      const guidance = EBAY_MARKETPLACE_ID === "EBAY_US" && categoryId === "29223"
        ? "Antiquarian & Collectible Books returned no condition grades for this listing workflow. For an ordinary book, use Books (261186) and prepare again. No condition was guessed."
        : "No supported condition IDs were returned. Select an appropriate category with supported condition grades and prepare again. No condition was guessed.";
      metadataUnavailable(context,guidance);
    }
    if (ids.size) {
      if (condCache.size > 500) condCache.clear();
      condCache.set(categoryId, { value: ids, expires: Date.now() + 3600_000 });
    }
    return ids;
  }
}
