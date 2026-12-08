import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("@/lib/api-guard",()=>({guardApiRequest:()=>undefined}));
vi.mock("@/lib/ebay/session",()=>({EBAY_COOKIE:"ebay_conn",accessTokenFromCookie:vi.fn()}));
vi.mock("@/lib/ebay/publish",()=>({listStagedOffers:vi.fn(),publishStagedOffer:vi.fn(),deleteStagedOffer:vi.fn()}));
import { accessTokenFromCookie } from "@/lib/ebay/session";
import { deleteStagedOffer, listStagedOffers, publishStagedOffer } from "@/lib/ebay/publish";
import { POST } from "@/app/api/ebay/staged-offers/route";
const request=(body:unknown)=>new NextRequest("http://localhost/api/ebay/staged-offers",{method:"POST",body:JSON.stringify(body)});
beforeEach(()=>{
  vi.clearAllMocks();
  vi.mocked(accessTokenFromCookie).mockResolvedValue("token");
});
describe("staged-offer page route",()=>{
  it("returns continuation metadata and preserves partial results",async()=>{
    const page={offers:[{offerId:"draft",sku:"SKU",status:"UNPUBLISHED"}],complete:false,nextOffset:2000,warning:"More offers remain.",scanned:2000};
    vi.mocked(listStagedOffers).mockResolvedValue(page);
    const response=await POST(request({action:"list",offset:0}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ok:true,...page});
    expect(listStagedOffers).toHaveBeenCalledWith("token",0);
  });
  it("loads an explicit next offset with the same authenticated account",async()=>{
    vi.mocked(listStagedOffers).mockResolvedValue({offers:[],complete:true,scanned:1});
    expect((await POST(request({action:"list",offset:2000}))).status).toBe(200);
    expect(listStagedOffers).toHaveBeenCalledWith("token",2000);
  });
  it.each([-1,0.5,"200",Number.MAX_SAFE_INTEGER+1])("rejects invalid offset %s before external calls",async offset=>{
    expect((await POST(request({action:"list",offset}))).status).toBe(400);
    expect(accessTokenFromCookie).not.toHaveBeenCalled();
    expect(listStagedOffers).not.toHaveBeenCalled();
  });
  it("does not treat a first-page failure as an empty complete list",async()=>{
    vi.mocked(listStagedOffers).mockRejectedValue(new Error("First page unavailable"));
    const response=await POST(request({action:"list"}));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ok:false,error:"First page unavailable"});
  });
  it.each(["publish","delete"] as const)("preserves the guarded %s action",async action=>{
    const selected=action==="publish"?publishStagedOffer:deleteStagedOffer;
    vi.mocked(selected).mockResolvedValue({success:true,sku:"SKU",offerId:"draft"});
    const response=await POST(request({action,offerId:"draft"}));
    expect(response.status).toBe(200);
    expect(selected).toHaveBeenCalledWith("token","draft");
    expect(listStagedOffers).not.toHaveBeenCalled();
  });
});
