// Real HTTP regression against an existing production build. No AI/eBay calls.
// Run after npm run build: node scripts/test-large-workspace.mjs
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, writeFile, mkdir, stat, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(path.join(tmpdir(), "lister-large-workspace-"));
const dataDirectory = path.join(scratch, "data");
const accessCode = randomUUID();
const MiB = 1024 * 1024;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;
const hash = value => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(canonical(value))).digest("hex");
const snapshot = workspace => {
  const { updatedAt: _updatedAt, ...content } = workspace;
  return hash(content);
};
const portProbe = createServer();
portProbe.listen(0, "127.0.0.1");
await once(portProbe, "listening");
const port = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  APP_SECRET: accessCode, WORKSPACE_DATA_DIR: dataDirectory };
for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_RU_NAME"])
  env[name] = ""; // Also prevent Next's dotenv loader from importing real local keys.
let server;
let logs = "";
let lastServerError;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const child = server;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const stopped = await Promise.race([exited.then(() => true), delay(5000).then(() => false)]);
  if (!stopped) { child.kill("SIGKILL"); await exited; }
  server = undefined;
}

async function startServer() {
  lastServerError = undefined;
  server = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)],
    { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", chunk => { logs += chunk.toString(); });
  server.stderr.on("data", chunk => { logs += chunk.toString(); });
  server.on("error", error => { lastServerError = error; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (lastServerError) throw lastServerError;
    if (server.exitCode !== null) throw new Error("Production server exited before startup. Inspect the isolated server log.");
    try {
      const response = await fetch(base, { signal: AbortSignal.timeout(1000) });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch { /* wait for this test's server to listen */ }
    await delay(200);
  }
  throw new Error("Production server did not start within the test startup budget.");
}

async function request(body, authenticated = true) {
  const response = await fetch(base + "/api/workspace", {
    method: "POST", headers: { "Content-Type": "application/json", ...(authenticated ? { "x-app-secret": accessCode } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Non-JSON workspace response (HTTP ${response.status}): ${text.slice(0, 160)}`); }
  return { response, data };
}

function assertApiHeaders(response) {
  assert.ok(response.headers.get("content-type")?.startsWith("application/json"), "Workspace responses must remain JSON");
  assert.equal(response.headers.get("content-security-policy"), null, "Workspace requests must bypass HTML nonce middleware");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", "Static security headers must remain");
  assert.equal(response.headers.get("x-frame-options"), "DENY", "Static frame protection must remain");
}

async function assertSlowUploadDoesNotLockStorage() {
  const upload = httpRequest(base + "/api/workspace", {
    method: "POST", headers: { "Content-Type": "application/json", "x-app-secret": accessCode },
  });
  const completed = new Promise((resolve, reject) => {
    upload.on("response", response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
    upload.on("error", reject);
  });
  // Observe rejection immediately even if the independent request is pending.
  completed.catch(() => {});
  upload.setTimeout(20_000, () => upload.destroy(new Error("Slow-upload regression timed out")));
  upload.write('{"action":');
  await delay(200);
  try {
    const started = Date.now();
    const independent = await request({ action: "list" });
    assert.equal(independent.response.status, 200, "An arriving body must not lock unrelated batch requests");
    assert.ok(Date.now() - started < 10_000, "An unrelated request must finish before the storage-lock timeout");
  } finally {
    upload.end('"list"}');
    assert.equal(await completed, 200, "The slow request must complete normally once its body arrives");
  }
}

async function makeWorkspace() {
  // A valid noisy JPEG approximates a detailed photo; the payload is photo data,
  // not arbitrary padding. Reused image bytes make fixture generation bounded.
  const pixels = Buffer.alloc(768 * 768 * 3);
  let state = 0x18273645;
  for (let i = 0; i < pixels.length; i++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    pixels[i] = state & 255;
  }
  const image = await sharp(pixels, {raw:{width:768,height:768,channels:3}}).jpeg({quality:65}).toBuffer();
  const thumbnail = await sharp(image).resize({width:360,height:360,fit:"inside"}).jpeg({quality:50}).toBuffer();
  const data = image.toString("base64"), previewUrl = `data:image/jpeg;base64,${thumbnail.toString("base64")}`;
  const count = Math.max(40, Math.ceil(13 * MiB / (data.length + previewUrl.length)));
  assert.ok(count <= 80, "Fixture must remain within a realistic batch size");
  const photos = Array.from({length:count}, (_, i) => ({id:`large-photo-${i}`,mediaType:"image/jpeg",data,previewUrl}));
  const groups = Array.from({length:Math.ceil(count/5)}, (_, i) => ({
    id:`large-group-${i}`,sku:String(700001+i),name:`Large test book ${i+1}`,
    photoIds:photos.slice(i*5,i*5+5).map(photo=>photo.id),status:"done",postStatus:"idle",
    listing:{title:`Test book ${i+1}`,description:`Description with notes, Unicode café, and end marker ${i}.`,
      category:"book",category_id:"267",condition:"GOOD",ebay_condition:"USED_GOOD",suggested_price:10+i,
      item_specifics:{Author:`Test author ${i}`,ISBN:"080442957X"}},
    ebayUpload:{fingerprint:`isolated-fixture-${i}`,receipts:[{index:0,url:`https://i.ebayimg.com/fixture-${i}.jpg`}]},
    ebayAttempt:{id:`isolated-attempt-${i}`,fingerprint:`isolated-attempt-fingerprint-${i}`},
    postWarnings:["Isolated production regression fixture; never publish this item."],
  }));
  return {version:1,updatedAt:new Date().toISOString(),photos,groups,binPrefix:"700001",batchCategory:"books",step:"listings",orphanIds:[],skuStart:0};
}

let result;
try {
  await stat(path.join(root, ".next/BUILD_ID"));
  const workspace = await makeWorkspace();
  const expected = snapshot(workspace);
  const requestBody = {action:"save",batchId:"not-yet-created",expectedRevision:1,name:"Large production regression",workspace};
  const unauthorizedBody = JSON.stringify(requestBody);
  let payloadBytes = Buffer.byteLength(unauthorizedBody);
  assert.ok(payloadBytes > 12 * MiB, `Fixture must exceed both 10 and 12 MiB; got ${payloadBytes}`);

  await startServer();
  const firstHtml = await fetch(base), secondHtml = await fetch(base);
  const firstNonce = firstHtml.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1];
  const secondNonce = secondHtml.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1];
  const markup = await firstHtml.text(); await secondHtml.arrayBuffer();
  assert.ok(firstNonce && secondNonce && firstNonce !== secondNonce, "HTML CSP nonces must remain fresh");
  assert.ok(markup.includes(`nonce="${firstNonce}"`), "HTML scripts must retain the matching CSP nonce");

  const denied = await request(unauthorizedBody, false);
  assert.equal(denied.response.status, 401);
  assert.equal(denied.data.code, "ACCESS_CODE_REQUIRED");
  await assert.rejects(stat(path.join(dataDirectory,"batches")), error=>error.code==="ENOENT");

  const initial = await request({action:"create",name:"Large production regression"});
  assert.equal(initial.response.status,200); assert.equal(initial.data.batch.revision,1);
  await assertSlowUploadDoesNotLockStorage();
  const id=initial.data.batch.id;
  requestBody.batchId=id;
  payloadBytes=Buffer.byteLength(JSON.stringify(requestBody));
  const saved=await request(requestBody);
  assert.equal(saved.response.status,200,`Large save failed: ${JSON.stringify(saved.data).slice(0,200)}`);
  assert.equal(saved.data.batch.revision,2);
  assertApiHeaders(denied.response);
  assertApiHeaders(saved.response);
  assert.equal(saved.data.batch.workspace,undefined,"A save acknowledgement must not echo the photo workspace");
  const saveResponseBytes=Buffer.byteLength(JSON.stringify(saved.data));
  assert.ok(saveResponseBytes < 4096,"A save acknowledgement for this batch must remain compact");
  const file=path.join(dataDirectory,"batches",id+".json");
  assert.equal(snapshot(JSON.parse(await readFile(file,"utf8")).workspace),expected,"Saved storage must preserve every photo, group and receipt byte");
  const diskBefore=hash(await readFile(file,"utf8"));

  const conflict=await request(requestBody);
  assert.equal(conflict.response.status,409);assert.equal(conflict.data.code,"BATCH_CONFLICT");
  assert.equal(hash(await readFile(file,"utf8")),diskBefore,"Stale oversized save must not change the batch");
  const malformed=await request(JSON.stringify({...requestBody,expectedRevision:2}).slice(0,-1));
  assert.equal(malformed.response.status,400);
  assert.equal(hash(await readFile(file,"utf8")),diskBefore,"Malformed oversized JSON must not change the batch");
  const incomplete=await request({action:"save",batchId:id,expectedRevision:2,workspace:{version:1}});
  assert.equal(incomplete.response.status,400,"Incomplete workspace collections must be rejected");
  assert.equal(hash(await readFile(file,"utf8")),diskBefore,"Incomplete workspace must not erase saved photos or groups");

  const loaded=await request({action:"load",batchId:id});
  assert.equal(loaded.response.status,200);assert.equal(loaded.data.batch.revision,2);
  assert.equal(snapshot(loaded.data.batch.workspace),expected,"Reload must preserve the entire photo batch");
  assertApiHeaders(loaded.response);
  await stopServer();
  await startServer();
  const restarted=await request({action:"load",batchId:id});
  assert.equal(restarted.response.status,200);assert.equal(restarted.data.batch.revision,2);
  assert.equal(snapshot(restarted.data.batch.workspace),expected,"Server restart must preserve the entire batch");
  assert.ok(!/Request body exceeded/i.test(logs),"Production server must not emit middleware body-truncation warnings");
  result={passed:true,payloadBytes,saveResponseBytes,mebibytes:Number((payloadBytes/MiB).toFixed(2)),photos:workspace.photos.length,
    revision:restarted.data.batch.revision,checks:["unauthorized large request rejected without writes","slow arriving body does not lock storage","save/reload byte integrity","stale revision protection","malformed JSON protection","incomplete workspace cannot erase saved data","restart durability","HTML CSP nonces","static security headers","no middleware truncation warnings"],
    workspaceHash:expected,scratch};
} finally {
  await stopServer();
  await mkdir(scratch,{recursive:true});
  await writeFile(path.join(scratch,"server.log"),logs,"utf8");
  if(result) await writeFile(path.join(scratch,"result.json"),JSON.stringify(result,null,2)+"\n");
  else console.error(`Isolated production test failed. Diagnostic log: ${path.join(scratch,"server.log")}`);
  if(result && process.env.KEEP_WORKSPACE_TEST_ARTIFACTS !== "1") {
    const target=path.resolve(scratch);
    assert.equal(path.dirname(target),path.resolve(tmpdir()),"Cleanup must remain inside the test temp directory");
    assert.ok(path.basename(target).startsWith("lister-large-workspace-"),"Cleanup must target this test's own mkdtemp directory");
    await rm(target,{recursive:true,force:true});
    result.scratch="removed after successful verification";
  }
}
console.log(JSON.stringify(result,null,2));
