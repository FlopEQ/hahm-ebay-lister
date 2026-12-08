import {readFileSync} from "node:fs";
import path from "node:path";
import ts from "typescript";
import {describe,expect,it,vi} from "vitest";
import {applyListingEdit,listingSize,analysisInputSnapshot,applyAnalysisResult} from "@/lib/listing-workflow";
import {parseReviewedAspects} from "@/lib/ebay/reviewed-aspects";
import {validateAspects} from "@/lib/ebay/draft";
import {validateListing} from "@/lib/listingValidation";
import type {ItemGroup,ListingResult} from "@/lib/types";

const ast=ts.createSourceFile("page.tsx",readFileSync(path.join(process.cwd(),"app/page.tsx"),"utf8"),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function callback(name:string,scope:Record<string,unknown>,unwrap=false):any {
 let found:ts.Expression|undefined;
 function find(node:ts.Node){if(ts.isVariableDeclaration(node)&&node.name.getText(ast)===name)found=node.initializer;ts.forEachChild(node,find);}
 find(ast);if(!found)throw new Error(`Missing ${name}`);
 const expression=unwrap?(found as ts.CallExpression).arguments[0]:found;
 const code=ts.transpileModule("const run="+expression.getText(ast)+";",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(scope),code+";return run;")(...Object.values(scope));
}
const listing=():ListingResult=>({title:"Book A",description:"Facts for book A",category:"book",category_id:"261186",condition:"GOOD",ebay_condition:"USED_GOOD",suggested_price:10,item_specifics:{Author:"Ada"}});
const group=():ItemGroup=>({id:"g",sku:"BOOK-A",name:"Book A",status:"done",photoIds:["a"],listing:listing(),ebayReview:{categoryId:"261186",expiresAt:Date.now()+100_000,signature:"review"},ebayPreparation:{conditions:[{value:"USED_GOOD",label:"Good"}],aspects:[{name:"Author",required:true,mode:"FREE_TEXT",values:[]}],categories:[],issues:[]}});
function harness() {
 const groupsRef={current:[group()]};let groups=groupsRef.current;
 const scope:Record<string,any>={groupsRef,sendingRef:{current:new Set()},batchNavigationRef:{current:false},priceFrozenRef:{current:new Set()},aiCallsRef:{current:0},importingRef:{current:false},
  analyzingGroupsRef:{current:new Set()},analysisRunsRef:{current:new Map()},workspaceProblem:null,activeBatchId:"batch",batchName:"Batch",saveTimerRef:{current:null},photos:[{id:"a"}],binPrefix:"BOOK",batchCategory:"books",step:"listings",orphanIds:[],skuStart:0,aiUsageRef:{current:undefined},photoMap:new Map([["a",{id:"a",mediaType:"image/jpeg",data:"YQ==",uploadAssetId:"asset"}]]),ebayPolicies:null,
  setGroups:(update:(previous:ItemGroup[])=>ItemGroup[])=>{groups=update(groups);groupsRef.current=groups;},setOrphanIds:vi.fn(),setStep:vi.fn(),setSorting:vi.fn(),readJson:async(value:unknown)=>value,safeWorkspaceGroups:(items:ItemGroup[])=>items,
  saveBatch:vi.fn(async(_body:any)=>({ok:true})),apiPost:vi.fn(async(_route:string)=>({success:true,sku:"BOOK-A",listingId:"live-1",offerId:"offer-1"})),
  fingerprint:async()=>"fp",photoFingerprintSource:()=>"",ebayPhotoIds:(item:ItemGroup)=>item.photoIds,recoverPhotoUploads:async()=>["https://i.ebayimg.com/a.jpg"],newId:()=>"run",rotateImageData:async(value:unknown)=>value,withPolicyDefaults:(value:unknown)=>value,MAX_PUBLISH_PHOTOS:24,
  analysisInputSnapshot,applyAnalysisResult,analysisProfileForCategory:()=>"hard_goods",getAnalysisModel:()=>null,getSortModel:()=>null,addAiUsage:(_a:unknown,b:unknown)=>b,applyMarketCheck:(value:unknown)=>value};
 scope.editingLocked=callback("editingLocked",scope);
 return scope;
}
describe("in-flight listing edits",()=>{
 it("blocks Back, Delete, photo moves and re-sort until confirmed publication is saved",async()=>{
  const h=harness();let release!:(value:unknown)=>void;
  h.apiPost.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const pending=callback("sendGroupToEbay",h,true)("g","publish");
  await vi.waitFor(()=>expect(h.apiPost).toHaveBeenCalledTimes(1));
  callback("backToStep",h)("review");callback("deleteGroup",h)("g");callback("movePhoto",h)("a","orphans");await callback("sort",h)();
  expect(h.setStep).not.toHaveBeenCalled();expect(h.setSorting).not.toHaveBeenCalled();expect(h.groupsRef.current).toHaveLength(1);
  release({success:true,sku:"BOOK-A",listingId:"live-1",offerId:"offer-1"});await pending;
  expect(h.groupsRef.current[0]).toMatchObject({postStatus:"posted",listingId:"live-1"});
  expect(h.saveBatch.mock.calls.at(-1)![0].workspace.groups[0]).toMatchObject({postStatus:"posted",listingId:"live-1"});
 });
 it("blocks photo reassignment during analysis and refuses any externally changed snapshot",async()=>{
  const h=harness();let release!:(value:unknown)=>void;
  h.aiPost=vi.fn(()=>new Promise(resolve=>{release=resolve;}));
  const pending=callback("writeGroup",h,true)("g");
  callback("movePhoto",h)("a","orphans");expect(h.groupsRef.current[0].photoIds).toEqual(["a"]);
  h.setGroups((items:ItemGroup[])=>items.map(item=>({...item,photoIds:["b"]})));
  release({ok:true,listing:{...listing(),title:"Generated for original photo"}});await pending;
  expect(h.groupsRef.current[0]).toMatchObject({status:"idle",photoIds:["b"]});
  expect(h.groupsRef.current[0].listing.title).not.toBe("Generated for original photo");
  expect(h.apiPost).not.toHaveBeenCalled();expect(h.aiPost).toHaveBeenCalledTimes(1);
 });
 it("requires fresh condition review after accepting a newly written listing",()=>{
  const item=group();const next=applyAnalysisResult(item,analysisInputSnapshot(item),listing());
  expect(next.status).toBe("done");expect(next.ebayReview).toBeUndefined();expect(next.ebayPreparation).toBeUndefined();
 });
});
describe("reviewed specifics and canonical Size",()=>{
 it.each(["unknown","Ada | unknown","unknown | Ada"])("blocks the same reviewed placeholder as publication: %s",value=>{
  const item=group();item.listing!.item_specifics!.Author=value;
  const specifics=structuredClone(item.listing!.item_specifics!);
  expect(validateAspects(parseReviewedAspects(specifics),[{name:"Author",required:true,mode:"FREE_TEXT",usage:"REQUIRED",cardinality:"MULTI",values:[]}]).some(message=>message.includes("placeholder"))).toBe(true);
  const result=validateListing(item,{ebayConnected:true,ebayPolicies:{defaults:{fulfillmentPolicyId:"s",paymentPolicyId:"p",returnPolicyId:"r"},fulfillmentPolicies:[],paymentPolicies:[],returnPolicies:[]}});
  expect(result.ready).toBe(false);expect(result.errors.some(error=>error.message.includes("placeholder"))).toBe(true);
  expect(item.listing!.item_specifics).toEqual(specifics);
 });
 it("synchronizes edits in either Size control and preserves other specifics",()=>{
  const original={...listing(),size:"M",item_specifics:{Size:"M",Author:"Ada"}};
  const specificEdit=applyListingEdit(original,{item_specifics:{Size:"L",Author:"Ada"}});
  expect(specificEdit.size).toBe("L");expect(listingSize(specificEdit)).toBe("L");
  const mainEdit=applyListingEdit(specificEdit,{size:"XL"});expect(mainEdit.item_specifics).toEqual({Size:"XL",Author:"Ada"});
  const removed=applyListingEdit(mainEdit,{item_specifics:{Author:"Ada"}});expect(removed.size).toBe("");expect(listingSize(removed)).toBe("");
  expect(original.size).toBe("M");expect(original.item_specifics.Size).toBe("M");
 });
 it("accepts a completed reviewed Size despite a stale blank main field",()=>{
  const item=group();item.listing={...listing(),category:"mens_top",size:"",item_specifics:{Size:"L",Author:"Ada"}};
  expect(validateListing(item,{ebayConnected:false,ebayPolicies:null}).errors.some(error=>error.message.includes("size"))).toBe(false);
  item.listing.item_specifics!.Size="";expect(validateListing(item,{ebayConnected:false,ebayPolicies:null}).errors.some(error=>error.message.includes("size"))).toBe(true);
 });
 it("prefers exact reviewed Size and collapses conflicting case aliases on edits",()=>{
  const original={...listing(),size:"S",item_specifics:{size:"M",Size:"L"," SIZE ":"XL",Author:"Ada"}};
  expect(listingSize(original)).toBe("L");
  const edited=applyListingEdit(original,{item_specifics:original.item_specifics});
  expect(edited.size).toBe("L");expect(edited.item_specifics).toEqual({Size:"L",Author:"Ada"});
  const blank=applyListingEdit(original,{item_specifics:{size:"M",Size:""}});
  expect(blank.size).toBe("");expect(blank.item_specifics).toEqual({Size:""});
  const aliasOnly=applyListingEdit(original,{item_specifics:{size:"XXL",Author:"Ada"}});
  expect(aliasOnly.size).toBe("XXL");expect(aliasOnly.item_specifics).toEqual({Size:"XXL",Author:"Ada"});
 });
});
