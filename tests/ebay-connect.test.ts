import {afterEach,describe,expect,it,vi} from "vitest";
import {readFileSync} from "node:fs";
import path from "node:path";
import ts from "typescript";
import {ebayAuthorizationUrl,reserveAuthorizationWindow,navigateAuthorizationWindow} from "@/lib/ebay/authorization-window";
import {ebayConnectionNeedsHttps,EBAY_HTTPS_GUIDANCE} from "@/lib/ebay/connection-origin";

afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
const authUrl="https://auth.ebay.com/oauth2/authorize?client_id=fixture&state=fixture-state";
const component=readFileSync(path.join(process.cwd(),"app/EbayConnect.tsx"),"utf8");
const source=ts.createSourceFile("EbayConnect.tsx",component,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function callback(name:string,scope:Record<string,unknown>,hook=false) {
  let expression:ts.Expression | undefined;
  function find(node:ts.Node){
    if(ts.isVariableDeclaration(node)&&node.name.getText(source)===name) expression=node.initializer;
    ts.forEachChild(node,find);
  }
  find(source);if(!expression)throw new Error(`Missing ${name}`);
  if(hook) expression=(expression as ts.CallExpression).arguments[0];
  const compiled=ts.transpileModule("const action="+expression.getText(source)+";",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  return new Function(...Object.keys(scope),compiled+";return action;")(...Object.values(scope));
}
function fakePopup() {
  const meta={name:"",content:""};
  const link={href:"",target:"",rel:"",referrerPolicy:"",textContent:"",click:vi.fn()};
  return {opener:{},closed:false,document:{createElement:vi.fn((tag:string)=>tag === "meta" ? meta : link),head:{appendChild:vi.fn()},title:"",body:{textContent:"",replaceChildren:vi.fn()}},
    close:vi.fn(),meta,link};
}
function connectionScope() {
  return {setBusy:vi.fn(),setNotice:vi.fn(),setAuthorizationUrl:vi.fn(),setPasteValue:vi.fn(),pasteValue:"fixture-code",
    ebayConnectionNeedsHttps,EBAY_HTTPS_GUIDANCE,ebayAuthorizationUrl,reserveAuthorizationWindow,navigateAuthorizationWindow,
    apiPost:vi.fn(async()=>Response.json({ok:true,url:authUrl})),refresh:vi.fn(async()=>({configured:true,connected:true}))};
}

describe("safe eBay authorization window",()=>{
  it("severs the opener and suppresses referrers before navigating the reserved window",()=>{
    const popup=fakePopup();vi.stubGlobal("window",{open:vi.fn(()=>popup)});
    const reserved=reserveAuthorizationWindow();
    expect(popup.opener).toBeNull();expect(popup.meta).toEqual({name:"referrer",content:"no-referrer"});
    expect(popup.document.head.appendChild).toHaveBeenCalledWith(popup.meta);
    expect(navigateAuthorizationWindow(reserved,authUrl)).toBe(true);
    expect(popup.link).toMatchObject({href:authUrl,target:"_self",rel:"noopener noreferrer",referrerPolicy:"no-referrer"});
    expect(popup.link.click).toHaveBeenCalledOnce();
  });
  it.each(["javascript:alert(1)","https://attacker.example/oauth2/authorize","https://auth.ebay.com.attacker.example/oauth2/authorize","https://auth.ebay.com/other"])("rejects an unexpected authorization URL %s",url=>{
    expect(()=>ebayAuthorizationUrl(url)).toThrow(/invalid eBay authorization/);
  });
  it("shows an explicit clickable fallback when popups are blocked",async()=>{
    vi.stubGlobal("window",{open:vi.fn(()=>null),location:{protocol:"https:",hostname:"lister.example"}});
    const scope=connectionScope();await callback("startConnect",scope)();
    expect(scope.setAuthorizationUrl).toHaveBeenLastCalledWith(authUrl);
    expect(scope.setNotice).toHaveBeenCalledWith(expect.objectContaining({ok:false,msg:expect.stringContaining("Continue to eBay")}));
    expect(scope.setBusy).toHaveBeenLastCalledWith(false);
    expect(component).toContain('rel="noopener noreferrer">Continue to eBay');
  });
  it("reserves the popup synchronously before even a slow API response",async()=>{
    const popup=fakePopup();vi.stubGlobal("window",{open:vi.fn(()=>popup),location:{protocol:"https:",hostname:"lister.example"}});
    let release!:(value:Response)=>void;
    const scope=connectionScope();scope.apiPost.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    const pending=callback("startConnect",scope)();
    expect(popup.opener).toBeNull();expect(popup.link.click).not.toHaveBeenCalled();
    release(Response.json({ok:true,url:authUrl}));await pending;
    expect(popup.link.href).toBe(authUrl);expect(popup.link.click).toHaveBeenCalledOnce();
  });
  it("closes only its reserved window when authorization setup fails",async()=>{
    const popup=fakePopup();vi.stubGlobal("window",{open:vi.fn(()=>popup),location:{protocol:"https:",hostname:"lister.example"}});
    const scope=connectionScope();scope.apiPost.mockResolvedValueOnce(Response.json({ok:false,error:"Access denied"},{status:401}));
    await callback("startConnect",scope)();
    expect(popup.close).toHaveBeenCalledOnce();expect(popup.link.click).not.toHaveBeenCalled();
    expect(scope.setNotice).toHaveBeenCalledWith({ok:false,msg:"Access denied"});
  });
});

describe("connection state shared with listing controls",()=>{
  it("notifies the parent immediately after a successful status refresh",async()=>{
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({configured:true,connected:true})));
    const scope={statusSequence:{current:0},setStatus:vi.fn(),onConnectionChange:vi.fn()};
    await callback("refresh",scope,true)();
    expect(scope.onConnectionChange).toHaveBeenCalledWith(true);expect(scope.setStatus).toHaveBeenCalledWith({configured:true,connected:true});
  });
  it("ignores stale status results that arrive after the newer connected result",async()=>{
    let release!:(value:Response)=>void;
    const fetch=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;})).mockResolvedValueOnce(Response.json({configured:true,connected:true}));
    vi.stubGlobal("fetch",fetch);
    const scope={statusSequence:{current:0},setStatus:vi.fn(),onConnectionChange:vi.fn()};const refresh=callback("refresh",scope,true);
    const older=refresh();await refresh();release(Response.json({configured:true,connected:false}));await older;
    expect(scope.onConnectionChange).toHaveBeenCalledTimes(1);expect(scope.onConnectionChange).toHaveBeenCalledWith(true);
  });
  it("does not claim a denied disconnect succeeded",async()=>{
    const scope=connectionScope();scope.apiPost.mockResolvedValueOnce(Response.json({ok:false,error:"Access code required"},{status:401}));
    await callback("disconnect",scope)();
    expect(scope.refresh).not.toHaveBeenCalled();expect(scope.setNotice).toHaveBeenCalledWith({ok:false,msg:"Access code required"});
    expect(scope.setBusy).toHaveBeenLastCalledWith(false);
  });
});
