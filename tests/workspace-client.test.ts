import { describe, expect, it, vi } from "vitest";
import { WorkspaceClient } from "@/lib/workspace-client";

const response = (body: unknown, status=200) => Response.json(body,{status});
const record = (revision:number,id="batch-1") => ({id,revision,name:"Batch",workspace:{binPrefix:"loaded"}});
const conflict = (revision:number) => response({ok:false,code:"BATCH_CONFLICT",currentRevision:revision,error:"Reload before saving."},409);
function server() {
  let revision=1, value="loaded", deleted=false;
  const send = vi.fn(async (body:{action?:string;batchId?:string;[key:string]:unknown}) => {
    if (body.action === "list") return response({ok:true,batches:deleted?[]:[record(revision)]});
    if (deleted) return response({ok:false,error:"Batch not found."},404);
    if (body.action === "load") return response({ok:true,batch:{...record(revision),workspace:{binPrefix:value}}});
    if (body.expectedRevision !== revision) return conflict(revision);
    if (body.action === "delete") {deleted=true;return response({ok:true,batches:[]});}
    revision++;
    value=String((body.workspace as {binPrefix?:string})?.binPrefix || value);
    return response({ok:true,batch:{...record(revision),workspace:{binPrefix:value}}});
  });
  return {send,get revision(){return revision;},get value(){return value;},remove(){deleted=true;}};
}
const save = (binPrefix:string) => ({action:"save",batchId:"batch-1",workspace:{binPrefix}});
const load = {action:"load",batchId:"batch-1"};

describe("revision-aware workspace client", () => {
  it("learns revisions from compact save acknowledgements without consuming the caller response",async () => {
    let revision=1;
    const send=vi.fn(async (body:{action?:string;[key:string]:unknown})=>{
      if(body.action === "load") return response({ok:true,batch:record(revision)});
      if(body.expectedRevision !== revision) return conflict(revision);
      revision++;
      return response({ok:true,batch:{id:"batch-1",name:"Batch",revision,photoCount:40,updatedAt:"2026-12-08T00:00:00Z"}});
    });
    const client=new WorkspaceClient(send);await client.request(load);
    const acknowledged=await client.request(save("first"));
    expect(await acknowledged.json()).toMatchObject({ok:true,batch:{id:"batch-1",revision:2,photoCount:40}});
    expect((await client.request(save("second"))).status).toBe(200);
    expect(send.mock.calls.at(-1)?.[0].expectedRevision).toBe(2);
  });
  it("serializes queued same-tab saves using each successful revision",async () => {
    const backend=server(), client=new WorkspaceClient(backend.send);
    await client.request(load);
    const first=client.request(save("first")), second=client.request(save("second"));
    expect((await first).status).toBe(200);expect((await second).status).toBe(200);
    expect(backend.send.mock.calls.filter(([body]) => body.action==="save").map(([body]) => body.expectedRevision)).toEqual([1,2]);
    expect(backend.revision).toBe(3);expect(backend.value).toBe("second");
  });
  it("blocks a stale second client and stops its queued writes",async () => {
    const backend=server(), problem=vi.fn();
    const one=new WorkspaceClient(backend.send), two=new WorkspaceClient(backend.send,problem);
    await one.request(load);await two.request(load);await one.request(save("newer"));
    const before=backend.send.mock.calls.length;
    const stale=two.request(save("stale")), queued=two.request(save("also stale"));
    expect((await stale).status).toBe(409);expect((await queued).status).toBe(409);
    expect(backend.send).toHaveBeenCalledTimes(before+1);
    expect(backend.value).toBe("newer");expect(problem).toHaveBeenCalledWith(expect.objectContaining({code:"BATCH_CONFLICT"}));
  });
  it("never adopts a newer revision from list metadata alone",async () => {
    const backend=server(), one=new WorkspaceClient(backend.send), two=new WorkspaceClient(backend.send);
    await one.request(load);await two.request(load);await one.request(save("newer"));
    await two.request({action:"list"});
    expect((await two.request(save("stale"))).status).toBe(409);
    expect(backend.value).toBe("newer");
  });
  it("requires a successful full reload to unblock a conflicted batch",async () => {
    const backend=server(), one=new WorkspaceClient(backend.send), two=new WorkspaceClient(backend.send);
    await one.request(load);await two.request(load);await one.request(save("newer"));
    await two.request(save("stale"));
    backend.send.mockResolvedValueOnce(response({ok:false,error:"Storage is temporarily unavailable."},503));
    expect((await two.request(load)).status).toBe(503);
    const before=backend.send.mock.calls.length;
    expect((await two.request(save("still stale"))).status).toBe(409);
    expect(backend.send).toHaveBeenCalledTimes(before);
    const loaded=await (await two.request(load)).json();expect(loaded.batch.workspace.binPrefix).toBe("newer");
    expect((await two.request(save("after explicit reload"))).status).toBe(200);
    expect(backend.value).toBe("after explicit reload");
  });
  it("does not let a queued old save inherit an explicit reload's new revision",async () => {
    const backend=server(), client=new WorkspaceClient(backend.send);
    await client.request(load);
    const reloaded=client.request(load), oldSave=client.request(save("queued before reload"));
    expect((await reloaded).status).toBe(200);
    expect((await oldSave).status).toBe(409);
    expect(backend.value).toBe("loaded");
    expect((await client.request(save("new UI snapshot"))).status).toBe(200);
  });
  it("does not retry ambiguous network failures or advance a revision from an unreadable response",async () => {
    const backend=server(), client=new WorkspaceClient(backend.send);
    await client.request(load);
    backend.send.mockRejectedValueOnce(new Error("Response lost"));
    await expect(client.request(save("first"))).rejects.toThrow("Response lost");
    expect(backend.revision).toBe(1);
    backend.send.mockResolvedValueOnce(new Response("not JSON",{status:502}));
    expect((await client.request(save("second"))).status).toBe(502);
    expect((await client.request(save("third"))).status).toBe(200);
    expect(backend.send.mock.calls.at(-1)?.[0].expectedRevision).toBe(1);
  });
  it("surfaces a deleted batch and blocks queued stale saves",async () => {
    const backend=server(), problem=vi.fn(), client=new WorkspaceClient(backend.send,problem);
    await client.request(load);backend.remove();
    const first=client.request(save("deleted")), second=client.request(save("still deleted"));
    expect((await first).status).toBe(404);
    expect((await second).status).toBe(409);
    expect(backend.send).toHaveBeenCalledTimes(2);
    expect(problem).toHaveBeenCalledWith(expect.objectContaining({code:"BATCH_NOT_FOUND",batchId:"batch-1"}));
  });
  it("handles a non-JSON missing-batch response without losing the recovery notification",async () => {
    const backend=server(), problem=vi.fn(), client=new WorkspaceClient(backend.send,problem);
    await client.request(load);
    backend.send.mockResolvedValueOnce(new Response("Batch missing",{status:404}));
    expect((await client.request(save("gone"))).status).toBe(404);
    expect(problem).toHaveBeenCalledWith(expect.objectContaining({code:"BATCH_NOT_FOUND"}));
    expect((await client.request(save("still gone"))).status).toBe(409);
  });
  it("pauses queued writes after index failure until recovery and a successful full load",async () => {
    const backend=server(), problem=vi.fn(), client=new WorkspaceClient(backend.send,problem);
    await client.request(load);
    backend.send.mockResolvedValueOnce(response({ok:false,code:"BATCH_INDEX_UNAVAILABLE",error:"Recover batch list."},503));
    const first=client.request(save("first")), second=client.request(save("second"));
    expect((await first).status).toBe(503);expect((await second).status).toBe(503);
    expect(backend.send).toHaveBeenCalledTimes(2);
    backend.send.mockResolvedValueOnce(response({ok:true,batches:[record(1)],activeBatchId:"batch-1"}));
    await client.request({action:"recover"});
    expect((await client.request(save("not loaded"))).status).toBe(503);
    await client.request(load);
    expect((await client.request(save("loaded"))).status).toBe(200);
  });
});
