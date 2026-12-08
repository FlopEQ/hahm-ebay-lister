import { afterEach, describe, expect, it, vi } from "vitest";
import { listStagedOffers } from "@/lib/ebay/publish";

const offer = (sku: string, status = "UNPUBLISHED", id = sku) => ({offerId:id,sku,status});
const inventory = (skus: string[], extra: Record<string,unknown> = {}) => Response.json({inventoryItems:skus.map(sku=>({sku})),...extra});
const offers = (rows: unknown[], extra: Record<string,unknown> = {}) => Response.json({offers:rows,...extra});
function mockApi(handler: (url: URL) => Response | Promise<Response>) {
  const fetch = vi.fn(async (raw:string, init: RequestInit) => {
    const url = new URL(raw);
    expect(url.origin).toBe("https://api.ebay.com");
    expect(init.method).toBe("GET");
    if (url.pathname.endsWith("/offer")) expect(url.searchParams.get("sku")).toBeTruthy();
    return handler(url);
  });
  vi.stubGlobal("fetch",fetch);
  return fetch;
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("staged offers using inventory and per-SKU offer contracts", () => {
  it("enumerates inventory and finds drafts after published SKUs", async () => {
    const skus=Array.from({length:21},(_,i)=>`SKU-${i}`);
    const fetch=mockApi(url=>{
      if (url.pathname.endsWith("/inventory_item")) {
        const offset=Number(url.searchParams.get("offset"));
        return inventory(skus.slice(offset,offset+20),{total:21});
      }
      const sku=url.searchParams.get("sku")!;
      return offers([offer(sku,sku === "SKU-20" ? "UNPUBLISHED" : "PUBLISHED")]);
    });
    expect(await listStagedOffers("token")).toMatchObject({complete:true,scanned:21,offers:[{offerId:"SKU-20"}]});
    expect(fetch.mock.calls.filter(([url])=>url.includes("/inventory_item?")).map(([url])=>new URL(url).searchParams.get("offset"))).toEqual(["0","20"]);
  });
  it("bounds SKU work and concurrency and resumes at the next inventory record", async () => {
    const skus=Array.from({length:81},(_,i)=>`SKU-${i}`);
    let active=0,peak=0;
    const fetch=mockApi(async url=>{
      if (url.pathname.endsWith("/inventory_item")) {
        const offset=Number(url.searchParams.get("offset"));return inventory(skus.slice(offset,offset+20),{total:81});
      }
      active++;peak=Math.max(peak,active);await Promise.resolve();active--;
      return offers([offer(url.searchParams.get("sku")!)]);
    });
    const first=await listStagedOffers("token");
    expect(first).toMatchObject({complete:false,nextOffset:80,scanned:80,warning:expect.stringMatching(/more/i)});
    expect(fetch).toHaveBeenCalledTimes(84);expect(peak).toBe(4);
    expect(await listStagedOffers("token",first.nextOffset)).toMatchObject({complete:true,scanned:1,offers:[{offerId:"SKU-80"}]});
  });
  it("keeps confirmed results and retries a failed inventory page at the exact offset", async () => {
    let retry=false;
    mockApi(url=>url.pathname.endsWith("/offer") ? offers([offer(url.searchParams.get("sku")!)]) :
      Number(url.searchParams.get("offset")) === 0 ? inventory(["saved"],{total:2}) :
      retry ? inventory(["retried"],{total:2}) : Response.json({}, {status:503}));
    const first=await listStagedOffers("token");
    expect(first).toMatchObject({complete:false,nextOffset:1,scanned:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/incomplete/i)});
    retry=true;
    expect(await listStagedOffers("token",first.nextOffset)).toMatchObject({complete:true,offers:[{offerId:"retried"}]});
  });
  it("never skips a failed SKU when later concurrent requests succeeded", async () => {
    let retry=false;
    mockApi(url=>{
      if (url.pathname.endsWith("/inventory_item")) return inventory(["A","B","C","D"].slice(Number(url.searchParams.get("offset"))),{total:4});
      const sku=url.searchParams.get("sku")!;
      return sku === "B" && !retry ? Response.json({}, {status:503}) : offers([offer(sku)]);
    });
    const first=await listStagedOffers("token");
    expect(first).toMatchObject({complete:false,nextOffset:1,scanned:1,offers:[{offerId:"A"}]});
    retry=true;
    expect(await listStagedOffers("token",first.nextOffset)).toMatchObject({complete:true,scanned:3,offers:[{offerId:"B"},{offerId:"C"},{offerId:"D"}]});
  });
  it("counts inventory without offers as checked", async () => {
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["no-offer"]) : Response.json({errors:[{errorId:25713}]},{status:404}));
    expect(await listStagedOffers("token")).toEqual({complete:true,scanned:1,offers:[]});
  });
  it("does not mark an empty inventory page with more records complete", async () => {
    mockApi(url=>url.pathname.endsWith("/offer") ? offers([offer("live","PUBLISHED")]) :
      inventory(Number(url.searchParams.get("offset")) ? [] : ["live"],{total:2}));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[],warning:expect.stringMatching(/empty page/i)});
  });
  it("deduplicates repeated inventory using the latest publication state", async () => {
    let count=0;
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["same","same"]) : offers([offer("same",++count === 1 ? "UNPUBLISHED" : "PUBLISHED")]));
    expect(await listStagedOffers("token")).toEqual({complete:true,scanned:2,offers:[]});
  });
  it.each(["https://attacker.example/steal?offset=999","javascript:stealToken()"])("never follows untrusted pagination URLs: %s", async next=>{
    mockApi(url=>{
      const offset=Number(url.searchParams.get("offset"));
      if (url.pathname.endsWith("/inventory_item")) return inventory([offset ? "second" : "first"],offset ? {total:2} : {next});
      const sku=url.searchParams.get("sku")!;
      return offset ? offers([],{total:1}) : offers([offer(sku)],{next});
    });
    expect((await listStagedOffers("private-token")).complete).toBe(true);
  });
  it("encodes the complete required SKU", async()=>{
    const sku="A & B/#?";
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory([sku]) : offers([offer(url.searchParams.get("sku")!)]));
    expect(await listStagedOffers("token")).toMatchObject({complete:true,offers:[{sku}]});
  });
  it.each([offers([{offerId:"wrong",sku:"other",status:"UNPUBLISHED"}]),offers([{offerId:"unknown",sku:"A",status:"UNKNOWN"}]),Response.json({offers:"malformed"})])("keeps an unverified SKU pending",async bad=>{
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["A"]) : bad.clone());
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:0,scanned:0,offers:[],warning:expect.stringMatching(/incomplete/i)});
  });
  it("handles multiple offers and independent offer continuation for a SKU",async()=>{
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["A"]) :
      Number(url.searchParams.get("offset")) ? offers([offer("A","UNPUBLISHED","second")],{total:2}) : offers([offer("A","PUBLISHED","first")],{total:2}));
    expect(await listStagedOffers("token")).toMatchObject({complete:true,scanned:1,offers:[{offerId:"second"}]});
  });
  it("retains the SKU cursor when offer pagination cannot finish safely",async()=>{
    mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["A"]) : offers([],{total:1}));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:0,scanned:0,offers:[]});
  });
  it("caps inventory requests even when eBay returns short pages",async()=>{
    const fetch=mockApi(url=>url.pathname.endsWith("/inventory_item") ?
      inventory([`SKU-${url.searchParams.get("offset")}`],{total:100}) : offers([offer(url.searchParams.get("sku")!)]));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:4,scanned:4,offers:expect.any(Array)});
    expect(fetch).toHaveBeenCalledTimes(8);
  });
  it("caps offer pages for a single SKU without advancing past it",async()=>{
    const fetch=mockApi(url=>url.pathname.endsWith("/inventory_item") ? inventory(["A"]) :
      offers([offer("A","UNPUBLISHED",`offer-${url.searchParams.get("offset")}`)],{total:100}));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:0,scanned:0,offers:[]});
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it("returns a complete empty result for an empty inventory",async()=>{
    const fetch=mockApi(()=>inventory([],{total:0}));
    expect(await listStagedOffers("token")).toEqual({complete:true,scanned:0,offers:[]});
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("exposes first-page failures and retains confirmed results on malformed later pages",async()=>{
    mockApi(()=>Response.json({}, {status:503}));
    await expect(listStagedOffers("token")).rejects.toThrow(/Could not load staged offers/);
    mockApi(url=>url.pathname.endsWith("/offer") ? offers([offer("saved")]) : Number(url.searchParams.get("offset")) ? Response.json({inventoryItems:"bad"}) : inventory(["saved"],{total:2}));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/unreadable/i)});
  });
  it("stops at the deadline leaving the next unprocessed inventory offset",async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
    const fetch=mockApi(url=>{
      if (url.pathname.endsWith("/inventory_item")) return inventory(["saved"],{total:2});
      vi.advanceTimersByTime(60_000);return offers([offer("saved")]);
    });
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/part/i)});
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([true,null," ","not-a-count",-1])("rejects malformed total metadata %s",async total=>{
    mockApi(()=>inventory([],{total}));
    await expect(listStagedOffers("token")).rejects.toThrow(/unreadable/i);
  });
  it.each([-1,1.5,Number.NaN,Number.MAX_SAFE_INTEGER+1])("rejects unsafe offset %s before requests",async offset=>{
    const fetch=mockApi(()=>inventory([]));
    await expect(listStagedOffers("token",offset)).rejects.toThrow(/offset/i);expect(fetch).not.toHaveBeenCalled();
  });
});
