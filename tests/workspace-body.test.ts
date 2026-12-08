import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
vi.mock("@/lib/api-guard", () => ({guardApiRequest:vi.fn(() => null)}));
let directory: string;
let route: typeof import("@/app/api/workspace/route");
let guard: typeof import("@/lib/api-guard");
const request = (body: unknown) => new NextRequest("http://localhost/api/workspace",{method:"POST",body:JSON.stringify(body)});
async function action(body:unknown) {
  const response=await route.POST(request(body));return {status:response.status,data:await response.json()};
}
async function create() {
  const result=await action({action:"create",name:"Saved batch"});expect(result.status).toBe(200);return result.data.batch;
}
beforeEach(async () => {
  directory=await mkdtemp(path.join(tmpdir(),"workspace-body-test-"));
  vi.stubEnv("WORKSPACE_DATA_DIR",directory);vi.stubEnv("NODE_ENV","test");
  vi.stubEnv("WORKSPACE_MAX_BODY_BYTES",String(16*1024*1024));
  vi.resetModules();guard=await import("@/lib/api-guard");vi.mocked(guard.guardApiRequest).mockReturnValue(null);
  route=await import("@/app/api/workspace/route");
});
afterEach(async () => { vi.unstubAllEnvs();vi.restoreAllMocks();await rm(directory,{recursive:true,force:true}); });

describe("workspace body parsing before storage locking", () => {
  it("keeps other clients usable while an authenticated request body is still arriving",async () => {
    await create();
    let controller!:ReadableStreamDefaultController<Uint8Array>;
    const body=new ReadableStream<Uint8Array>({start(value){controller=value;}});
    const req=new NextRequest("http://localhost/api/workspace",{method:"POST",body,duplex:"half"} as ConstructorParameters<typeof NextRequest>[1]);
    const pending=route.POST(req);
    let timeout:ReturnType<typeof setTimeout> | undefined;
    try {
      const listed=await Promise.race([action({action:"list"}),new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new Error("A streaming request held the workspace lock.")),2500);
      })]);
      expect(listed.status).toBe(200);expect(listed.data.batches).toHaveLength(1);
    } finally {
      if(timeout)clearTimeout(timeout);
      controller.enqueue(new TextEncoder().encode(JSON.stringify({action:"list"})));controller.close();
      expect((await pending).status).toBe(200);
    }
  });
  it("checks authorization before consuming a request body or touching storage",async () => {
    vi.mocked(guard.guardApiRequest).mockReturnValueOnce(Response.json({ok:false,error:"Denied"},{status:401}) as never);
    const req=request({action:"create"});const reader=vi.spyOn(req.body!,"getReader");
    expect((await route.POST(req)).status).toBe(401);expect(reader).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });
  it("rejects excessive declared length before reading, and bounds streamed bytes without a length header",async () => {
    const declared=request({action:"create"});declared.headers.set("content-length",String(16*1024*1024+1));
    const reader=vi.spyOn(declared.body!,"getReader");
    expect((await route.POST(declared)).status).toBe(413);expect(reader).not.toHaveBeenCalled();
    let cancelled=false;
    const streamed=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(16*1024*1024+1));},cancel(){cancelled=true;}});
    const req=new NextRequest("http://localhost/api/workspace",{method:"POST",body:streamed,duplex:"half"} as ConstructorParameters<typeof NextRequest>[1]);
    expect((await route.POST(req)).status).toBe(413);expect(cancelled).toBe(true);
    expect(await readdir(directory)).toEqual([]);
  });
  it("continues saving and reloading workspaces larger than the former ten-MiB middleware limit",async () => {
    const batch=await create();
    const photos=Array.from({length:40},(_,index)=>({id:`photo-${index}`,mediaType:"image/jpeg",data:"a".repeat(300_000),previewUrl:"data:image/jpeg;base64,YQ=="}));
    const workspace={...batch.workspace,photos};
    const payload={action:"save",batchId:batch.id,expectedRevision:batch.revision,workspace};
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(10*1024*1024);
    const saved=await action(payload);
    expect(saved.status).toBe(200);
    expect(saved.data.batch).toMatchObject({id:batch.id,revision:2,photoCount:40});
    expect(saved.data.batch).not.toHaveProperty("workspace");
    expect(saved.data.batches.every((item:object)=>!("workspace" in item))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(saved.data))).toBeLessThan(4096);
    const loaded=await action({action:"load",batchId:batch.id});
    expect(loaded.data.batch.workspace.photos).toEqual(photos);expect(loaded.data.batch.revision).toBe(2);
  });
});

describe("strict required workspace collections with safe legacy fields", () => {
  it.each([
    {version:1},
    {photos:null},
    {photos:{}},
    {groups:null},
    {groups:{}},
    {groups:[null]},
    {groups:[{id:"group",sku:"SKU",name:"Item",photoIds:"photo-1"}]},
    {orphanIds:"photo-1"},
    {orphanIds:[123]},
  ])("rejects malformed saves without altering the batch or index: %j",async malformed => {
    const batch=await create();
    const file=path.join(directory,"batches",`${batch.id}.json`), index=path.join(directory,"batches","index.json");
    const previous=await Promise.all([readFile(file,"utf8"),readFile(index,"utf8")]);
    const workspace=Object.keys(malformed).length===1 && "version" in malformed ? malformed : {...batch.workspace,...malformed};
    const result=await action({action:"save",batchId:batch.id,expectedRevision:batch.revision,workspace});
    expect(result.status).toBe(400);
    expect(await Promise.all([readFile(file,"utf8"),readFile(index,"utf8")])).toEqual(previous);
  });
  it.each(["photos","groups"])("refuses to load or recover a saved nonarray %s collection",async field => {
    const batch=await create();
    const file=path.join(directory,"batches",`${batch.id}.json`), index=path.join(directory,"batches","index.json");
    const raw=JSON.parse(await readFile(file,"utf8"));raw.workspace[field]={corrupt:true};
    await writeFile(file,JSON.stringify(raw));
    const previous=await Promise.all([readFile(file,"utf8"),readFile(index,"utf8")]);
    expect((await action({action:"load",batchId:batch.id})).status).toBe(500);
    expect((await action({action:"recover"})).status).toBe(500);
    expect((await action({action:"save",batchId:batch.id,expectedRevision:batch.revision,workspace:batch.workspace})).status).toBe(500);
    expect(await Promise.all([readFile(file,"utf8"),readFile(index,"utf8")])).toEqual(previous);
  });
  it("preserves supported legacy optional fields without requiring a schema upgrade",async () => {
    const batch=await create(), workspace={...batch.workspace};
    delete workspace.orphanIds;delete workspace.batchCategory;delete workspace.aiUsage;
    const saved=await action({action:"save",batchId:batch.id,expectedRevision:1,workspace});
    expect(saved.status).toBe(200);
    const loaded=await action({action:"load",batchId:batch.id});
    expect(loaded.data.batch.workspace).toMatchObject({photos:[],groups:[],orphanIds:[],batchCategory:"other"});
    expect(saved.data.batch.revision).toBe(2);
  });
});
