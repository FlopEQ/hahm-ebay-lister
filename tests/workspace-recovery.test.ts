import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
vi.mock("@/lib/api-guard", () => ({guardApiRequest:vi.fn(() => null)}));
let directory: string;
let route: typeof import("@/app/api/workspace/route");
const indexFile = () => path.join(directory,"batches","index.json");
const batchFile = (id:string) => path.join(directory,"batches",`${id}.json`);
async function request(body: unknown) {
  const response = await route.POST(new NextRequest("http://localhost/api/workspace",{method:"POST",body:JSON.stringify(body)}));
  return {status:response.status,body:await response.json()};
}
async function create(name = "Original") {
  const result = await request({action:"create",name});
  expect(result.status).toBe(200);return result.body.batch;
}
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(),"workspace-recovery-test-"));
  vi.stubEnv("WORKSPACE_DATA_DIR",directory);vi.stubEnv("NODE_ENV","test");vi.resetModules();
  route = await import("@/app/api/workspace/route");
});
afterEach(async () => { vi.unstubAllEnvs();await rm(directory,{recursive:true,force:true}); });

describe("batch revision conflicts", () => {
  it("rejects stale and missing revisions without replacing a newer save",async () => {
    const batch = await create();
    expect(batch.revision).toBe(1);
    const saved = await request({action:"save",batchId:batch.id,expectedRevision:1,workspace:{...batch.workspace,binPrefix:"new"}});
    expect(saved.body.batch.revision).toBe(2);
    expect(JSON.parse(await readFile(indexFile(),"utf8")).batches[0]).not.toHaveProperty("workspace");
    const before = await readFile(batchFile(batch.id),"utf8");
    for (const expectedRevision of [1,undefined]) {
      const result = await request({action:"save",batchId:batch.id,expectedRevision,workspace:batch.workspace});
      expect(result.status).toBe(409);expect(result.body).toMatchObject({code:"BATCH_CONFLICT",currentRevision:2});
    }
    expect(await readFile(batchFile(batch.id),"utf8")).toBe(before);
  });
  it.each(["rename","archive","duplicate","delete","clear"])("guards %s against stale clients",async action => {
    const batch = await create();
    await request({action:"save",batchId:batch.id,expectedRevision:1,workspace:batch.workspace});
    expect((await request({action,batchId:batch.id,expectedRevision:1,name:"Stale"})).status).toBe(409);
    expect(JSON.parse(await readFile(batchFile(batch.id),"utf8")).revision).toBe(2);
  });
  it("treats legacy records as revision one and never recreates deleted batches on save",async () => {
    const batch = await create();
    const raw = JSON.parse(await readFile(batchFile(batch.id),"utf8"));delete raw.revision;
    await writeFile(batchFile(batch.id),JSON.stringify(raw));
    const loaded = await request({action:"load",batchId:batch.id});expect(loaded.body.batch.revision).toBe(1);
    expect((await request({action:"save",batchId:batch.id,expectedRevision:1,workspace:batch.workspace})).body.batch.revision).toBe(2);
    expect((await request({action:"delete",batchId:batch.id,expectedRevision:2})).status).toBe(200);
    expect((await request({action:"save",batchId:batch.id,expectedRevision:2,workspace:batch.workspace})).status).toBe(404);
    await expect(readFile(batchFile(batch.id))).rejects.toMatchObject({code:"ENOENT"});
  });
  it("increments metadata revisions so a stale rename cannot clobber newer metadata",async () => {
    const batch = await create();
    const renamed = await request({action:"rename",batchId:batch.id,expectedRevision:1,name:"Renamed"});
    expect(renamed.body.batch.revision).toBe(2);
    expect((await request({action:"archive",batchId:batch.id,expectedRevision:1})).status).toBe(409);
    const archived = await request({action:"archive",batchId:batch.id,expectedRevision:2});
    expect(archived.body.batch).toMatchObject({revision:3,archived:true,name:"Renamed"});
  });
});

describe("safe batch index recovery", () => {
  it.each(["null","[]","true","123"])("ignores unusable current index metadata during recovery: %s",async corrupt => {
    const batch=await create("Intact");
    const before=await readFile(batchFile(batch.id),"utf8");
    await writeFile(indexFile(),corrupt);
    expect((await request({action:"list"})).status).toBe(503);
    const recovered=await request({action:"recover"});expect(recovered.status).toBe(200);
    expect(recovered.body.batches[0]).toMatchObject({id:batch.id,name:"Intact",revision:1});
    expect(await readFile(batchFile(batch.id),"utf8")).toBe(before);
    expect((await request({action:"load",batchId:batch.id})).status).toBe(200);
  });
  it("recovers null current and backup indexes without reusing historically assigned SKUs",async () => {
    const highest=await create("Highest"),surviving=await create("Survives");
    await request({action:"save",batchId:highest.id,expectedRevision:1,workspace:{...highest.workspace,
      groups:[{id:"g",sku:"100090",name:"Item",photoIds:[],status:"idle"}]}});
    await request({action:"delete",batchId:highest.id,expectedRevision:2});
    await writeFile(indexFile(),"null");await writeFile(`${indexFile()}.bak`,"null");
    expect((await request({action:"recover"})).body.batches[0].id).toBe(surviving.id);
    expect((await create("Next")).workspace.binPrefix).toBe("100091");
  });
  it("uses an intact historical index backup when the SKU state file is absent",async () => {
    const batch=await create();
    await writeFile(`${indexFile()}.bak`,JSON.stringify({version:1,activeBatchId:batch.id,batches:[batch],lastCustomSkuNumber:"200090"}));
    await writeFile(indexFile(),"null");await unlink(path.join(directory,"sku-state.json"));
    expect((await request({action:"recover"})).status).toBe(200);
    expect((await create("Next")).workspace.binPrefix).toBe("200091");
  });
  it("does not guess a historical SKU watermark when every independent source is unusable",async () => {
    const batch=await create();
    const before=await readFile(batchFile(batch.id),"utf8");
    await writeFile(indexFile(),"null");await writeFile(`${indexFile()}.bak`,"null");
    await unlink(path.join(directory,"sku-state.json"));
    const result=await request({action:"recover"});expect(result.status).toBe(500);
    expect(result.body.error).toMatch(/historical SKU counter/);
    expect(await readFile(indexFile(),"utf8")).toBe("null");
    expect(await readFile(batchFile(batch.id),"utf8")).toBe(before);
    await expect(readFile(path.join(directory,"sku-state.json"))).rejects.toMatchObject({code:"ENOENT"});
  });
  it("blocks list/create/save on corruption and recovers all files without touching them",async () => {
    const one = await create("One"), two = await create("Two");
    const before = await readFile(batchFile(one.id),"utf8");
    await writeFile(indexFile(),"{corrupt");
    for (const body of [{action:"list"},{action:"create"},{action:"save",batchId:one.id,expectedRevision:1,workspace:one.workspace}]) {
      const result = await request(body);expect(result.status).toBe(503);
      expect(result.body).toMatchObject({code:"BATCH_INDEX_UNAVAILABLE",recoverable:true});
    }
    expect(await readFile(indexFile(),"utf8")).toBe("{corrupt");
    const recovered = await request({action:"recover"});expect(recovered.status).toBe(200);
    expect(recovered.body.batches.map((b:{id:string}) => b.id).sort()).toEqual([one.id,two.id].sort());
    expect(await readFile(batchFile(one.id),"utf8")).toBe(before);
    expect((await readdir(path.dirname(indexFile()))).some(name => name.startsWith("index.json.recovery-") && name.endsWith(".bak"))).toBe(true);
  });
  it("detects a missing index with surviving batch files and refuses to overwrite corrupt records",async () => {
    const batch = await create();await unlink(indexFile());
    expect((await request({action:"load"})).status).toBe(503);
    expect((await request({action:"recover"})).status).toBe(200);
    await writeFile(batchFile(batch.id),"{corrupt batch");
    const indexBefore = await readFile(indexFile(),"utf8");
    expect((await request({action:"recover"})).status).toBe(500);
    expect((await request({action:"save",batchId:batch.id,expectedRevision:1,workspace:batch.workspace})).status).toBe(500);
    expect(await readFile(batchFile(batch.id),"utf8")).toBe("{corrupt batch");
    expect(await readFile(indexFile(),"utf8")).toBe(indexBefore);
  });
  it("preserves the SKU high-water mark after its batch was deleted and the index corrupts",async () => {
    const highest = await create("Highest"), surviving = await create("Survives");
    await request({action:"save",batchId:highest.id,expectedRevision:1,workspace:{...highest.workspace,
      groups:[{id:"g",sku:"100090",name:"Item",photoIds:[],status:"idle"}]}});
    await request({action:"delete",batchId:highest.id,expectedRevision:2});
    await writeFile(indexFile(),"{corrupt");
    expect((await request({action:"recover"})).body.batches[0].id).toBe(surviving.id);
    expect((await create("Next")).workspace.binPrefix).toBe("100091");
  });
  it("detects orphan batch files from an interrupted index write",async () => {
    const batch = await create();
    await writeFile(indexFile(),JSON.stringify({version:1,activeBatchId:null,batches:[]}));
    expect((await request({action:"create"})).status).toBe(503);
    expect((await request({action:"recover"})).body.batches[0].id).toBe(batch.id);
  });
  it("detects a batch revision committed before its index write and recovers its newer SKU",async () => {
    const batch=await create();
    const raw=JSON.parse(await readFile(batchFile(batch.id),"utf8"));
    raw.revision=2;raw.workspace.groups=[{id:"g",sku:"200090",name:"Recovered",photoIds:[],status:"idle"}];
    await writeFile(path.join(directory,"workspace-transaction.json"),JSON.stringify({version:1,lastCustomSkuNumber:"200090"}));
    await writeFile(batchFile(batch.id),JSON.stringify(raw));
    expect((await request({action:"list"})).status).toBe(503);
    expect((await request({action:"create"})).status).toBe(503);
    const recovered=await request({action:"recover"});expect(recovered.body.batches[0].revision).toBe(2);
    await expect(readFile(path.join(directory,"workspace-transaction.json"))).rejects.toMatchObject({code:"ENOENT"});
    expect((await create("Next")).workspace.binPrefix).toBe("200091");
  });
  it("recovers a first-create interruption before any batch or index was committed",async () => {
    await writeFile(path.join(directory,"workspace-transaction.json"),JSON.stringify({version:1,operation:"write",batchId:"first-attempt",lastCustomSkuNumber:""}));
    expect((await request({action:"load"})).status).toBe(503);
    const recovered=await request({action:"recover"});expect(recovered.body).toMatchObject({ok:true,batches:[],activeBatchId:null});
    expect((await request({action:"load"})).status).toBe(200);
  });
  it("recovers an interrupted deletion of the final batch without losing its SKU watermark",async () => {
    const batch=await create();
    await writeFile(path.join(directory,"workspace-transaction.json"),JSON.stringify({version:1,operation:"delete",batchId:batch.id,lastCustomSkuNumber:"100090"}));
    await unlink(batchFile(batch.id));
    expect((await request({action:"recover"})).body).toMatchObject({ok:true,batches:[]});
    expect((await create("Next")).workspace.binPrefix).toBe("100091");
  });
});
