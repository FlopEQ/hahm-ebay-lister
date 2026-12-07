import {readFileSync} from "node:fs";
import path from "node:path";
import ts from "typescript";
import {describe,expect,it,vi} from "vitest";
import {applyConfirmedStagedResult,confirmStagedResult,isCurrentStagedOffer} from "@/lib/listing-workflow";
import type {ItemGroup,StagedOffer} from "@/lib/types";
const page=readFileSync(path.join(process.cwd(),"app/page.tsx"),"utf8");
const ast=ts.createSourceFile("page.tsx",page,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
let callback="";
function find(node:ts.Node){
 if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==="runStagedOfferAction")
   callback=(node.initializer as ts.CallExpression).arguments[0].getText(ast);
 ts.forEachChild(node,find);
}
find(ast);
const compiled=ts.transpileModule("const run="+callback+";",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const offer:StagedOffer={offerId:"offer-1",sku:"BOOK-1",status:"UNPUBLISHED"};
function group():ItemGroup{return {id:"g",name:"Book",sku:offer.sku,status:"done",photoIds:["p"],postStatus:"drafted",offerId:offer.offerId,
 listing:{title:"Book",description:"Description",ebay_condition:"USED_GOOD"},ebayAttempt:{id:"attempt",fingerprint:"same"},ebayUpload:{fingerprint:"photos",urls:["https://i.ebayimg.com/a.jpg"]}};}
function harness(groups=[group()]) {
 const state={groupsRef:{current:groups},batchNavigationRef:{current:false},setBatchBusy:vi.fn(),setGroups:vi.fn(),
  apiPost:vi.fn(async()=>Response.json({success:true,...offer,listingId:"live-1"})),saveBatch:vi.fn(async(_body:any)=>Response.json({ok:true})),
  sendingRef:{current:new Set()},aiCallsRef:{current:0},importingRef:{current:false},saveTimerRef:{current:null},
 };
 const dependencies={...state,ebayConnected:true,workspaceProblem:null,activeBatchId:"batch-1",batchName:"Batch",photos:[],binPrefix:"BOOK",batchCategory:"books",step:"listings",orphanIds:[],skuStart:0,
  aiUsageRef:{current:undefined},readJson:(response:Response)=>response.json(),safeWorkspaceGroups:(items:ItemGroup[])=>items,applyConfirmedStagedResult,confirmStagedResult,isCurrentStagedOffer};
 const run=new Function(...Object.keys(dependencies),compiled+";return run;")(...Object.values(dependencies)) as (action:"publish"|"delete",offer:StagedOffer)=>Promise<void>;
 return {...state,run};
}

describe("production staged-manager action coordinator",()=>{
 it("checks the revision before changing eBay, then persists confirmed matching group state",async()=>{
  const h=harness();await h.run("publish",offer);
  expect(h.saveBatch).toHaveBeenCalledTimes(2);expect(h.apiPost).toHaveBeenCalledTimes(1);
  expect(h.saveBatch.mock.invocationCallOrder[0]).toBeLessThan(h.apiPost.mock.invocationCallOrder[0]);
  expect(h.groupsRef.current[0]).toMatchObject({postStatus:"posted",listingId:"live-1"});
  expect(h.saveBatch.mock.calls[1][0].workspace.groups[0].postStatus).toBe("posted");
  expect(h.batchNavigationRef.current).toBe(false);expect(h.setBatchBusy).toHaveBeenLastCalledWith(false);
 });
 it("never calls eBay after a stale revision or storage failure",async()=>{
  const h=harness();h.saveBatch.mockResolvedValueOnce(Response.json({ok:false,error:"Batch conflict"},{status:409}));
  await expect(h.run("publish",offer)).rejects.toThrow("Batch conflict");
  expect(h.apiPost).not.toHaveBeenCalled();expect(h.groupsRef.current[0].postStatus).toBe("drafted");
 });
 it("keeps confirmed publication in browser if its subsequent save conflicts",async()=>{
  const h=harness();h.saveBatch.mockResolvedValueOnce(Response.json({ok:true})).mockResolvedValueOnce(Response.json({ok:false,error:"Changed in another tab"},{status:409}));
  await expect(h.run("publish",offer)).rejects.toThrow("Changed in another tab");
  expect(h.groupsRef.current[0]).toMatchObject({postStatus:"posted",listingId:"live-1"});
  expect(h.apiPost).toHaveBeenCalledTimes(1);
 });
 it("clears deleted local draft state and persists it without losing uploads or review choices",async()=>{
  const h=harness();h.apiPost.mockResolvedValueOnce(Response.json({success:true,...offer,draft:true}));
  const previous=h.groupsRef.current[0];await h.run("delete",offer);
  expect(h.groupsRef.current[0]).toMatchObject({postStatus:"idle",listing:previous.listing,ebayUpload:previous.ebayUpload});
  expect(h.groupsRef.current[0].offerId).toBeUndefined();expect(h.groupsRef.current[0].ebayAttempt).toBeUndefined();
  expect(h.saveBatch.mock.calls[1][0].workspace.groups[0].offerId).toBeUndefined();
 });
 it("refuses actions for a same-SKU newer offer or unloaded batch before touching eBay",async()=>{
  const other={...group(),offerId:"newer-offer"};const h=harness([other]);
  await expect(h.run("publish",offer)).rejects.toThrow(/Open the saved batch/);
  expect(h.apiPost).not.toHaveBeenCalled();expect(h.groupsRef.current[0]).toBe(other);
  expect(h.setGroups).not.toHaveBeenCalled();expect(h.saveBatch).not.toHaveBeenCalled();
 });
 it("refuses a stale manager action for a locally confirmed publication",async()=>{
  const h=harness([{...group(),postStatus:"posted"}]);
  await expect(h.run("delete",offer)).rejects.toThrow(/Open the saved batch/);
  expect(h.apiPost).not.toHaveBeenCalled();expect(h.groupsRef.current[0].postStatus).toBe("posted");
 });
 it("does not trust a mismatched response to update local state",async()=>{
  const h=harness();h.apiPost.mockResolvedValueOnce(Response.json({success:true,offerId:"other",sku:offer.sku,listingId:"live-other"}));
  await expect(h.run("publish",offer)).rejects.toThrow(/confirm/);
  expect(h.groupsRef.current[0].postStatus).toBe("drafted");expect(h.saveBatch).toHaveBeenCalledTimes(1);
 });
 it("blocks a concurrent second action and batch navigation until the first settles",async()=>{
  const h=harness();let release!:(response:Response)=>void;
  h.apiPost.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const pending=h.run("publish",offer);await vi.waitFor(()=>expect(h.apiPost).toHaveBeenCalledTimes(1));
  expect(h.batchNavigationRef.current).toBe(true);
  await expect(h.run("delete",offer)).rejects.toThrow(/Finish the current work/);
  expect(h.apiPost).toHaveBeenCalledTimes(1);release(Response.json({success:true,...offer,listingId:"live-1"}));
  await pending;expect(h.batchNavigationRef.current).toBe(false);
 });
});
