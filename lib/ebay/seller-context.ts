import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { boundedFetch } from "@/lib/network";
import { withWorkspaceLock, workspaceDataDirectory } from "@/lib/workspace-lock";
import { EBAY_TRADING } from "./config";
import { accessTokenFromCookie } from "./session";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const verified = new Map<string,{scope:string;expires:number}>();
const FAILURE = "Could not verify the connected eBay seller. No inventory changes were made. Retry the connection or save later.";

/** EIASToken is eBay's immutable user identifier, not an authorization token. */
export async function verifiedSellerScope(accessToken: string): Promise<string> {
  if (!accessToken) throw new Error(FAILURE);
  const key = digest(accessToken), cached = verified.get(key);
  if (cached && cached.expires > Date.now()) return cached.scope;
  let response: Response;
  try {
    // GetUser uses the generic Trading OAuth scope the application already requests.
    // Do not supply UserID: only the authenticated seller may establish ownership.
    response = await boundedFetch(EBAY_TRADING, {method:"POST",redirect:"error",headers:{
      "Content-Type":"text/xml;charset=utf-8", "X-EBAY-API-IAF-TOKEN":accessToken,
      "X-EBAY-API-CALL-NAME":"GetUser", "X-EBAY-API-SITEID":"0",
      "X-EBAY-API-COMPATIBILITY-LEVEL":"1489",
    },body:'<?xml version="1.0" encoding="utf-8"?><GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents"><DetailLevel>ReturnSummary</DetailLevel><OutputSelector>User.EIASToken</OutputSelector></GetUserRequest>'});
  } catch { throw new Error(FAILURE); }
  if (!response.ok) throw new Error(FAILURE);
  let xml: string;
  try { xml = await response.text(); }
  catch { throw new Error(FAILURE); }
  if (xml.length > 100_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error(FAILURE);
  const field = (name: string) => {
    const matches = [...xml.matchAll(new RegExp(`<(?:(?:[\\w-]+):)?${name}\\b[^>]*>([^<]*)<\\/(?:(?:[\\w-]+):)?${name}\\s*>`,"g"))];
    return matches.length === 1 ? matches[0][1].trim() : "";
  };
  if (!["Success","Warning"].includes(field("Ack"))) throw new Error(FAILURE);
  const id = field("EIASToken");
  if (!/^[A-Za-z0-9+/=_-]{8,2048}$/.test(id)) throw new Error(FAILURE);
  const scope = `seller-v1-${digest(id)}`;
  if (verified.size >= 100) verified.clear();
  verified.set(key,{scope,expires:Date.now()+30*60_000});
  return scope;
}

/** Bind only a cookie whose own token was verified, never discover other sellers' receipts. */
export async function sellerContext(accessToken: string, sealedCookie: string): Promise<{
  accountScope:string;legacyAccountScopes:string[];
}> {
  if (!sealedCookie) throw new Error(FAILURE);
  const accountScope = await verifiedSellerScope(accessToken);
  const legacy = digest(sealedCookie);
  return withWorkspaceLock(async () => {
    const directory = path.join(workspaceDataDirectory(),"ebay-seller-scopes");
    const file = path.join(directory,`${digest(accountScope)}.json`);
    let aliases: string[] = [];
    try {
      const saved = JSON.parse(await readFile(file,"utf8"));
      if (saved?.version !== 1 || saved.scope !== accountScope || !Array.isArray(saved.cookieScopes) ||
          saved.cookieScopes.some((s:unknown)=>typeof s!=="string" || !/^[a-f0-9]{64}$/.test(s)))
        throw new Error("Saved eBay seller ownership metadata is unreadable. Restore it from backup before saving.");
      aliases = [...new Set<string>(saved.cookieScopes)];
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!aliases.includes(legacy)) {
      aliases.push(legacy);
      await mkdir(directory,{recursive:true});
      const temp=`${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const out=await open(temp,"wx",0o600);
        try { await out.writeFile(JSON.stringify({version:1,scope:accountScope,cookieScopes:aliases}));await out.sync(); }
        finally { await out.close(); }
        await rename(temp,file);
      } finally { await unlink(temp).catch(()=>{}); }
    }
    return {accountScope,legacyAccountScopes:aliases};
  });
}

/** Capture an existing verified cookie's legacy binding before a reconnect replaces it. */
export async function preservePreviousSeller(sealedCookie: string | undefined): Promise<void> {
  if (!sealedCookie) return;
  try {
    const token=await accessTokenFromCookie(sealedCookie);
    if (token) await sellerContext(token,sealedCookie);
  } catch {
    // Expired/unverifiable old cookies never authorize adopting any prior inventory.
    // The fresh connection can still proceed and will establish its own identity.
  }
}
