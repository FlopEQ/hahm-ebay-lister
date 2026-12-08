import { describe, expect, it } from "vitest";
import {preferredBookCategory,US_BOOK_CATEGORY} from "@/lib/book-category";

describe("ordinary book category preference",()=>{
  it("uses the actual US Books leaf rather than the parent or collectible subject category",()=>{
    expect(preferredBookCategory({category:"book"},"EBAY_US")).toEqual({id:"261186",name:"Books",path:"Books & Magazines > Books"});
    expect(US_BOOK_CATEGORY.id).not.toBe("267");expect(US_BOOK_CATEGORY.id).not.toBe("29223");
  });
  it("does not apply the US preference to other marketplaces or other item types",()=>{
    expect(preferredBookCategory({category:"book"},"EBAY_GB")).toBeUndefined();
    expect(preferredBookCategory({category:"book"},undefined)).toBeUndefined();
    expect(preferredBookCategory({category:"collectible"},"EBAY_US")).toBeUndefined();
  });
});
