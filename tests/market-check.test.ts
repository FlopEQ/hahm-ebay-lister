import { describe, expect, it } from "vitest";
import { applyMarketCheck } from "@/lib/market-check";
import type { CompsSummary, ItemGroup, ListingResult } from "@/lib/types";
const analyzed: ListingResult = { title: "Reviewed book", description: "Seller description", suggested_price: 10, ebay_condition: "USED_GOOD" };
const comps: CompsSummary = { ok: true, query: "ISBN", source: "identifier", identifierType: "ISBN", count: 4,
  median: 18, listPrice: 20, confidence: 0.9, basis: "Identifier match" };
function group(patch: Partial<ItemGroup> = {}): ItemGroup {
  return { id: "item-1", sku: "BIN-1", name: "Book", photoIds: [], status: "done", postStatus: "idle",
    listing: { ...analyzed }, ...patch };
}
describe("late market-price comparisons", () => {
  it("updates a matching untouched AI price before any preparation and retains item condition", () => {
    const original = group();
    const result = applyMarketCheck(original, analyzed, comps);
    expect(result.listing).toEqual({ ...analyzed, suggested_price: 20 });
    expect(result.comps).toBe(comps);
    expect(original.listing?.suggested_price).toBe(10);
    expect(applyMarketCheck(group(), analyzed, { ...comps, listPrice: undefined }).listing?.suggested_price).toBe(18);
  });
  it.each(["drafting", "drafted", "posting", "posted", "error"] as const)(
    "keeps a late comparison advisory when an item is %s", postStatus => {
      const original = group({ postStatus });
      const result = applyMarketCheck(original, analyzed, comps);
      expect(result.listing).toBe(original.listing);
      expect(result.comps).toBe(comps);
    },
  );
  it.each([
    { ebayReview: { categoryId: "267", expiresAt: Date.now() + 60_000, signature: "review" } },
    { ebayPreparation: { categories: [], conditions: [], aspects: [], issues: [] } },
    { offerId: "staged-1" }, { listingId: "live-1" },
  ] as Partial<ItemGroup>[])("does not change a prepared or saved item (%j)", patch => {
    const original = group(patch);
    const result = applyMarketCheck(original, analyzed, comps);
    expect(result.listing).toBe(original.listing);
    expect(result.comps).toBe(comps);
  });
  it("does not change a user-edited price, newer listing, or item frozen by an in-flight save", () => {
    for (const patch of [{ suggested_price: 15 }, { title: "New title" }, { description: "New description" }]) {
      const original = group({ listing: { ...analyzed, ...patch } });
      expect(applyMarketCheck(original, analyzed, comps).listing).toBe(original.listing);
    }
    const original = group();
    expect(applyMarketCheck(original, analyzed, comps, true).listing).toBe(original.listing);
    expect(applyMarketCheck(group({ status: "writing" }), analyzed, comps).listing?.suggested_price).toBe(10);
  });
  it.each([
    { source: "text" }, { count: 1 }, { confidence: 0.09 },
    { listPrice: 0 }, { listPrice: -1 }, { listPrice: NaN }, { listPrice: Infinity },
  ] as Partial<CompsSummary>[])("rejects weak or invalid automatic prices (%j)", patch => {
    expect(applyMarketCheck(group(), analyzed, { ...comps, ...patch }).listing?.suggested_price).toBe(10);
  });
});
