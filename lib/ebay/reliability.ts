import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_EBAY_PHOTOS } from "../photoSelection";
import type { PublishInput, PublishResult } from "./publish";

// Local development can prepare drafts without adding an access code.
const localSecret = randomBytes(32).toString("hex");
function reviewSecret() {
  const secret = process.env.SESSION_SECRET || process.env.APP_SECRET;
  if (!secret && process.env.NODE_ENV === "production")
    throw new Error("SESSION_SECRET or APP_SECRET is required for listing review.");
  return secret || localSecret;
}
export function signReview(categoryId: string, expiresAt: number): string {
  return createHmac("sha256", reviewSecret()).update(`${categoryId}:${expiresAt}`).digest("hex");
}
export function verifyReview(categoryId: string, expiresAt: number, signature: string): boolean {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 86400_000) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(signReview(categoryId, expiresAt), "hex"));
}

export function validatePublishInput(raw: unknown): asserts raw is PublishInput {
  if (!raw || typeof raw !== "object") throw new Error("Invalid listing request.");
  const input = raw as PublishInput;
  if (typeof input.sku !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/.test(input.sku))
    throw new Error("SKU must be 1–50 letters, numbers, dots, underscores or hyphens.");
  const l = input.listing;
  if (!l || typeof l !== "object" || typeof l.title !== "string" || !l.title.trim() || l.title.length > 80 ||
      typeof l.description !== "string" || !l.description.trim() || l.description.length > 15000)
    throw new Error("A title of 1–80 characters and a description of up to 15,000 characters are required.");
  if (typeof l.category_id !== "string" || !/^\d{1,20}$/.test(l.category_id))
    throw new Error("Prepare and review an eBay category before saving.");
  if (typeof l.ebay_condition !== "string" || !l.ebay_condition)
    throw new Error("Select an eBay condition before saving.");
  const price = typeof l.suggested_price === "string" ? Number(l.suggested_price) : l.suggested_price;
  if (price === undefined || !Number.isFinite(price) || price < 0.01 || price > 1_000_000)
    throw new Error("Enter a valid price between 0.01 and 1,000,000.");
  if (l.item_specifics !== undefined && (!l.item_specifics || typeof l.item_specifics !== "object" ||
      Array.isArray(l.item_specifics) || Object.keys(l.item_specifics).length > 100 ||
      Object.entries(l.item_specifics).some(([k,v]) => !k || k.length > 100 || typeof v !== "string" || v.length > 500)))
    throw new Error("Invalid item specifics.");
  for (const key of ["condition_notes", "category", "fulfillment_policy_id", "payment_policy_id", "return_policy_id"] as const)
    if (l[key] !== undefined && (typeof l[key] !== "string" || l[key]!.length > 3000))
      throw new Error(`Invalid ${key.replace(/_/g, " ")}.`);
  const dimensions = [l.package_length_in, l.package_width_in, l.package_height_in];
  const present = (v: unknown) => v !== undefined && v !== "";
  if (dimensions.filter(present).length > 0 && dimensions.filter(present).length !== 3)
    throw new Error("Enter all three package dimensions or leave them all blank.");
  for (const value of [l.package_weight_oz, ...dimensions])
    if (present(value) && (!Number.isFinite(Number(value)) || Number(value) <= 0))
      throw new Error("Package measurements must be positive numbers.");
  if (!Number.isInteger(input.expectedPhotoCount) || input.expectedPhotoCount! < 1 || input.expectedPhotoCount! > MAX_EBAY_PHOTOS ||
      !Array.isArray(input.imageUrls) || input.imageUrls.length !== input.expectedPhotoCount)
    throw new Error("Every selected photo must upload before saving to eBay.");
  if (typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(input.requestId))
    throw new Error("Missing save attempt ID. Reload the draft and try again.");
}

// Receipts use the existing server-data location. No photos or credentials are stored here.
// The exclusive SKU lock also protects separate app processes using this directory.
function operationDir() {
  return path.join(process.env.WORKSPACE_DATA_DIR || path.join(process.cwd(), "data"), "ebay-operations");
}
function scopeKey(input: PublishInput, accountScope = input.accountScope || "local") {
  return createHash("sha256").update(`${accountScope}:${input.sku}`).digest("hex");
}
function verifiedLegacyScopes(input: PublishInput): string[] {
  // Only server-verified cookie hashes are eligible; never scan other sellers
  // or adopt the unscoped local-development ownership namespace.
  return [...new Set((input.legacyAccountScopes || [])
    .filter(scope => typeof scope === "string" && /^[a-f0-9]{64}$/.test(scope) && scope !== input.accountScope))];
}
function operationFile(input: PublishInput, publish: boolean, accountScope?: string) {
  const key = createHash("sha256").update(`${scopeKey(input,accountScope)}:${input.requestId}:${publish}`).digest("hex");
  return path.join(operationDir(),`${key}.json`);
}
function operationFingerprint(input: PublishInput, publish: boolean) {
  return createHash("sha256").update(JSON.stringify({sku:input.sku,listing:input.listing,imageUrls:input.imageUrls,publish})).digest("hex");
}
export async function recordPendingPublish(input: PublishInput, offerId: string) {
  const file = operationFile(input,true), tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp,JSON.stringify({fingerprint:operationFingerprint(input,true),pendingOfferId:offerId}),"utf8");
  await rename(tmp,file);
}
function inventoryIdentity(product: any): string {
  return JSON.stringify({ title:product?.title, description:product?.description, imageUrls:product?.imageUrls });
}
export async function ownsInventory(input: PublishInput, product: unknown): Promise<boolean> {
  const identity = inventoryIdentity(product);
  for (const scope of [input.accountScope || "local", ...verifiedLegacyScopes(input)]) {
    try {
      const saved = JSON.parse(await readFile(path.join(operationDir(),`${scopeKey(input,scope)}.inventory.json`),"utf8"));
      // The stable receipt is authoritative when present. An older alias must
      // not revive ownership for a draft replaced under the stable identity.
      if (saved.identity !== identity) {
        if (scope === (input.accountScope || "local")) return false;
        continue;
      }
      if (scope !== (input.accountScope || "local")) await recordInventory(input,product);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}
export async function recordInventory(input: PublishInput, product: unknown): Promise<void> {
  const file = path.join(operationDir(),`${scopeKey(input)}.inventory.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp,JSON.stringify({identity:inventoryIdentity(product)}),"utf8");
  await rename(tmp,file);
}
export async function withPublishOperation(
  input: PublishInput, publish: boolean, run: () => Promise<PublishResult>,
): Promise<PublishResult> {
  const dir = operationDir();
  await mkdir(dir, { recursive: true });
  const fingerprint = operationFingerprint(input,publish);
  const file = operationFile(input,publish);
  delete input.reconcileOfferId;
  // Routes populate aliases only after verifying the current eBay seller.
  // Successful pre-upgrade publications remain idempotent across migration.
  for (const scope of [input.accountScope || "local", ...verifiedLegacyScopes(input)]) {
    try {
      const receipt = JSON.parse(await readFile(operationFile(input,publish,scope), "utf8"));
      if (receipt.fingerprint !== fingerprint) throw new Error("This attempt ID was used for different listing data. Start a new save attempt.");
      // A publication receipt is a durable confirmed outcome. A staged draft is
      // mutable on eBay: it may have been deleted, edited or published elsewhere.
      // Re-enter the SKU-locked staging path to validate current remote state.
      if (publish && receipt.result?.success) return receipt.result;
      if (typeof receipt.pendingOfferId === "string") input.reconcileOfferId = receipt.pendingOfferId;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return withSkuLock(input.sku,async () => {
    const result = await run();
    if (result.success) {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp,JSON.stringify({fingerprint,result,savedAt:new Date().toISOString()}),"utf8");
      await rename(tmp,file);
    }
    return result;
  });
}

type SkuLockOwner = {pid:number;token:string};
const lockRepairMessage = "The SKU save lock is unreadable. Stop all app processes, back up the data directory, and have an administrator remove the unreadable lock before restarting. Do not remove a lock while the app is running.";
async function skuLockOwner(file: string): Promise<SkuLockOwner | undefined> {
  let text: string;
  try { text=await readFile(file,"utf8"); }
  catch(error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;throw error; }
  try {
    const raw=JSON.parse(text);
    if (!Number.isSafeInteger(raw?.pid) || raw.pid <= 0) throw new Error();
    if (typeof raw.token === "string" && /^[a-f0-9-]{36}$/.test(raw.token)) return {pid:raw.pid,token:raw.token};
    // Old complete owners remain recoverable; their unchanged bytes supply a stable identity.
    if (raw.token === undefined && typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt))
      return {pid:raw.pid,token:createHash("sha256").update(text).digest("hex")};
  } catch { /* An unreadable owner cannot be assumed dead. */ }
  throw new Error(`${lockRepairMessage} Lock: ${file}`);
}
function skuOwnerDead(owner: SkuLockOwner): boolean {
  try { process.kill(owner.pid,0);return false; }
  catch(error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
async function releaseSkuLock(file: string, owner: SkuLockOwner): Promise<void> {
  const current=await skuLockOwner(file);
  if (current?.pid === owner.pid && current.token === owner.token) await unlink(file);
}
async function acquireSkuLock(file: string,owner: SkuLockOwner,depth=0): Promise<()=>Promise<void>> {
  if (depth >= 8) throw new Error("SKU lock recovery was repeatedly interrupted. Stop the app and ask an administrator to inspect the recovery locks before retrying.");
  const candidate=`${file}.${owner.token}.tmp`;
  const output=await open(candidate,"wx",0o600);
  try { try {await output.writeFile(JSON.stringify(owner));await output.sync();} finally {await output.close();} }
  catch(error) {await unlink(candidate).catch(()=>{});throw error;}
  try {
    for (let attempt=0;attempt<3;attempt++) {
      try {
        // Publish only a complete durable owner, never an empty visible lock.
        await link(candidate,file);
        return ()=>releaseSkuLock(file,owner);
      } catch(error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;}
      const observed=await skuLockOwner(file);
      if (!observed) continue;
      if (!skuOwnerDead(observed)) throw new Error("A save for this SKU is already running. Wait for it to finish before retrying.");
      // Recovery ownership is complete too. A dead recovery owner can itself be
      // recovered under a token-bound gate; unrelated/active owners are never deleted.
      const recoveryFile=path.join(path.dirname(file),`${createHash("sha256").update(`${path.basename(file)}:${observed.token}`).digest("hex")}.sku-recovery`);
      const releaseRecovery=await acquireSkuLock(recoveryFile,owner,depth+1);
      try {
        const current=await skuLockOwner(file);
        if (current?.pid === observed.pid && current.token === observed.token && skuOwnerDead(current)) await unlink(file);
      } finally {await releaseRecovery();}
    }
    throw new Error("This SKU's save lock changed during recovery. Retry after the current save finishes.");
  } finally {await unlink(candidate).catch(()=>{});}
}
export async function withSkuLock<T>(sku: string, run: () => Promise<T>): Promise<T> {
  const dir=operationDir();await mkdir(dir,{recursive:true});
  // SKU-wide serialization is intentionally shared across account cookies.
  const file=path.join(dir,`${createHash("sha256").update(sku).digest("hex")}.lock`);
  // Old app versions used an ownerless fixed gate; no process ownership can
  // be proven for it, so mixed-version recovery must not race that old code.
  try {await readFile(`${file}.recovery`);throw new Error(`${lockRepairMessage} Lock: ${file}.recovery`);}
  catch(error) {if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;}
  const release=await acquireSkuLock(file,{pid:process.pid,token:randomUUID()});
  try {return await run();} finally {await release();}
}
