import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks=vi.hoisted(()=>({access:vi.fn(),seller:vi.fn(),previous:vi.fn(),exchange:vi.fn(),seal:vi.fn(),setup:vi.fn(),publish:vi.fn()}));
vi.mock("@/lib/api-guard",()=>({guardApiRequest:()=>null,rateLimitRequest:()=>null}));
vi.mock("@/lib/ebay/seller-context",()=>({sellerContext:mocks.seller,preservePreviousSeller:mocks.previous}));
vi.mock("@/lib/ebay/session",()=>({EBAY_COOKIE:"ebay_conn",EBAY_STATE_COOKIE:"ebay_oauth_state",EBAY_COOKIE_MAX_AGE:1000,
  accessTokenFromCookie:mocks.access,sealConnection:mocks.seal,
  connectionFromToken:(refreshToken:string)=>({refreshToken,refreshExpiresAt:12345})}));
vi.mock("@/lib/ebay/oauth",()=>({exchangeCode:mocks.exchange}));
vi.mock("@/lib/ebay/publish",()=>({fetchAccountSetup:mocks.setup,publishListing:mocks.publish}));
const verified={accountScope:"seller-v1-verified",legacyAccountScopes:["a".repeat(64)]};
function input(){return {sku:"TEST-1",requestId:"review-attempt-123",expectedPhotoCount:1,
  imageUrls:["https://i.ebayimg.com/a.jpg"],accountScope:"attacker-seller",legacyAccountScopes:["b".repeat(64)],
  listing:{title:"Reviewed book",description:"Reviewed description",category_id:"267",ebay_condition:"USED_GOOD",suggested_price:12,item_specifics:{Author:"Ada"}}};}
const request=(url:string,body:unknown,cookie="ebay_conn=current-cookie")=>new NextRequest(url,{method:"POST",headers:{cookie},body:JSON.stringify(body)});
beforeEach(()=>{
  vi.resetModules();Object.values(mocks).forEach(mock=>mock.mockReset());
  mocks.access.mockResolvedValue("current-access");mocks.seller.mockResolvedValue(verified);
  mocks.previous.mockResolvedValue(undefined);mocks.exchange.mockResolvedValue({access_token:"fresh-access",refresh_token:"fresh-refresh",refresh_token_expires_in:1000});
  mocks.seal.mockResolvedValue("fresh-cookie");mocks.setup.mockResolvedValue({fulfillmentPolicyId:"ful",paymentPolicyId:"pay",returnPolicyId:"ret",locationKey:"origin"});
  mocks.publish.mockResolvedValue({success:true,sku:"TEST-1",offerId:"offer-one",draft:true});
  vi.stubEnv("APP_URL","https://app.example.test");
});
afterEach(()=>vi.unstubAllEnvs());

describe("server-owned seller scopes in save routes",()=>{
  it.each(["publish","draft"] as const)("overwrites every browser-supplied identity field for %s",async mode=>{
    const route=mode === "publish" ? await import("@/app/api/ebay/publish/route") : await import("@/app/api/ebay/draft/route");
    const response=await route.POST(request(`https://app.example.test/api/ebay/${mode}`,input()));
    expect(response.status).toBe(200);
    expect(mocks.seller).toHaveBeenCalledWith("current-access","current-cookie");
    const body=mocks.publish.mock.calls[0][2];
    expect(body.accountScope).toBe(verified.accountScope);
    expect(body.legacyAccountScopes).toEqual(verified.legacyAccountScopes);
    expect(body.legacyAccountScopes).not.toContain("b".repeat(64));
    expect(mocks.seller.mock.invocationCallOrder[0]).toBeLessThan(mocks.publish.mock.invocationCallOrder[0]);
    expect(await response.json()).not.toHaveProperty("accountScope");
  });
  it.each(["publish","draft"] as const)("performs no listing work if seller verification fails for %s",async mode=>{
    mocks.seller.mockRejectedValue(new Error("Seller could not be verified"));
    const route=mode === "publish" ? await import("@/app/api/ebay/publish/route") : await import("@/app/api/ebay/draft/route");
    expect((await route.POST(request(`https://app.example.test/api/ebay/${mode}`,input()))).status).toBe(500);
    expect(mocks.setup).not.toHaveBeenCalled();expect(mocks.publish).not.toHaveBeenCalled();
  });
  it("does not request a seller scope when no connected token is available",async()=>{
    mocks.access.mockResolvedValue(null);
    const {POST}=await import("@/app/api/ebay/publish/route");
    expect((await POST(request("https://app.example.test/api/ebay/publish",input(),""))).status).toBe(401);
    expect(mocks.seller).not.toHaveBeenCalled();expect(mocks.publish).not.toHaveBeenCalled();
  });
});

describe("reconnect alias preservation",()=>{
  it("preserves the previous verified cookie before replacing it and retains Secure cookies",async()=>{
    const {POST}=await import("@/app/api/ebay/connect/route");
    const response=await POST(request("https://app.example.test/api/ebay/connect",{code:"v^fresh-code"},"ebay_conn=old-cookie"));
    expect(response.status).toBe(200);
    expect(mocks.previous).toHaveBeenCalledWith("old-cookie");
    expect(mocks.previous.mock.invocationCallOrder[0]).toBeLessThan(mocks.exchange.mock.invocationCallOrder[0]);
    expect(mocks.seller).toHaveBeenCalledWith("fresh-access","fresh-cookie");
    expect(response.headers.get("set-cookie")).toContain("ebay_conn=fresh-cookie");
    expect(response.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(response.headers.get("set-cookie")).toMatch(/Secure/i);
  });
  it("does not install an unverified fresh connection cookie",async()=>{
    mocks.seller.mockRejectedValue(new Error("Seller verification unavailable"));
    const {POST}=await import("@/app/api/ebay/connect/route");
    const response=await POST(request("https://app.example.test/api/ebay/connect",{code:"v^fresh-code"}));
    expect(response.status).toBe(502);expect(response.headers.get("set-cookie")).toBeNull();
  });
  it("keeps callback state protection ahead of all identity preservation",async()=>{
    const {GET}=await import("@/app/api/ebay/callback/route");
    const response=await GET(new NextRequest("https://app.example.test/api/ebay/callback?code=v%5Efresh&state=wrong",{headers:{cookie:"ebay_conn=old-cookie; ebay_oauth_state=correct"}}));
    expect(response.headers.get("location")).toContain("State+mismatch");
    expect(mocks.previous).not.toHaveBeenCalled();expect(mocks.exchange).not.toHaveBeenCalled();expect(mocks.seller).not.toHaveBeenCalled();
  });
  it("binds old and new callback connections before issuing the replacement cookie",async()=>{
    const {GET}=await import("@/app/api/ebay/callback/route");
    const response=await GET(new NextRequest("https://app.example.test/api/ebay/callback?code=v%5Efresh&state=correct",{headers:{cookie:"ebay_conn=old-cookie; ebay_oauth_state=correct"}}));
    expect(response.headers.get("location")).toContain("ebay=connected");
    expect(mocks.previous).toHaveBeenCalledWith("old-cookie");
    expect(mocks.seller).toHaveBeenCalledWith("fresh-access","fresh-cookie");
    expect(mocks.previous.mock.invocationCallOrder[0]).toBeLessThan(mocks.exchange.mock.invocationCallOrder[0]);
    expect(response.headers.get("set-cookie")).toContain("ebay_conn=fresh-cookie");
    expect(response.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(response.headers.get("set-cookie")).toMatch(/Secure/i);
  });
});
