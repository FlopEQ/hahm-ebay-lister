import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
const { access } = vi.hoisted(()=>({access:vi.fn()}));
vi.mock("@/lib/ebay/session",()=>({accessTokenFromCookie:access}));
let context: typeof import("@/lib/ebay/seller-context");
let directory:string;
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const eias="immutable-seller-EIAS-one";
const xml=(id=eias)=>`<?xml version="1.0"?><GetUserResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><User><EIASToken>${id}</EIASToken></User></GetUserResponse>`;
beforeEach(async()=>{
  vi.resetModules();access.mockReset();
  directory=await mkdtemp(path.join(tmpdir(),"seller-context-test-"));
  vi.stubEnv("WORKSPACE_DATA_DIR",directory);
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(xml())));
  context=await import("@/lib/ebay/seller-context");
});
afterEach(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();await rm(directory,{recursive:true,force:true});});

describe("verified immutable eBay seller context",()=>{
  it("keeps one seller scope across new tokens and cookies without storing identity or credentials",async()=>{
    const first=await context.sellerContext("access-one-secret","cookie-one-secret");
    const second=await context.sellerContext("access-two-secret","cookie-two-secret");
    expect(first.accountScope).toBe(second.accountScope);
    expect(second.legacyAccountScopes).toEqual([hash("cookie-one-secret"),hash("cookie-two-secret")]);
    const names=await readdir(path.join(directory,"ebay-seller-scopes"));
    expect(names).toHaveLength(1);
    const contents=await readFile(path.join(directory,"ebay-seller-scopes",names[0]),"utf8");
    for(const secret of [eias,"access-one-secret","access-two-secret","cookie-one-secret","cookie-two-secret"])
      expect(contents).not.toContain(secret);
    const request=vi.mocked(fetch).mock.calls[0];
    expect(request[0]).toBe("https://api.ebay.com/ws/api.dll");
    expect(request[1]).toMatchObject({method:"POST",redirect:"error",headers:{"X-EBAY-API-CALL-NAME":"GetUser","X-EBAY-API-IAF-TOKEN":"access-one-secret"}});
    expect(request[1]?.body).not.toContain("<UserID");
  });
  it("retains verified legacy aliases across helper reloads and a new access token",async()=>{
    const first=await context.sellerContext("access-a","cookie-a");
    vi.resetModules();context=await import("@/lib/ebay/seller-context");
    const second=await context.sellerContext("access-b","cookie-b");
    expect(second.accountScope).toBe(first.accountScope);
    expect(second.legacyAccountScopes).toEqual([hash("cookie-a"),hash("cookie-b")]);
  });
  it("isolates different sellers without scanning or adopting the other's cookie hashes",async()=>{
    vi.mocked(fetch).mockImplementation(async(_url,init)=>new Response(xml((init?.headers as Record<string,string>)["X-EBAY-API-IAF-TOKEN"] === "account-a" ? "immutable-account-A" : "immutable-account-B")));
    const a=await context.sellerContext("account-a","cookie-a");
    const b=await context.sellerContext("account-b","cookie-b");
    expect(a.accountScope).not.toBe(b.accountScope);
    expect(b.legacyAccountScopes).toEqual([hash("cookie-b")]);
  });
  it("caches only the verified scope for the same access token",async()=>{
    expect(await context.verifiedSellerScope("cached-token")).toBe(await context.verifiedSellerScope("cached-token"));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    "<GetUserResponse><Ack>Failure</Ack><EIASToken>immutable-seller-123</EIASToken></GetUserResponse>",
    "<GetUserResponse><Ack>Success</Ack></GetUserResponse>",
    "<GetUserResponse><Ack>Success</Ack><EIASToken>bad</EIASToken></GetUserResponse>",
    "<GetUserResponse><Ack>Success</Ack><EIASToken>immutable-seller-123</EIASToken><EIASToken>immutable-seller-456</EIASToken></GetUserResponse>",
    "<!DOCTYPE x><GetUserResponse><Ack>Success</Ack><EIASToken>immutable-seller-123</EIASToken></GetUserResponse>",
    "<GetUserResponse><Ack>Success</Ack><Ack>Success</Ack><EIASToken>immutable-seller-123</EIASToken></GetUserResponse>",
    "x".repeat(100001),
  ])("fails closed on an unverified or malformed identity response",async body=>{
    vi.mocked(fetch).mockResolvedValue(new Response(body));
    await expect(context.sellerContext("test-token","test-cookie")).rejects.toThrow(/verify.*seller/i);
    await expect(readdir(path.join(directory,"ebay-seller-scopes"))).rejects.toMatchObject({code:"ENOENT"});
  });
  it("fails closed on HTTP errors, interrupted identity lookups and empty credentials",async()=>{
    vi.mocked(fetch).mockResolvedValueOnce(new Response("unavailable",{status:503}));
    await expect(context.verifiedSellerScope("test-token-1")).rejects.toThrow(/verify.*seller/i);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("redirect refused"));
    await expect(context.verifiedSellerScope("test-token-2")).rejects.toThrow(/verify.*seller/i);
    await expect(context.verifiedSellerScope("")).rejects.toThrow(/verify.*seller/i);
    await expect(context.sellerContext("test-token-3","")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("refuses corrupt or cross-seller alias metadata without replacing it",async()=>{
    const verified=await context.sellerContext("test-token","test-cookie");
    const file=path.join(directory,"ebay-seller-scopes",hash(verified.accountScope)+".json");
    const corrupt=JSON.stringify({version:1,scope:"different-seller",cookieScopes:[hash("test-cookie")]});
    await writeFile(file,corrupt);
    await expect(context.sellerContext("test-token","new-cookie")).rejects.toThrow(/metadata.*unreadable/i);
    expect(await readFile(file,"utf8")).toBe(corrupt);
  });
  it("binds a still-valid previous cookie before replacement and never adopts unverifiable old cookies",async()=>{
    access.mockResolvedValueOnce("prior-access");
    await context.preservePreviousSeller("prior-cookie");
    const next=await context.sellerContext("new-access","new-cookie");
    expect(next.legacyAccountScopes).toContain(hash("prior-cookie"));
    access.mockRejectedValueOnce(new Error("expired"));
    await expect(context.preservePreviousSeller("unverified-cookie")).resolves.toBeUndefined();
    expect((await context.sellerContext("new-access","new-cookie")).legacyAccountScopes).not.toContain(hash("unverified-cookie"));
  });
});
