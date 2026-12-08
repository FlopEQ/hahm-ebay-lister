import { NextRequest, NextResponse } from "next/server";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { guardApiRequest } from "@/lib/api-guard";
import { maxNumericSku, nextNumericSku, numericSkuValue } from "@/lib/sku";
import type { BatchCategory, SavedBatchMeta, SavedBatchRecord, SavedWorkspace } from "@/lib/types";
import { normalizeAiUsage } from "@/lib/ai-usage";
import { normalizeSavedPhotos } from "@/lib/photo-fingerprint";
import { withWorkspaceLock } from "@/lib/workspace-lock";
import { cleanupPhotoAssets, ensurePhotoCleanupStarted, protectSavedPhotoAssets } from "@/lib/photo-cleanup";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const DATA_DIR = process.env.WORKSPACE_DATA_DIR || path.join(process.cwd(), "data");
const LEGACY_WORKSPACE_FILE = path.join(DATA_DIR, "workspace.json");
const BATCH_DIR = path.join(DATA_DIR, "batches");
const INDEX_FILE = path.join(BATCH_DIR, "index.json");
const INDEX_BACKUP_FILE = `${INDEX_FILE}.bak`;
const SKU_STATE_FILE = path.join(DATA_DIR, "sku-state.json");
const PENDING_FILE = path.join(DATA_DIR, "workspace-transaction.json");
const BATCH_ID = /^[A-Za-z0-9_-]+$/;
const BATCH_CATEGORIES = new Set<BatchCategory>(["books", "dvd", "cd", "games", "other"]);
// Saved batches include AI-sized photos, so the supported budget must remain
// well above the former middleware 10 MiB limit. Hosts may choose a lower cap.
const configuredBodyBytes = Number(process.env.WORKSPACE_MAX_BODY_BYTES);
const MAX_WORKSPACE_BODY_BYTES = Number.isSafeInteger(configuredBodyBytes) &&
  configuredBodyBytes >= 16 * 1024 * 1024 && configuredBodyBytes <= 1024 * 1024 * 1024
  ? configuredBodyBytes : 512 * 1024 * 1024;

interface BatchIndex {
  version: 1;
  activeBatchId: string | null;
  lastCustomSkuNumber?: string;
  batches: SavedBatchMeta[];
}

type WorkspaceAction =
  | "list"
  | "load"
  | "save"
  | "create"
  | "rename"
  | "duplicate"
  | "archive"
  | "delete"
  | "clear"
  | "recover";

interface WorkspaceRequestBody {
  action?: WorkspaceAction;
  batchId?: string;
  name?: string;
  archived?: boolean;
  workspace?: unknown;
  expectedRevision?: number;
}
class WorkspaceBodyTooLargeError extends Error {}

async function readWorkspaceBody(req: NextRequest): Promise<WorkspaceRequestBody> {
  const length = req.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) throw new Error("Invalid content length.");
  if (length !== null && Number(length) > MAX_WORKSPACE_BODY_BYTES) throw new WorkspaceBodyTooLargeError();
  if (!req.body) throw new Error("Missing request body.");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_WORKSPACE_BODY_BYTES) {
        await reader.cancel();
        throw new WorkspaceBodyTooLargeError();
      }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const body = JSON.parse(Buffer.concat(chunks,size).toString("utf8")) as WorkspaceRequestBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid request.");
  if (body.action !== undefined && !["list","load","save","create","rename","duplicate","archive","delete","clear","recover"].includes(body.action))
    throw new Error("Invalid workspace action.");
  if (body.batchId !== undefined && (typeof body.batchId !== "string" || !BATCH_ID.test(body.batchId))) throw new Error("Invalid batch ID.");
  if (body.name !== undefined && typeof body.name !== "string") throw new Error("Invalid batch name.");
  if (body.action === "save" && !normalizeWorkspace(body.workspace)) throw new Error("Invalid workspace data. Photos and groups must be present as arrays.");
  return body;
}

class IndexUnavailableError extends Error {
  constructor() { super("The saved batch index cannot be read safely. Recover the batch index before saving; existing batch files have been retained."); }
}
class BatchConflictError extends Error {
  constructor(public readonly currentRevision?: number) {
    super("This batch changed in another tab or device. Your local edits have not been saved. Reload the saved batch before making further changes.");
  }
}
function revisionOf(record: Partial<SavedBatchMeta>): number {
  return Number.isSafeInteger(record.revision) && record.revision! > 0 ? record.revision! : 1;
}
function expectRevision(record: SavedBatchRecord, expected: unknown) {
  if (!Number.isSafeInteger(expected) || expected !== revisionOf(record)) throw new BatchConflictError(revisionOf(record));
}
function isMissing(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

function emptyWorkspace(initialSku = ""): SavedWorkspace {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    photos: [],
    binPrefix: initialSku,
    batchCategory: "other",
    step: "upload",
    groups: [],
    orphanIds: [],
    skuStart: 0,
  };
}

function lastNumericSkuInWorkspace(workspace: SavedWorkspace): string {
  let last = "";
  for (const group of workspace.groups) {
    last = maxNumericSku(last, numericSkuValue(group.sku));
  }
  return last;
}

function normalizeBatchCategory(value: unknown): BatchCategory {
  return typeof value === "string" && BATCH_CATEGORIES.has(value as BatchCategory)
    ? (value as BatchCategory)
    : "other";
}

function normalizeWorkspace(raw: unknown): SavedWorkspace | null {
  const w = raw as Partial<SavedWorkspace> | null;
  if (!w || typeof w !== "object" || Array.isArray(w) || w.version !== 1 ||
      !Array.isArray(w.photos) || !Array.isArray(w.groups) ||
      (w.orphanIds !== undefined && (!Array.isArray(w.orphanIds) || w.orphanIds.some(id => typeof id !== "string"))) ||
      w.groups.some(group => !group || typeof group !== "object" || Array.isArray(group) ||
        typeof group.id !== "string" || typeof group.sku !== "string" || typeof group.name !== "string" ||
        !Array.isArray(group.photoIds) || group.photoIds.some(id => typeof id !== "string"))) return null;
  return {
    version: 1,
    updatedAt: typeof w.updatedAt === "string" ? w.updatedAt : new Date().toISOString(),
    photos: normalizeSavedPhotos(w.photos),
    binPrefix: typeof w.binPrefix === "string" ? w.binPrefix : "",
    batchCategory: normalizeBatchCategory(w.batchCategory),
    step: w.step === "review" || w.step === "listings" ? w.step : "upload",
    groups: w.groups,
    // Older version-one workspaces may not contain an orphan list.
    orphanIds: w.orphanIds ?? [],
    skuStart: Number.isFinite(w.skuStart) ? Number(w.skuStart) : 0,
    aiUsage: normalizeAiUsage(w.aiUsage),
  };
}

function metaFromWorkspace(
  id: string,
  name: string,
  workspace: SavedWorkspace,
  existing?: Partial<SavedBatchMeta>
): SavedBatchMeta {
  return {
    id,
    revision: revisionOf(existing || {}),
    name: name.trim() || "Untitled batch",
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: workspace.updatedAt,
    archived: Boolean(existing?.archived),
    itemCount: workspace.groups.length,
    photoCount: workspace.photos.length,
    postedCount: workspace.groups.filter((g) => g.postStatus === "posted").length,
  };
}

function batchFile(id: string): string {
  if (!BATCH_ID.test(id)) throw new Error("Invalid batch ID.");
  return path.join(BATCH_DIR, `${id}.json`);
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const output = await open(tmp, "wx", 0o600);
    try { await output.writeFile(JSON.stringify(value), "utf8"); await output.sync(); }
    finally { await output.close(); }
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}

async function batchNames(): Promise<string[]> {
  try { return (await readdir(BATCH_DIR)).filter(name => name.endsWith(".json") && name !== "index.json"); }
  catch (error) { if (isMissing(error)) return []; throw error; }
}

async function skuHighWater(): Promise<string | null> {
  try {
    const state = JSON.parse(await readFile(SKU_STATE_FILE, "utf8"));
    if (state?.version !== 1 || typeof state.lastCustomSkuNumber !== "string" ||
        (state.lastCustomSkuNumber && !/^\d+$/.test(state.lastCustomSkuNumber))) throw new IndexUnavailableError();
    return state.lastCustomSkuNumber;
  } catch (error) { if (isMissing(error)) return null; throw new IndexUnavailableError(); }
}

async function ensureNoPendingTransaction() {
  try { await readFile(PENDING_FILE); }
  catch (error) { if (isMissing(error)) return; throw new IndexUnavailableError(); }
  throw new IndexUnavailableError();
}

async function beginBatchTransaction(record: SavedBatchRecord, deleting = false) {
  // A tiny durable marker avoids re-reading every saved photo on every
  // autosave while still detecting a crash between batch and index commits.
  await writeJson(PENDING_FILE,{version:1,operation:deleting ? "delete" : "write",batchId:record.id,lastCustomSkuNumber:
    maxNumericSku(await skuHighWater(),lastNumericSkuInWorkspace(record.workspace))});
}

async function readIndex(): Promise<BatchIndex> {
  await ensureNoPendingTransaction();
  await migrateLegacyWorkspace();
  try {
    const text = await readFile(INDEX_FILE, "utf8");
    const index = JSON.parse(text) as Partial<BatchIndex>;
    if (index?.version !== 1 || !Array.isArray(index.batches) ||
        (index.activeBatchId !== null && typeof index.activeBatchId !== "string") ||
        index.batches.some(b => !b || typeof b.id !== "string" || !BATCH_ID.test(b.id) ||
          typeof b.name !== "string" || typeof b.updatedAt !== "string") ||
        new Set(index.batches.map(b => b.id)).size !== index.batches.length) throw new IndexUnavailableError();
    const names = await batchNames();
    if (names.length !== index.batches.length || index.batches.some(b => !names.includes(`${b.id}.json`)))
      throw new IndexUnavailableError();
    const normalized: BatchIndex = {
      version: 1,
      activeBatchId: typeof index.activeBatchId === "string" ? index.activeBatchId : null,
      lastCustomSkuNumber: numericSkuValue(index.lastCustomSkuNumber ?? "") || undefined,
      batches: Array.isArray(index.batches) ? index.batches : [],
    };
    const persisted = await skuHighWater();
    let lastSku = maxNumericSku(normalized.lastCustomSkuNumber, persisted);
    // Existing installations get one bootstrap scan; subsequent reads touch
    // only small metadata files, irrespective of saved photo history size.
    if (persisted === null) {
      for (const batch of normalized.batches) {
        const record = await readBatch(batch.id);
        if (!record) throw new IndexUnavailableError();
        lastSku = maxNumericSku(lastSku,lastNumericSkuInWorkspace(record.workspace));
      }
      await writeJson(SKU_STATE_FILE,{version:1,lastCustomSkuNumber:lastSku});
    }
    normalized.lastCustomSkuNumber = lastSku || undefined;
    return normalized;
  } catch (error) {
    if (isMissing(error) && !(await batchNames()).length)
      return { version: 1, activeBatchId: null, batches: [], lastCustomSkuNumber: await skuHighWater() || undefined };
    throw new IndexUnavailableError();
  }
}

async function writeIndex(index: BatchIndex): Promise<void> {
  // The index is derived metadata only. Do not duplicate full photo payloads
  // when callers pass a SavedBatchRecord where SavedBatchMeta is expected.
  index.batches = index.batches.map(batch => {
    const {workspace: _workspace, ...meta} = batch as SavedBatchMeta & {workspace?: unknown};
    return meta;
  });
  index.batches.sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || b.updatedAt.localeCompare(a.updatedAt));
  index.lastCustomSkuNumber = maxNumericSku(index.lastCustomSkuNumber, await skuHighWater()) || undefined;
  await writeJson(SKU_STATE_FILE, {version:1,lastCustomSkuNumber:index.lastCustomSkuNumber || ""});
  try {
    const previous = JSON.parse(await readFile(INDEX_FILE,"utf8"));
    if (previous?.version === 1 && Array.isArray(previous.batches)) await writeJson(INDEX_BACKUP_FILE,previous);
  } catch (error) { if (!isMissing(error) && !(error instanceof SyntaxError)) throw error; }
  await writeJson(INDEX_FILE, index);
  await unlink(PENDING_FILE).catch(error => { if (!isMissing(error)) throw error; });
}

async function readBatch(id: string): Promise<SavedBatchRecord | null> {
  try {
    const raw = JSON.parse(await readFile(batchFile(id), "utf8"));
    const workspace = normalizeWorkspace(raw.workspace);
    if (!workspace || raw.id !== id || typeof raw.name !== "string" || !raw.name) throw new Error("The saved batch cannot be read safely.");
    if (raw.revision !== undefined && (!Number.isSafeInteger(raw.revision) || raw.revision < 1)) throw new Error("The saved batch revision cannot be read safely.");
    return {
      ...metaFromWorkspace(String(raw.id), String(raw.name), workspace, raw),
      workspace,
    };
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error("A saved batch cannot be read safely. Restore it from backup before continuing.");
  }
}

async function writeBatch(record: SavedBatchRecord): Promise<void> {
  await beginBatchTransaction(record);
  await writeJson(batchFile(record.id), record);
}

async function cleanupAfterWorkspaceChange() {
  try {
    const result = await cleanupPhotoAssets({dataDir:DATA_DIR});
    if (result.status === "paused") console.warn(`[photo-cleanup] ${result.error}`);
  } catch { console.warn("[photo-cleanup] Cleanup could not finish; it will retry."); }
}

async function saveWorkspaceToBatch(
  batchId: string,
  workspaceInput: unknown,
  name: string | undefined,
  expectedRevision: unknown,
): Promise<SavedBatchRecord> {
  const workspace = normalizeWorkspace(workspaceInput);
  if (!workspace) throw new Error("Invalid workspace data.");
  workspace.updatedAt = new Date().toISOString();
  const index = await readIndex();
  const existingMeta = index.batches.find((b) => b.id === batchId);
  const existingRecord = existingMeta ? await readBatch(batchId) : null;
  if (!existingRecord) throw new Error("Batch not found. Reload saved batches before saving.");
  expectRevision(existingRecord, expectedRevision);
  const assetIds = workspace.photos.flatMap(photo => photo.uploadAssetId ? [photo.uploadAssetId] : []);
  await protectSavedPhotoAssets(assetIds,DATA_DIR);
  const record: SavedBatchRecord = {
    ...metaFromWorkspace(
      batchId,
      name || existingMeta?.name || existingRecord?.name || "Untitled batch",
      workspace,
      existingMeta || existingRecord || undefined
    ),
    revision: revisionOf(existingRecord) + 1,
    workspace,
  };
  await writeBatch(record);
  index.activeBatchId = batchId;
  const lastSku = lastNumericSkuInWorkspace(workspace);
  if (lastSku) index.lastCustomSkuNumber = maxNumericSku(index.lastCustomSkuNumber, lastSku);
  index.batches = [record, ...index.batches.filter((b) => b.id !== batchId)];
  await writeIndex(index);
  if (existingRecord?.workspace.photos.some(photo => photo.uploadAssetId && !assetIds.includes(photo.uploadAssetId)))
    await cleanupAfterWorkspaceChange();
  return record;
}

async function migrateLegacyWorkspace(): Promise<void> {
  try {
    await readFile(INDEX_FILE, "utf8");
    return;
  } catch (error) {
    if (!isMissing(error)) throw new IndexUnavailableError();
  }
  if ((await batchNames()).length) throw new IndexUnavailableError();
  let text: string;
  try { text = await readFile(LEGACY_WORKSPACE_FILE, "utf8"); }
  catch (error) { if (isMissing(error)) return; throw new IndexUnavailableError(); }
  try {
    const legacy = normalizeWorkspace(JSON.parse(text));
    if (!legacy) throw new IndexUnavailableError();
    const id = crypto.randomUUID();
    legacy.updatedAt = new Date().toISOString();
    const record: SavedBatchRecord = {
      ...metaFromWorkspace(id, legacy.binPrefix ? `Batch ${legacy.binPrefix}` : "Migrated batch", legacy),
      workspace: legacy,
    };
    await writeBatch(record);
    await writeIndex({ version: 1, activeBatchId: id, batches: [record], lastCustomSkuNumber:lastNumericSkuInWorkspace(legacy) || undefined });
    await unlink(LEGACY_WORKSPACE_FILE);
  } catch { throw new IndexUnavailableError(); }
}

// Explicit recovery only: first validate every existing record, then replace
// the derived index. Batch files and their photos are never rewritten/deleted.
async function recoverIndex(): Promise<BatchIndex> {
  const names = await batchNames();
  const records: SavedBatchRecord[] = [];
  for (const name of names) {
    const id = name.slice(0,-5);
    if (!BATCH_ID.test(id)) throw new Error("An unknown batch file prevents safe index recovery. Restore storage from backup.");
    const record = await readBatch(id);
    if (!record) throw new Error("A batch disappeared during recovery. Retry after checking storage.");
    records.push(record);
  }
  const persistedSku = await skuHighWater();
  let last = persistedSku || "", watermarkKnown = persistedSku !== null;
  let pending: {version:number;lastCustomSkuNumber:string;operation?:string;batchId?:string} | undefined;
  try {
    pending=JSON.parse(await readFile(PENDING_FILE,"utf8"));
    if (pending?.version !== 1 || typeof pending.lastCustomSkuNumber !== "string" ||
        (pending.lastCustomSkuNumber && !/^\d+$/.test(pending.lastCustomSkuNumber))) throw new Error("The interrupted save marker cannot be read safely. Restore storage from backup.");
    last=maxNumericSku(last,pending.lastCustomSkuNumber);
    watermarkKnown=true;
  } catch (error) { if (!isMissing(error)) throw error; }
  for (const record of records) last = maxNumericSku(last,lastNumericSkuInWorkspace(record.workspace));
  // Keep the historical high-water mark, even if its highest-SKU batch was deleted.
  let indexedIds: string[] | null = null, indexMissing=false, backupPresent=false;
  for (const file of [INDEX_FILE,INDEX_BACKUP_FILE]) {
    try {
      const text=await readFile(file,"utf8");
      if (file===INDEX_BACKUP_FILE) backupPresent=true;
      const previous: unknown = JSON.parse(text);
      // Invalid metadata is evidence to retain for diagnosis, not an object
      // we can dereference or trust for historical SKU allocation.
      if (previous && typeof previous === "object" && !Array.isArray(previous)) {
        const candidate=previous as Partial<BatchIndex>;
        if (candidate.version === 1 && Array.isArray(candidate.batches) &&
            candidate.batches.every(b => b && typeof b.id === "string" && BATCH_ID.test(b.id)) &&
            (candidate.lastCustomSkuNumber === undefined ||
              typeof candidate.lastCustomSkuNumber === "string" && /^\d*$/.test(candidate.lastCustomSkuNumber))) {
          if (file===INDEX_FILE) indexedIds=candidate.batches.map(b=>b.id);
          last=maxNumericSku(last,candidate.lastCustomSkuNumber);
          watermarkKnown=true;
        }
      }
    } catch (error) {
      if (file===INDEX_FILE && isMissing(error)) indexMissing=true;
      if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (!watermarkKnown)
    throw new Error("The historical SKU counter cannot be recovered safely. Restore sku-state.json or an intact batch index backup before continuing.");
  if (!records.length) {
    const emptyInitialWrite = pending?.operation === "write" && indexMissing && !backupPresent;
    const completedFinalDelete = pending?.operation === "delete" && BATCH_ID.test(pending.batchId || "") &&
      indexedIds !== null && indexedIds.every(id => id === pending!.batchId);
    if (!emptyInitialWrite && !completedFinalDelete)
      throw new Error("No intact batch files were found. Restore the saved batch index from backup.");
  }
  const index: BatchIndex = {version:1,activeBatchId:records[0]?.id || null,batches:records,lastCustomSkuNumber:last || undefined};
  // Preserve the original index for manual diagnosis without making it look
  // like another saved batch to the photo-retention scanner.
  try {
    const original = await readFile(INDEX_FILE,"utf8");
    await mkdir(BATCH_DIR,{recursive:true});
    const output = await open(`${INDEX_FILE}.recovery-${crypto.randomUUID()}.bak`,"wx",0o600);
    try { await output.writeFile(original,"utf8"); await output.sync(); }
    finally { await output.close(); }
  } catch (error) { if (!isMissing(error)) throw error; }
  await writeIndex(index);
  return index;
}

function storageError(error: unknown): NextResponse {
  if (error instanceof IndexUnavailableError)
    return NextResponse.json({ok:false,code:"BATCH_INDEX_UNAVAILABLE",recoverable:true,error:error.message},{status:503});
  if (error instanceof BatchConflictError)
    return NextResponse.json({ok:false,code:"BATCH_CONFLICT",currentRevision:error.currentRevision,error:error.message},{status:409});
  return NextResponse.json({ok:false,error:error instanceof Error ? error.message : "Saved batch storage is unavailable."},{status:500});
}

async function createBatch(name?: string): Promise<SavedBatchRecord> {
  const index = await readIndex();
  const workspace = emptyWorkspace(nextNumericSku(index.lastCustomSkuNumber ?? ""));
  const id = crypto.randomUUID();
  const record: SavedBatchRecord = {
    ...metaFromWorkspace(id, name || "New batch", workspace),
    workspace,
  };
  await writeBatch(record);
  index.activeBatchId = id;
  index.batches = [record, ...index.batches];
  await writeIndex(index);
  return record;
}

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  // Never hold the global storage lock while waiting on a client's network
  // stream. Other tabs and photo uploads must remain usable during large saves.
  let body: WorkspaceRequestBody;
  try { body = await readWorkspaceBody(req); }
  catch (error) {
    if (error instanceof WorkspaceBodyTooLargeError)
      return NextResponse.json({ok:false,error:`This saved batch exceeds the server's ${Math.floor(MAX_WORKSPACE_BODY_BYTES / 1024 / 1024)} MiB request limit. Split it into smaller batches.`},{status:413});
    return NextResponse.json({ok:false,error:error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid request."},{status:400});
  }
  ensurePhotoCleanupStarted(DATA_DIR);
  try { return await withWorkspaceLock(() => workspaceRequest(body),DATA_DIR); }
  catch (error) { return storageError(error); }
}

async function workspaceRequest(body: WorkspaceRequestBody) {
  try {
    if (!body || typeof body !== "object") return NextResponse.json({ok:false,error:"Invalid request."},{status:400});
    const action = body.action || "load";
    if (action === "recover") {
      const recovered = await recoverIndex();
      return NextResponse.json({ok:true,batches:recovered.batches,activeBatchId:recovered.activeBatchId});
    }
    const index = await readIndex();

    if (action === "list") {
      return NextResponse.json({ ok: true, batches: index.batches, activeBatchId: index.activeBatchId });
    }

    if (action === "create") {
      const record = await createBatch(body.name);
      const nextIndex = await readIndex();
      return NextResponse.json({ ok: true, batch: record, batches: nextIndex.batches, activeBatchId: record.id });
    }

    const batchId = body.batchId || index.activeBatchId || index.batches[0]?.id || null;

    if (action === "load") {
      if (!batchId) {
        const record = await createBatch("New batch");
        const nextIndex = await readIndex();
        return NextResponse.json({ ok: true, batch: record, batches: nextIndex.batches, activeBatchId: record.id });
      }
      const record = await readBatch(batchId);
      if (!record) return NextResponse.json({ ok: false, error: "Batch not found." }, { status: 404 });
      index.activeBatchId = record.id;
      await writeIndex(index);
      return NextResponse.json({ ok: true, batch: record, batches: index.batches, activeBatchId: record.id });
    }

    if (!batchId) {
      return NextResponse.json({ ok: false, error: "Missing batch ID." }, { status: 400 });
    }

    if (action === "save") {
      if (!index.batches.some(b => b.id === batchId)) return NextResponse.json({ok:false,error:"Batch not found."},{status:404});
      const record = await saveWorkspaceToBatch(batchId, body.workspace, body.name, body.expectedRevision);
      const nextIndex = await readIndex();
      // Autosaves need a revision acknowledgement, not another copy of every
      // photo. Full snapshots remain available through load/create/duplicate.
      const metadata=metaFromWorkspace(record.id,record.name,record.workspace,record);
      return NextResponse.json({ ok: true, batch: metadata, batches: nextIndex.batches, activeBatchId: record.id });
    }

    const record = await readBatch(batchId);
    if (!record) return NextResponse.json({ ok: false, error: "Batch not found." }, { status: 404 });
    if (["rename","archive","duplicate","delete","clear"].includes(action)) expectRevision(record,body.expectedRevision);

    if (action === "rename") {
      record.name = body.name?.trim() || record.name;
      record.revision = revisionOf(record) + 1;
      await writeBatch(record);
      index.batches = index.batches.map((b) => (b.id === record.id ? { ...b, name: record.name,revision:record.revision } : b));
      await writeIndex(index);
      return NextResponse.json({ ok: true, batch: record, batches: index.batches, activeBatchId: index.activeBatchId });
    }

    if (action === "archive") {
      record.archived = body.archived !== false;
      record.revision = revisionOf(record) + 1;
      await writeBatch(record);
      index.batches = index.batches.map((b) => (b.id === record.id ? { ...b, archived: record.archived,revision:record.revision } : b));
      await writeIndex(index);
      return NextResponse.json({ ok: true, batch: record, batches: index.batches, activeBatchId: index.activeBatchId });
    }

    if (action === "duplicate") {
      const copyId = crypto.randomUUID();
      const copyWorkspace = { ...record.workspace, updatedAt: new Date().toISOString() };
      const copy: SavedBatchRecord = {
        ...metaFromWorkspace(copyId, body.name || `${record.name} copy`, copyWorkspace),
        workspace: copyWorkspace,
      };
      await writeBatch(copy);
      index.activeBatchId = copy.id;
      index.batches = [copy, ...index.batches];
      await writeIndex(index);
      return NextResponse.json({ ok: true, batch: copy, batches: index.batches, activeBatchId: copy.id });
    }

    if (action === "delete" || action === "clear") {
      await beginBatchTransaction(record,true);
      await unlink(batchFile(record.id)).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      index.batches = index.batches.filter((b) => b.id !== record.id);
      index.activeBatchId = index.batches[0]?.id || null;
      await writeIndex(index);
      await cleanupAfterWorkspaceChange();
      return NextResponse.json({ ok: true, batches: index.batches, activeBatchId: index.activeBatchId });
    }

    return NextResponse.json({ ok: false, error: "Unknown action." }, { status: 400 });
  } catch (e) { return storageError(e); }
}
