import type { ListingResult } from "./types";

// Ordinary books belong in the Books leaf, not the Books & Magazines parent
// or a collectible category inferred from words in the book's subject/title.
export const US_BOOK_CATEGORY = { id:"261186", name:"Books", path:"Books & Magazines > Books" };

export function preferredBookCategory(listing: Pick<ListingResult,"category">, marketplaceId?: string) {
  return marketplaceId === "EBAY_US" && listing.category === "book" ? US_BOOK_CATEGORY : undefined;
}

export function standardBookCategoryPatch(): Partial<ListingResult> {
  return {category_id:US_BOOK_CATEGORY.id,category_name:US_BOOK_CATEGORY.path,ebay_condition:undefined};
}
