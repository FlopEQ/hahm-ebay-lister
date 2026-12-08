import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {readFileSync} from "node:fs";
import path from "node:path";
import ts from "typescript";
import {describe,expect,it} from "vitest";
import {nextGroupSku,listingSize,listingConditionControl,listingConditionPatch,applyConfirmedStagedResult,confirmStagedResult} from "@/lib/listing-workflow";
import {validateListing} from "@/lib/listingValidation";
import type {EbayPolicyOptions,ItemGroup} from "@/lib/types";
const policies:EbayPolicyOptions={fulfillmentPolicies:[],paymentPolicies:[],returnPolicies:[],defaults:{fulfillmentPolicyId:"ful",paymentPolicyId:"pay",returnPolicyId:"ret"}};
const group=():ItemGroup=>({id:"g",sku:"BOOK-1",name:"Book",status:"done",photoIds:["p1","p2","p3"],postStatus:"drafted",offerId:"offer-1",ebayAttempt:{id:"attempt",fingerprint:"same"},
 listing:{title:"Book",description:"Description",category:"book",condition:"EXCELLENT",ebay_condition:"USED_GOOD",suggested_price:10,item_specifics:{Author:"Ada"}},
 ebayPreparation:{categories:[],conditions:[{value:"USED_GOOD",label:"Good"},{value:"USED_ACCEPTABLE",label:"Acceptable"}],aspects:[{name:"Author",required:true,values:[],mode:"FREE_TEXT"},{name:"Language",required:false,values:["English"],mode:"SELECTION_ONLY"}],issues:["Enter Author"]}});
const validation=(g:ItemGroup)=>validateListing(g,{ebayConnected:true,ebayPolicies:policies});

describe("review grouping and current readiness",()=>{
 it("avoids existing SKUs after middle deletions for named and numeric batches",()=>{
  expect(nextGroupSku([{sku:"K75-A"},{sku:"K75-C"}],"K75")).toBe("K75-D");
  expect(nextGroupSku([{sku:"100"},{sku:"102"}],"100")).toBe("103");
  expect(nextGroupSku([{sku:"k75-a"},{sku:"K75-C"},{sku:"k75-d"}],"K75")).toBe("K75-E");
 });
 it("keeps the continuation offset and skips multiple live collisions",()=>{
  expect(nextGroupSku([{sku:"BIN-M"},{sku:"BIN-N"}],"BIN",10)).toBe("BIN-O");
 });
 it("blocks missing current required specifics even if a generic grade exists",()=>{
  const g=group();g.listing!.item_specifics!.Author="";
  expect(validation(g)).toMatchObject({ready:false,errors:expect.arrayContaining([{severity:"error",message:"Enter Author."}])});
  g.listing!.item_specifics!.Author="Unknown";expect(validation(g).ready).toBe(false);
  g.listing!.item_specifics!.Author="Ada | unknown";expect(validation(g).ready).toBe(false);
 });
 it("uses repaired current values instead of stale preparation issues",()=>{
  expect(validation(group()).ready).toBe(true);
 });
 it("blocks unsupported/missing actual eBay conditions without inferring a replacement",()=>{
  const g=group();g.listing!.ebay_condition="PRE_OWNED_EXCELLENT";
  expect(validation(g).errors.some(e=>e.message.includes("condition supported"))).toBe(true);
  g.listing!.ebay_condition="";expect(validation(g).ready).toBe(false);
  g.listing!.ebay_condition="USED_ACCEPTABLE";expect(validation(g).ready).toBe(true);
 });
 it("does not add false client blockers for nonempty recommended canonical variants",()=>{
  const g=group();g.listing!.item_specifics!.Language="english";expect(validation(g).ready).toBe(true);
  g.ebayPreparation!.aspects.push({name:"Material",required:true,values:["Cotton","Polyester"],mode:"SELECTION_ONLY"});
  g.listing!.item_specifics!.Material="Cotton, Polyester";expect(validation(g).ready).toBe(true);
 });
 it("keeps the reviewed category condition controls separate from generic AI grades",()=>{
  const g=group();expect(listingConditionControl(g).value).toBe("USED_GOOD");
  expect(listingConditionControl(g).options.map(c=>c.value)).toEqual(["USED_GOOD","USED_ACCEPTABLE"]);
  expect(listingConditionPatch(g,"USED_ACCEPTABLE")).toEqual({ebay_condition:"USED_ACCEPTABLE"});
  delete g.ebayPreparation;expect(listingConditionPatch(g,"GOOD")).toEqual({condition:"GOOD"});
 });
});

describe("confirmed staged offer reconciliation",()=>{
 const offer={offerId:"offer-1",sku:"BOOK-1",status:"UNPUBLISHED"};
 it("updates only the exact matching offer AND SKU, preserving condition and photo receipts",()=>{
  const g=group();g.ebayUpload={fingerprint:"photos",receipts:[{index:0,url:"https://i.ebayimg.com/a.jpg"}]};
  const other={...group(),id:"other",offerId:"newer-offer"};
  const [synced,untouched]=applyConfirmedStagedResult([g,other],"publish",offer,{success:true,...offer,listingId:"live-1"});
  expect(synced).toMatchObject({postStatus:"posted",listingId:"live-1",listing:g.listing,ebayUpload:g.ebayUpload});
  expect(untouched).toBe(other);
 });
 it("clears deleted offer/attempt state while retaining reviewed condition and confirmed photos",()=>{
  const g=group();g.ebayUpload={fingerprint:"photos",urls:["https://i.ebayimg.com/a.jpg"]};
  const [synced]=applyConfirmedStagedResult([g],"delete",offer,{success:true,...offer});
  expect(synced.postStatus).toBe("idle");expect(synced.offerId).toBeUndefined();expect(synced.ebayAttempt).toBeUndefined();
  expect(synced.listing).toBe(g.listing);expect(synced.ebayPreparation).toBe(g.ebayPreparation);expect(synced.ebayUpload).toBe(g.ebayUpload);
 });
 it("rejects unconfirmed or mismatched server outcomes",()=>{
  expect(()=>confirmStagedResult("publish",offer,{success:true,...offer})).toThrow(/confirm/);
  expect(()=>confirmStagedResult("delete",offer,{success:true,offerId:"other",sku:offer.sku})).toThrow(/confirm/);
  expect(()=>confirmStagedResult("delete",offer,{success:true,offerId:offer.offerId,sku:"different"})).toThrow(/confirm/);
 });
});

it("renders bulk edits with the same prepared condition options as the listing card",()=>{
 const file=readFileSync(path.join(process.cwd(),"app/ListingsView.tsx"),"utf8");
 const ast=ts.createSourceFile("ListingsView.tsx",file,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const node=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text === "BulkEditTable")!;
 const compiled=ts.transpileModule(node.getText(ast),{compilerOptions:{jsx:ts.JsxEmit.React,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const Bulk=new Function("React","numberToInput","optionalNumber","listingConditionControl","listingConditionPatch","listingSize",compiled+";return BulkEditTable;")(React,(v:unknown)=>String(v??""),(v:string)=>Number(v),listingConditionControl,listingConditionPatch,listingSize);
 const html=renderToStaticMarkup(React.createElement(Bulk,{groups:[group()],ebayPolicies:policies,onEdit:()=>{},onRenameSku:()=>{}}));
 expect(html).toContain('<option value="USED_GOOD" selected="">Good</option>');
 expect(html).toContain('<option value="USED_ACCEPTABLE">Acceptable</option>');
 expect(html).not.toContain('<option value="EXCELLENT"');
});
