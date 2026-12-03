import { afterEach, describe, expect, it, vi } from "vitest";
import { listStagedOffers } from "@/lib/ebay/publish";

const offer = (id: string, status = "UNPUBLISHED") => ({offerId:id,sku:`SKU-${id}`,status});
const page = (offers: unknown[], extra: Record<string,unknown> = {}) => Response.json({offers,...extra});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("staged-offer pagination", () => {
  it("finds a staged offer after two hundred published offers", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(page(Array.from({length:200},(_,i)=>offer(String(i),"PUBLISHED")),{total:201}))
      .mockResolvedValueOnce(page([offer("draft")],{total:201}));
    vi.stubGlobal("fetch",fetch);
    expect(await listStagedOffers("token")).toMatchObject({complete:true,scanned:201,offers:[{offerId:"draft"}]});
    expect(fetch.mock.calls.map(([url])=>new URL(url).searchParams.get("offset"))).toEqual(["0","200"]);
  });
  it("bounds each request and provides the continuation offset", async () => {
    const fetch = vi.fn().mockImplementation(async (url:string) => {
      const offset=Number(new URL(url).searchParams.get("offset"));
      return page(Array.from({length:200},(_,i)=>offer(String(offset+i))),{total:2001});
    });
    vi.stubGlobal("fetch",fetch);
    const first=await listStagedOffers("token");
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(first).toMatchObject({complete:false,nextOffset:2000,scanned:2000,warning:expect.stringMatching(/more/i)});
    fetch.mockResolvedValueOnce(page([offer("last")],{total:2001}));
    const last=await listStagedOffers("token",first.nextOffset);
    expect(last).toMatchObject({complete:true,scanned:1,offers:[{offerId:"last"}]});
  });
  it("keeps confirmed results when a later page fails, and retries that exact offset", async () => {
    const fetch=vi.fn().mockResolvedValueOnce(page([offer("saved")],{total:2}))
      .mockResolvedValueOnce(Response.json({errors:[{message:"Temporary unavailable"}]},{status:503}));
    vi.stubGlobal("fetch",fetch);
    const result=await listStagedOffers("token");
    expect(result).toMatchObject({complete:false,nextOffset:1,scanned:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/incomplete/i)});
    fetch.mockResolvedValueOnce(page([offer("retried")],{total:2}));
    expect(await listStagedOffers("token",result.nextOffset)).toMatchObject({complete:true,offers:[{offerId:"retried"}]});
  });
  it("never reports an empty partial list as complete", async () => {
    const fetch=vi.fn().mockResolvedValueOnce(page([offer("live","PUBLISHED")],{total:2}))
      .mockResolvedValueOnce(page([],{total:2}));
    vi.stubGlobal("fetch",fetch);
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[],warning:expect.stringMatching(/empty page/i)});
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("deduplicates offers and uses the latest observed publication state", async () => {
    const fetch=vi.fn().mockResolvedValueOnce(page([offer("same"),offer("updated")],{total:5}))
      .mockResolvedValueOnce(page([offer("same"),offer("updated","PUBLISHED"),offer("new")],{total:5}));
    vi.stubGlobal("fetch",fetch);
    const result=await listStagedOffers("token");
    expect(result.complete).toBe(true);
    expect(result.offers.map(o=>o.offerId)).toEqual(["same","new"]);
  });
  it.each(["https://attacker.example/steal?offset=999", "javascript:stealToken()"])("never follows response next %s with the bearer token", async next => {
    const fetch=vi.fn().mockResolvedValueOnce(page([offer("first")],{next}))
      .mockResolvedValueOnce(page([offer("second")],{total:2}));
    vi.stubGlobal("fetch",fetch);
    expect((await listStagedOffers("private-token")).complete).toBe(true);
    expect(fetch.mock.calls.map(([url])=>String(url))).toEqual([
      "https://api.ebay.com/sell/inventory/v1/offer?marketplace_id=EBAY_US&limit=200&offset=0",
      "https://api.ebay.com/sell/inventory/v1/offer?marketplace_id=EBAY_US&limit=200&offset=1",
    ]);
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer private-token");
  });
  it("exposes a first-page failure and later malformed data explicitly", async () => {
    const fetch=vi.fn().mockResolvedValueOnce(new Response("unavailable",{status:503}));
    vi.stubGlobal("fetch",fetch);
    await expect(listStagedOffers("token")).rejects.toThrow(/Could not load staged offers/);
    fetch.mockResolvedValueOnce(page([offer("saved")],{total:2})).mockResolvedValueOnce(Response.json({offers:"malformed"}));
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/unreadable/i)});
  });
  it("stops at the time budget and leaves the next unread offset", async () => {
    vi.useFakeTimers();vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    const fetch=vi.fn().mockImplementationOnce(async () => {
      vi.advanceTimersByTime(60_000);
      return page([offer("saved")],{total:2});
    });
    vi.stubGlobal("fetch",fetch);
    expect(await listStagedOffers("token")).toMatchObject({complete:false,nextOffset:1,offers:[{offerId:"saved"}],warning:expect.stringMatching(/part/i)});
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([true,null," ","not-a-count",-1])("rejects malformed total metadata %s without claiming completeness", async total => {
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(page([],{total})));
    await expect(listStagedOffers("token")).rejects.toThrow(/unreadable/i);
  });
  it.each([-1,1.5,Number.NaN,Number.MAX_SAFE_INTEGER+1])("rejects unsafe offset %s before any request", async offset => {
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    await expect(listStagedOffers("token",offset)).rejects.toThrow(/offset/i);
    expect(fetch).not.toHaveBeenCalled();
  });
});
