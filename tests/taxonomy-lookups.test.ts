import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let taxonomy:typeof import("@/lib/ebay/taxonomy");
let requests:{url:string;headers:Headers}[];
let respond:(url:string,headers:Headers)=>Response|Promise<Response>;
const aspects={aspects:[{localizedAspectName:"Author",aspectConstraint:{aspectRequired:true},aspectValues:[]}]};
const token=()=>Response.json({access_token:"private-app-token",expires_in:7200});

beforeEach(async()=>{
  vi.resetModules();
  for (const [key,value] of Object.entries({EBAY_CLIENT_ID:"private-client-id",EBAY_CLIENT_SECRET:"private-cert-id",
    EBAY_RU_NAME:"private-runame",EBAY_MARKETPLACE_ID:"EBAY_US",EBAY_CATEGORY_TREE_ID:"0"})) vi.stubEnv(key,value);
  vi.spyOn(console,"warn").mockImplementation(()=>{});
  requests=[];respond=url=>url.includes("/oauth2/token")?token():Response.json(aspects);
  vi.stubGlobal("fetch",vi.fn(async(url:string,init:RequestInit={})=>{
    const headers=new Headers(init.headers);requests.push({url:String(url),headers});return respond(String(url),headers);
  }));
  taxonomy=await import("@/lib/ebay/taxonomy");
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});

describe("verifiable eBay category and condition lookups",()=>{
  it("shows and logs the actual category failure instead of silently returning no requirements",async()=>{
    respond=url=>url.includes("/oauth2/token")?token():Response.json({errors:[{errorId:62009,message:"Category is not a leaf category"}]},{status:400});
    await expect(taxonomy.categoryAspects("267",true)).rejects.toThrow(/item specifics.*267.*HTTP 400; eBay error 62009.*not a leaf/);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("62009"));
    expect(requests.filter(r=>r.url.includes("get_item_aspects"))).toHaveLength(1);
  });
  it("retries one temporary GET failure and returns verified aspects",async()=>{
    let reads=0;
    respond=url=>url.includes("/oauth2/token")?token():++reads===1?Response.json({}, {status:503}):Response.json(aspects);
    expect(await taxonomy.categoryAspects("267",true)).toMatchObject([{name:"Author",required:true}]);
    expect(reads).toBe(2);expect(console.warn).not.toHaveBeenCalled();
  });
  it("renews a rejected cached app token once before retrying Taxonomy",async()=>{
    let mints=0;
    respond=(url,headers)=>url.includes("/oauth2/token")
      ?Response.json({access_token:++mints===1?"old-token":"new-token",expires_in:7200})
      :headers.get("authorization")==="Bearer old-token"?Response.json({}, {status:401}):Response.json(aspects);
    expect(await taxonomy.categoryAspects("267",true)).toHaveLength(1);
    expect(mints).toBe(2);expect(console.warn).not.toHaveBeenCalled();
  });
  it("retains seller authorization failures without guessing account-specific conditions",async()=>{
    respond=()=>Response.json({errors:[{errorId:1100,message:"Insufficient permissions"}]},{status:403});
    await expect(taxonomy.acceptedConditionIds("267","seller-token",true)).rejects.toThrow(/condition policies.*267.*HTTP 403.*permissions/);
    expect(requests).toHaveLength(1);expect(requests[0].headers.get("authorization")).toBe("Bearer seller-token");
    expect(console.warn).toHaveBeenCalled();
  });
  it("does not repeatedly retry a rate limit",async()=>{
    respond=()=>Response.json({errors:[{errorId:2001,message:"Rate limit exceeded"}]},{status:429});
    await expect(taxonomy.acceptedConditionIds("267","seller-token",true)).rejects.toThrow(/HTTP 429.*Wait/);
    expect(requests).toHaveLength(1);
  });
  it("rejects malformed and empty successful aspects without caching an invented default",async()=>{
    respond=url=>url.includes("/oauth2/token")?token():Response.json({aspects:[]});
    await expect(taxonomy.categoryAspects("267",true)).rejects.toThrow(/No verifiable item specifics/);
    respond=url=>url.includes("/oauth2/token")?token():Response.json(aspects);
    expect(await taxonomy.categoryAspects("267")).toHaveLength(1);
  });
  it("rejects empty condition policies and subsequently fetches a real condition set",async()=>{
    respond=()=>Response.json({itemConditionPolicies:[]});
    await expect(taxonomy.acceptedConditionIds("267","seller-token",true)).rejects.toThrow(/No supported condition IDs/);
    respond=()=>Response.json({itemConditionPolicies:[{categoryId:"267",itemConditions:[{conditionId:"5000"}]}]});
    expect(await taxonomy.acceptedConditionIds("267","seller-token")).toEqual(new Set([5000]));
  });
  it("bounds connection retries and never exposes raw network errors",async()=>{
    respond=url=>{if(url.includes("/oauth2/token"))return token();throw new Error("private-client-id private-cert-id");};
    await expect(taxonomy.categoryAspects("267",true)).rejects.toThrow(/timed out or could not connect/);
    expect(requests.filter(r=>r.url.includes("get_item_aspects"))).toHaveLength(2);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private-cert-id");
  });
  it("redacts credentials and bearer tokens from structured eBay errors and terminal diagnostics",async()=>{
    respond=()=>Response.json({errors:[{errorId:1100,longMessage:"private-client-id private-cert-id Bearer seller-token private-runame"}]},{status:403});
    let message="";
    try {await taxonomy.acceptedConditionIds("267","seller-token",true);}catch(error){message=(error as Error).message;}
    expect(message).toContain("[redacted]");
    for(const secret of ["private-client-id","private-cert-id","seller-token","private-runame"]){
      expect(message).not.toContain(secret);expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(secret);
    }
  });
  it("reports application credential rejection before any category lookup",async()=>{
    respond=()=>Response.json({error:"invalid_client",error_description:"private-cert-id rejected"},{status:401});
    await expect(taxonomy.categoryAspects("267",true)).rejects.toThrow(/application authorization.*HTTP 401.*Production/);
    expect(requests).toHaveLength(1);expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private-cert-id");
  });
  it("explains a verified empty antiquarian policy without suggesting reconnection or fabricating grades",async()=>{
    respond=()=>Response.json({itemConditionPolicies:[{categoryId:"29223",itemConditionRequired:false,itemConditions:[]}]});
    await expect(taxonomy.acceptedConditionIds("29223","seller-token",true)).rejects.toThrow(/Antiquarian.*Books \(261186\).*No condition was guessed/);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/reconnect/i);
    expect(requests).toHaveLength(1);
  });
  it("never imports condition grades from a different category in the response",async()=>{
    respond=()=>Response.json({itemConditionPolicies:[{categoryId:"261186",itemConditions:[{conditionId:"5000"}]}]});
    await expect(taxonomy.acceptedConditionIds("29223","seller-token",true)).rejects.toThrow(/different category/);
  });
});
