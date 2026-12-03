import type { CompsSummary, ItemGroup, ListingResult } from "./types";

/** Late comparisons remain advisory after preparation or any eBay save begins. */
export function applyMarketCheck(group: ItemGroup, analyzed: ListingResult,
  comps: CompsSummary, frozen = false): ItemGroup {
  const compPrice = comps.listPrice ?? comps.median;
  const canUpdate = !frozen && !group.ebayReview && !group.ebayPreparation &&
    !group.offerId && !group.listingId && (!group.postStatus || group.postStatus === "idle") &&
    group.status === "done" && group.listing?.title === analyzed.title &&
    group.listing?.description === analyzed.description &&
    String(group.listing?.suggested_price ?? "") === String(analyzed.suggested_price ?? "") &&
    comps.source === "identifier" && comps.count >= 2 && comps.confidence >= 0.1 &&
    compPrice !== undefined && Number.isFinite(compPrice) && compPrice > 0;
  return {...group,comps,listing:canUpdate && group.listing ? {...group.listing,suggested_price:compPrice} : group.listing};
}
