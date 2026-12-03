import { describe, expect, it } from "vitest";
import { ListingShapeError, normalizeListingForReview, validateModelListing } from "@/lib/listing-shape";
const listing={title:"Book",description:"A reviewed book",condition:"GOOD",suggested_price:10,item_specifics:{Author:"Ada"}};
describe("model listing runtime validation",()=>{
  it("preserves reviewed condition, identifiers, and zero-price manual pricing",()=>{
    const source={...listing,suggested_price:0,item_specifics:{ISBN:"080442957X"}};
    expect(validateModelListing(source)).toEqual(source);
  });
  it.each([null,[],"Book",{...listing,title:123},{...listing,description:{}},
    {...listing,item_specifics:{Author:123}},{...listing,item_specifics:{Author:["Ada"]}},
    {...listing,item_specifics:[]},{...listing,seo_keywords:"book"},{...listing,key_features:[{}]},
    {...listing,color:["blue",2]},{...listing,size:3},{...listing,suggested_price:{}},
    {...listing,suggested_price:"unknown"}])("rejects unsupported listing shapes %#",raw=>{
      expect(()=>validateModelListing(raw)).toThrow(ListingShapeError);
  });
  it("treats optional null fields as absent instead of adding guessed facts",()=>{
    expect(validateModelListing({...listing,size:null,key_features:null})).toEqual(listing);
  });
});
describe("legacy listing review normalization",()=>{
  it("retains safe scalar text and flags unreadable fields without changing source",()=>{
    const source={...listing,title:123,size:7,item_specifics:{Author:123,Edition:true,Unknown:null,Nested:{value:"hidden"}},
      seo_keywords:"book",color:["blue",5,{}],suggested_price:{amount:10}};
    const {listing:review,issues}=normalizeListingForReview(source);
    expect(review).toMatchObject({title:"123",size:"7",condition:"GOOD",
      item_specifics:{Author:"123",Edition:"true",Unknown:"",Nested:""},seo_keywords:["book"],color:["blue","5"]});
    expect(review.suggested_price).toBeUndefined();
    expect(issues).toContain("item specifics: Author");expect(issues).toContain("suggested_price");
    expect(source.item_specifics.Author).toBe(123);
  });
  it("leaves valid listing values intact",()=>{
    expect(normalizeListingForReview(listing)).toEqual({listing,issues:[]});
  });
});
