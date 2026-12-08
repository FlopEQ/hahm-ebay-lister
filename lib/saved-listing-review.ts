import type { ItemGroup } from "./types";
import { normalizeListingForReview } from "./listing-shape";
import { cleanListingIdentifiers } from "./listingCleanup";

/** Repair legacy rendering shapes before the bulk table and validation see them. */
export function normalizeSavedGroupListings(groups: ItemGroup[]): ItemGroup[] {
  return groups.map(group => {
    if (!group.listing) return group;
    const reviewed=normalizeListingForReview(group.listing);
    return {...group,listing:group.postStatus === "posted" ? reviewed.listing : cleanListingIdentifiers(reviewed.listing),postWarnings:[...new Set([
      ...(Array.isArray(group.postWarnings) ? group.postWarnings : []),
      ...reviewed.issues.map(field => `Saved ${field} needed repair. Verify it before saving to eBay.`),
    ])]};
  });
}
