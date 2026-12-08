import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { withSkuLock } from "@/lib/ebay/reliability";

let directory:string;
beforeEach(async()=>{
  directory=await mkdtemp(path.join(tmpdir(),"sku-lock-regression-"));
  vi.stubEnv("WORKSPACE_DATA_DIR",directory);
  await mkdir(path.join(directory,"ebay-operations"));
});
afterEach(async()=>{
  vi.restoreAllMocks();vi.unstubAllEnvs();
  // Unique mkdtemp fixture only, never the app's actual data directory.
  await rm(directory,{recursive:true,force:true});
});
const file=(sku="BOOK-1")=>path.join(directory,"ebay-operations",createHash("sha256").update(sku).digest("hex")+".lock");
const owner=(pid:number)=>({pid,token:randomUUID()});
const recoveryFile=(current:string,token:string)=>path.join(path.dirname(current),createHash("sha256").update(`${path.basename(current)}:${token}`).digest("hex")+".sku-recovery");
function deadOwners(...pids:number[]) {
  vi.spyOn(process,"kill").mockImplementation(pid=>{
    if(pids.includes(pid))throw Object.assign(new Error("Dead fixture owner"),{code:"ESRCH"});
    return true;
  });
}
describe("crash-safe SKU save locking",()=>{
  it("exposes complete owner metadata before running and removes owned artifacts",async()=>{
    expect(await withSkuLock("BOOK-1",async()=>{
      const saved=JSON.parse(await readFile(file(),"utf8"));
      expect(saved.pid).toBe(process.pid);expect(saved.token).toMatch(/^[a-f0-9-]{36}$/);
      return "saved";
    })).toBe("saved");
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it("recovers a dead owner and a dead token-bound recovery owner",async()=>{
    const old=owner(987654),gate=owner(987655);deadOwners(old.pid,gate.pid);
    await writeFile(file(),JSON.stringify(old));
    await writeFile(recoveryFile(file(),old.token),JSON.stringify(gate));
    const run=vi.fn(async()=>"saved");
    expect(await withSkuLock("BOOK-1",run)).toBe("saved");expect(run).toHaveBeenCalledTimes(1);
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it("preserves an active recovery owner instead of deleting its gate",async()=>{
    const old=owner(987654),active=owner(process.pid);deadOwners(old.pid);
    await writeFile(file(),JSON.stringify(old));
    const recovery=recoveryFile(file(),old.token);await writeFile(recovery,JSON.stringify(active));
    const run=vi.fn();await expect(withSkuLock("BOOK-1",run)).rejects.toThrow(/running/i);
    expect(run).not.toHaveBeenCalled();expect(JSON.parse(await readFile(file(),"utf8"))).toEqual(old);
    expect(JSON.parse(await readFile(recovery,"utf8"))).toEqual(active);
  });
  it("recovers complete pre-upgrade dead-owner metadata",async()=>{
    deadOwners(987654);
    await writeFile(file(),JSON.stringify({pid:987654,startedAt:0}));
    expect(await withSkuLock("BOOK-1",async()=>"saved")).toBe("saved");
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it("never races a pre-upgrade ownerless recovery gate",async()=>{
    deadOwners(987654);
    await writeFile(file(),JSON.stringify({pid:987654,startedAt:0}));
    await writeFile(`${file()}.recovery`,"");
    const run=vi.fn();
    await expect(withSkuLock("BOOK-1",run)).rejects.toThrow(/Stop all app processes.*administrator/i);
    expect(run).not.toHaveBeenCalled();
    expect(await readFile(`${file()}.recovery`,"utf8")).toBe("");
  });
  it("recovers several interrupted gates with bounded filename lengths",async()=>{
    const pids=[987651,987652,987653,987654,987655];deadOwners(...pids);
    let current=file();
    for(const pid of pids) {
      const previous=owner(pid);await writeFile(current,JSON.stringify(previous));
      current=recoveryFile(current,previous.token);
      expect(path.basename(current).length).toBeLessThan(100);
    }
    expect(await withSkuLock("BOOK-1",async()=>"saved")).toBe("saved");
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it.each(["", "{broken", JSON.stringify({pid:0}), JSON.stringify({pid:987654,token:"bad"})])(
    "keeps unreadable legacy locks fail-closed with explicit repair guidance %#",async text=>{
      await writeFile(file(),text);const run=vi.fn();
      await expect(withSkuLock("BOOK-1",run)).rejects.toThrow(/Stop all app processes.*back up.*administrator/i);
      expect(run).not.toHaveBeenCalled();expect(await readFile(file(),"utf8")).toBe(text);
    });
  it("rejects concurrent work for the same SKU but permits another SKU",async()=>{
    let release!:()=>void,entered!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
    const first=withSkuLock("BOOK-1",async()=>{entered();await gate;});await started;
    try {
      await expect(withSkuLock("BOOK-1",async()=>{})).rejects.toThrow(/running/i);
      expect(await withSkuLock("BOOK-2",async()=>"separate")).toBe("separate");
    } finally {release();await first;}
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it("releases the lock on an operation failure without suppressing the failure",async()=>{
    await expect(withSkuLock("BOOK-1",async()=>{throw new Error("Save failed");})).rejects.toThrow("Save failed");
    expect(await readdir(path.dirname(file()))).toEqual([]);
  });
  it("never releases a replacement owner's lock",async()=>{
    const replacement=owner(process.pid);
    await withSkuLock("BOOK-1",async()=>{await writeFile(file(),JSON.stringify(replacement));});
    expect(JSON.parse(await readFile(file(),"utf8"))).toEqual(replacement);
  });
});
