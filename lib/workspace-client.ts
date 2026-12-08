import type { SavedBatchMeta } from "./types";

export interface WorkspaceProblem { code: string; error: string; batchId?: string }
type RequestBody = { action?: string; batchId?: string; [key: string]: unknown };
const mutations = new Set(["save", "rename", "archive", "duplicate", "delete", "clear"]);
const writes = new Set([...mutations,"create"]);

/** Serialize this browser's writes while retaining the revision it actually loaded. */
export class WorkspaceClient {
  private tail: Promise<unknown> = Promise.resolve();
  private revisions = new Map<string, number>();
  private conflicts = new Map<string, WorkspaceProblem>();
  private snapshots = new Map<string, number>();
  private storageProblem: WorkspaceProblem | null = null;
  private recovered = false;
  constructor(private send: (body: RequestBody) => Promise<Response>,
    private onProblem: (problem: WorkspaceProblem) => void = () => {}) {}

  request(body: RequestBody): Promise<Response> {
    const queuedSnapshot = body.batchId ? this.snapshots.get(body.batchId) || 0 : 0;
    const run = async () => {
      const action = body.action || "load";
      const batchId = body.batchId;
      if (this.storageProblem && writes.has(action))
        return Response.json({ok:false,...this.storageProblem},{status:503});
      const conflict = batchId && mutations.has(action) ? this.conflicts.get(batchId) : undefined;
      if (conflict) return Response.json({ok:false,...conflict},{status:409});
      // A mutation queued against the old UI must not inherit a fresh load's
      // revision and thereby overwrite the snapshot the user just reloaded.
      if (batchId && mutations.has(action) && queuedSnapshot !== (this.snapshots.get(batchId) || 0))
        return Response.json({ok:false,code:"BATCH_SNAPSHOT_CHANGED",error:"This save was queued before the batch was reloaded and was not applied."},{status:409});
      const payload = {...body};
      if (batchId && mutations.has(action)) payload.expectedRevision = this.revisions.get(batchId);
      const response = await this.send(payload);
      const data = await response.clone().json().catch(() => null);
      const missing = response.status === 404 && batchId && (mutations.has(action) || action === "load");
      if (data?.code === "BATCH_CONFLICT" || data?.code === "BATCH_INDEX_UNAVAILABLE" || missing) {
        const problem = {code:missing ? "BATCH_NOT_FOUND" : data.code,
          error:missing ? "This batch no longer exists on the server. Your browser edits were kept. Download a copy before loading another saved batch." : data.error,batchId};
        if (batchId && data?.code === "BATCH_CONFLICT") this.conflicts.set(batchId,problem);
        if (batchId && missing) this.conflicts.set(batchId,problem);
        if (problem.code === "BATCH_INDEX_UNAVAILABLE") { this.storageProblem=problem;this.recovered=false; }
        this.onProblem(problem);
      }
      // List metadata must never advance the revision of an old browser snapshot.
      // Save acknowledgements are metadata-only; only explicit load responses
      // replace a browser snapshot and advance its generation.
      const record = response.ok && data?.ok ? data.batch as SavedBatchMeta | undefined : undefined;
      if (record?.id && Number.isSafeInteger(record.revision)) {
        this.revisions.set(record.id,record.revision!);
        this.conflicts.delete(record.id);
        if (action === "load") {
          this.snapshots.set(record.id,(this.snapshots.get(record.id) || 0)+1);
          if (this.recovered) { this.storageProblem=null;this.recovered=false; }
        }
      }
      if (response.ok && data?.ok && action === "recover") this.recovered=true;
      if (response.ok && data?.ok && (action === "delete" || action === "clear") && batchId) {
        this.revisions.delete(batchId); this.conflicts.delete(batchId);
      }
      return response;
    };
    const response = this.tail.then(run,run);
    this.tail = response.catch(() => {});
    return response;
  }
}
