import { describe,expect,it } from "vitest";
import { normalizeSavedGroupListings } from "@/lib/saved-listing-review";
import { validateListing } from "@/lib/listingValidation";
import type { ItemGroup } from "@/lib/types";

const group = (): ItemGroup => ({id:"book",sku:"BOOK-1",name:"Book",photoIds:[],status:"done",
  listing:{title:"Book",description:"Description",ebay_condition:"USED_GOOD",suggested_price:10,item_specifics:{ISBN:"080442957X"}}});
describe("legacy listing review and ISBN warnings",()=>{
  it("repairs values before validation and preserves explicit condition with a visible warning",()=>{
    const original=group();
    (original.listing!.item_specifics as Record<string,unknown>).Author=123;
    const [reviewed]=normalizeSavedGroupListings([original]);
    expect(reviewed.listing!.item_specifics!.Author).toBe("123");
    expect(reviewed.listing!.ebay_condition).toBe("USED_GOOD");
    expect(reviewed.postWarnings?.join(" ")).toContain("item specifics: Author needed repair");
    expect(original.listing!.item_specifics!.Author).toBe(123);
    expect(()=>validateListing(reviewed,{ebayConnected:false,ebayPolicies:null})).not.toThrow();
  });
  it.each(["080442957X","0-8044-2957-X","ISBN: 080442957X","Does not apply",""])("does not flag valid or absent ISBN %s",isbn=>{
    const item=group();item.listing!.item_specifics!.ISBN=isbn;
    expect(validateListing(item,{ebayConnected:false,ebayPolicies:null}).warnings.some(w=>w.message.startsWith("ISBN is invalid"))).toBe(false);
  });
  it("warns about an invalid ISBN without deleting the seller's text",()=>{
    const item=group();item.listing!.item_specifics!.ISBN="080442957";
    expect(validateListing(item,{ebayConnected:false,ebayPolicies:null}).warnings.some(w=>w.message.startsWith("ISBN is invalid"))).toBe(true);
    expect(item.listing!.item_specifics!.ISBN).toBe("080442957");
  });
  it("cleans existing unposted batches while keeping the reviewed condition and invalid-ISBN warning",()=>{
    const original=group();original.listing!.item_specifics!.ISBN="0-87069-569-9";
    original.listing!.description="ISBN: 0 87069 569 9";
    const [reviewed]=normalizeSavedGroupListings([original]);
    expect(reviewed.listing).toMatchObject({description:"ISBN: 0870695699",ebay_condition:"USED_GOOD",item_specifics:{ISBN:"0870695699"}});
    expect(validateListing(reviewed,{ebayConnected:false,ebayPolicies:null}).warnings.some(w=>w.message.startsWith("ISBN is invalid"))).toBe(true);
    expect(original.listing!.item_specifics!.ISBN).toBe("0-87069-569-9");
  });
});
