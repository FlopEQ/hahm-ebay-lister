# AI eBay Lister: server setup

This package contains the updated source application, not a prebuilt executable.
Build it on the destination server so dependencies match that server's operating system.
Node.js 22 or a compatible newer version, npm, and persistent writable local storage
with hard-link support (NTFS on Windows) are required.

## New installation

1. Extract the zip. Open a terminal in its `ai-ebay-lister` folder.
2. Create `.env` by copying `.env.example` (Linux: `cp .env.example .env`; Windows PowerShell: `Copy-Item .env.example .env`).
3. Edit `.env`. Select `AI_PROVIDER=openai` or `anthropic` and add that provider's API key.
   Set `APP_SECRET` to an access code. Production API requests require it.
   For eBay, set `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, and `EBAY_RU_NAME` from the same Production keyset.
   Set `SESSION_SECRET` to a random secret of at least 32 characters. Generate one with:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   Set `APP_URL=https://your-domain.example` to your own public HTTPS hostname.
   If you have no enabled eBay inventory location, set `EBAY_LOCATION_POSTAL_CODE` to your actual shipping ZIP.
4. Install, build, and start:

```sh
npm ci
npm run build
npm start
```

The app listens on port **3001**. Keep it running with your server's service manager if it must survive terminal closure or reboot.
For verification after building: `npm test` and `npm run typecheck`.

## Higher-resolution eBay photos

New photos keep a separate bounded JPEG up to 2400 pixels for eBay, without
upscaling small originals. AI analysis stays at 1024 pixels and sorting uses
360-pixel thumbnails, so larger listing photos do not enlarge AI requests.
Single-item listings, including books, support up to 24 selected photos.

Photo uploads now use eBay's Media API and the existing inventory permission.
Confirmed upload receipts are preserved on interruption, and creating photos
is never automatically retried after an uncertain response. Review the item
and retry the unfinished upload when ready.

Higher-resolution JPEGs are stored privately under data/photo-assets/ (or that
folder within WORKSPACE_DATA_DIR). Back up the entire data folder: batch JSON
alone cannot restore these photos. Duplicated batches share immutable photos;
unused photos are removed after a seven-day grace period. Active, archived,
duplicated, and legacy saved batches protect all photos they reference, even
after the items are posted to eBay. Reusing a photo resets its cleanup age.

Cleanup begins after the first authenticated app use following a restart and
checks hourly while the server runs. Removing a saved photo reference or
deleting a batch also triggers a scan. Unreadable batch files or cleanup
metadata pause deletion. Newly imported, unsaved photos get the same grace
period. Cleanup is not a deleted-batch undo feature; keep backups.

Back up all of data/, including photo-cleanup.json, together. These checks
run within the app and require ordinary local storage directories; no external
scheduled task or cloud service is needed.

Old batches keep their existing resolution and upload receipts. Add the
original photos again to get higher-resolution uploads on those items.
An unreadable or missing saved JPEG stops the upload rather than lowering
photo quality. No apparel pricing or cloud storage changes are included.

## Balanced Claude and cost tracking

With AI_PROVIDER=anthropic, choose Recommended default for both selectors under
Model Settings to use Sonnet 5.5 for sorting and listing writing. Explicit saved
choices from an earlier version are preserved until you change them.
Classification and specifics also use Sonnet 5.5. Sonnet extraction has no
up-front thinking, retries stay on the chosen model, and no automatic premium
escalation occurs. Opus 5.5 remains a manual option for difficult items; Haiku
sorting is an optional trial whose accuracy should be compared on your photos.

The app shows estimated AI cost per item and per batch using reported token
and cache usage. Missing usage or unknown prices display Unavailable. Estimates
use standard global list prices as of October 8, 2026, not invoice totals. Old
batches have no retroactive estimates; a lost response can still be billed.

Update the application source and both dependency files from this release,
then reinstall and rebuild. Keep your .env and data directory. This release
needs the updated Anthropic SDK included in package-lock.json.

## Cloudflare Tunnel and eBay

- Public hostname: `your-domain.example`
- Path: leave blank
- Service type: **HTTP**
- Service URL: `localhost:3001` (or `127.0.0.1:3001`)
- Full local service: `http://127.0.0.1:3001`

Use localhost only if cloudflared runs on the same server as this app.
Visitors use the public HTTPS address. The direct local app does not serve HTTPS on port 3001.
Keep your existing tunnel if it is already configured correctly; Caddy is unnecessary for this direct tunnel route.

Configure the app's corresponding eBay RuName with OAuth:

- Accepted URL: `https://your-domain.example/api/ebay/callback`
- Declined URL: `https://your-domain.example/?ebay=declined`
- Privacy URL: `https://your-domain.example/privacy`

Open the public HTTPS address and use Connect eBay from that same address.
Restart the app after changing environment variables.
To publish: Prepare for eBay, review category/condition/specifics, then stage or publish.

## Updating an existing installation

Stop the existing app and back up its folder first. Extract this release into a new folder.
Copy your existing `.env` and entire `data/` directory into the new folder, or set
`WORKSPACE_DATA_DIR` to the existing persistent data directory. Keep the same
`SESSION_SECRET` if retaining the browser's encrypted eBay connection.
Confirm `APP_URL` matches the public HTTPS hostname, then run the installation commands above.
Do not copy Windows `node_modules` or `.next` to a Linux server; install and build there.
Retain the old folder until the new installation is verified.

## Included and excluded

Source code, locked dependencies, tests, license, README, and a placeholder-only environment example are included.
Real `.env` files, credentials, saved photos/batches, node_modules, build output, machine-specific Caddy configuration,
and the Windows Caddy executable are excluded. Your original project files are unchanged by packaging.

Back up `.env` and the persistent data directory securely. Saved batches and operation receipts require
writable persistent storage; this package does not add cloud background drafting or multi-server coordination.
Release verification includes automated tests, TypeScript checks, and a production build.
Production response headers and all rendered script nonces were also verified on a running copy.
This release includes Anthropic SDK 0.132.1, Next.js 15.5.27, sharp 0.35.5,
source-map-js 1.2.2, and Vitest 4.1.11. The dependency audit reported zero known
vulnerabilities on October 8, 2026.
Those tests used mocked external services; they do not certify live seller-account configuration.

## Automatic shipping, payment, and return policies

The app automatically selects Free - Media Mail, Managed Payments, and Default
Return Policy from the connected seller's policies. Each listing can override
these selections. Explicit selections in saved listings stay unchanged.

To change defaults for everyone using this server, set the corresponding
EBAY_DEFAULT_FULFILLMENT_POLICY_NAME, EBAY_DEFAULT_PAYMENT_POLICY_NAME, and
EBAY_DEFAULT_RETURN_POLICY_NAME in your environment file, then restart the app.
Use exact names. Alternatively set the matching _ID variables (see .env.example);
IDs take precedence over names. Missing or ambiguous configured defaults require
manual selection rather than silently choosing a different policy. If only one
policy exists and no override is configured, it is automatically selected.

Changing defaults does not update offers already staged on eBay. Stage those
items again after reviewing their selected policies if a change is intended.

## Reliability update: version 2026.12.02 (1.1.0)

Back up the whole data directory and your environment settings before upgrading.
Install this entire release, run npm ci and npm run build, then restart the app.
Refresh every open browser tab after upgrading: older clients cannot safely save
because they do not send the new batch revision. The version appears above the
batch controls, including when this application was installed from a ZIP.

Saved batches now reject changes from stale tabs/devices. If a conflict occurs,
automatic saving pauses and browser edits remain available. Use Download browser
edits before Reload saved batch to retain a local copy. That JSON is a recovery
copy containing listing data and photo references; it does not embed the private
high-resolution photo assets. Keep your full data-directory backup as well.

If the batch index is missing or corrupt, saving stops instead of starting an
empty workspace. Recover batch list and reload validates the surviving batch
files, backs up the damaged index, and rebuilds its metadata. It does not delete
batch or photo files. A corrupt individual batch or SKU high-water file still
requires restoration from a known-good backup; do not delete it to bypass errors.

Photo failures retain all confirmed indexed upload receipts. A manual retry
uploads only the unfinished photos, maintaining the original cover and order.
Unconfirmed create requests are not automatically retried. Legacy saved upload
receipts are read as an ordered prefix and preserved.

Fingerprinting works on HTTP LAN pages, but eBay connections still require HTTPS
because the connection cookie remains Secure. Use your HTTPS domain/tunnel for
eBay, or localhost for local development on the server itself. A plain HTTP
192.168.x.x address cannot retain an eBay connection. No cookie security setting
has been weakened by this update.

Late market comparisons cannot change the price after eBay preparation/save
begins. Publishing still requires the reviewed category and condition, every
selected photo, verified policy choices, operation receipts, and SKU locks.

Authenticated workspace and upload requests have separate batch-sized rate
limits; failed authentication stays restricted. A rate-limited response includes
Retry-After guidance. The application never automatically repeats publishing or
photo-creation writes in response to a rate limit.

## Listing and draft update: version 2026.12.02.1 (1.1.1)

Install the full release, retaining your environment settings and complete data
folder. Run npm ci, npm run build, and restart the server; refresh all browser
tabs. Confirm Version 2026.12.02.1 appears in the app.

Both AI providers now validate listing JSON and field types before accepting a
result. Malformed listings return a controlled review error with usage retained
and no automatic paid retry. Older saved scalar fields are made editable, with
warnings identifying fields that need verification. Invalid nested values are
left blank for repair; condition selection remains under seller review.

Valid ISBN-10 values ending in X are preserved, including lowercase x and labeled
or hyphenated input. Cleanup checks the entire identifier and its checksum;
invalid text remains visible for correction rather than becoming a different
number. A warning flags invalid ISBN values, and invalid identifiers are omitted
from eBay's dedicated product identifier fields.

Stage again rechecks the actual eBay draft under the SKU lock instead of replaying
an old successful staging result. Confirmed missing drafts may be recreated;
unrelated inventory and uncertain lookups still stop the operation. Successful
publication receipts remain idempotent and never cause another publish POST.

Draft ownership now uses eBay's immutable authenticated seller identifier, hashed
before storage, rather than an encrypted browser cookie. A read-only GetUser call
uses the existing generic OAuth permission; it does not change listings or add a
new consent scope. Identity verification failures stop saving before inventory
writes. A still-valid old connection is verified and bound before reconnection
replaces it. Verified legacy cookie aliases allow exact ownership/receipt matches
to migrate safely. Aliases contain hashes only; no user names or access/refresh
tokens are saved. Back up ebay-seller-scopes along with the full data directory.
Previously discarded/unverifiable old cookies cannot safely authorize adoption of
unattributed legacy inventory; the app will not guess which seller owned it.

The staged-offers panel now reads additional pages. Very large result sets or
interrupted later pages show an explicit partial-results notice and Load more,
instead of claiming no drafts exist. Listing/publishing protections are unchanged.

## Large workspace saves: version 2026.12.02.2 (1.1.2)

This release fixes the repeated "Request body exceeded 10MB for /api/workspace"
warning and truncated batch-save requests. The workspace API is excluded from
HTML nonce middleware at the matcher, so Next.js does not clone its request body
through the middleware's default 10 MiB buffer. Increasing the Server Actions
bodySizeLimit would not fix this separate Route Handler request path.

The workspace route still checks APP_SECRET and its authenticated request limit
before reading JSON. Revision conflicts, storage locking, interrupted-save
recovery, atomic writes, and photo retention are unchanged. HTML pages still get
fresh nonce-based CSP; global security headers also remain on workspace JSON.
Publishing protections and Secure eBay cookies are unchanged.

The repeatable production regression runs against a real next start server in
isolated storage. This release saved/reloaded a 40-photo batch of 15.75 MiB,
including exact photo/listing/receipt integrity after a server restart.
Run it after building with npm run test:workspace-large. It also checks access
control, stale-save rejection, malformed-request protection, retained security
headers, and absence of the middleware truncation warning. CI runs this check
after the production build on both Windows and Linux.

For installation, retain your environment settings and entire data directory,
run npm ci and npm run build, restart, then refresh all browser tabs. Confirm
Version 2026.12.02.2 appears. No configured memory limit has been raised globally.
Hosting providers, reverse proxies, and tunnels can impose their own independent
request-size limits; this source change cannot override a provider's hard limit.

This fix is scoped to workspace body size. It does not claim to diagnose or fix
unrelated invalid Server Reference ID requests shown in older server logs.

## Reviewed publishing and workflow fixes: version 2026.12.06 (1.1.3)

Back up your environment settings and complete data directory. Install the full
release, run npm ci and npm run build, restart, and refresh all browser tabs.
Confirm Version 2026.12.06 appears above the batch controls.

This release addresses nine issues:

1. Direct publication compares the final fetched offer and inventory with the
   reviewed values. Observed changes stop publication for another review. This
   detects changes already visible to the app; eBay does not provide an atomic
   compare-and-publish transaction that can prevent every external editing race.
2. Workspace request bodies are read before acquiring the shared storage lock,
   so a slow upload no longer blocks unrelated batch operations while arriving.
3. Missing or malformed required workspace collections are rejected instead of
   silently loading or saving an empty batch. Revision checks and recovery remain.
4. New SKU locks publish complete owner records atomically. Recovery checks owner
   identity and process liveness, including interrupted recovery attempts.
5. Adding an item after deleting another chooses an unused SKU.
6. Bulk condition editing uses the reviewed category's exact eBay conditions,
   matching the listing card and retaining seller control of the condition.
7. Ready-to-post validation checks current required specifics and supported
   conditions rather than relying on stale preparation messages.
8. Confirmed staged-offer publication/deletion updates matching saved-batch items.
   The manager lists all account offers, but actions require an exact offer and
   SKU match in the loaded batch. Open the owning batch first; offers from other
   batches cannot be changed while leaving their saved status out of date.
9. Inventory label printing runs through a trusted load handler, retaining the
   nonce-based browser security policy. Allow pop-ups for this app to print.

Workspace bodies have a default 512 MiB application limit. To set a smaller
server limit, use WORKSPACE_MAX_BODY_BYTES (16 MiB through 1 GiB); invalid values use
the default. A proxy or hosting provider can still impose a smaller independent
limit. The production regression continues to test saving and reloading a batch
larger than 10 MiB, including after a restart.

An unreadable ownerless lock left by an older build cannot be safely declared
inactive automatically. If the app identifies one, stop every app instance
sharing that data directory, back up the full data directory, and verify the
affected item's current status on eBay before moving only the named lock files
aside. Keep all operation and ownership JSON receipts. Restart and review the
item before retrying. Never remove a lock while another app process is running.

Category and condition review, complete ordered photo receipts, seller ownership
checks, verified business policies, durable publish receipts, stale-save conflict
protection, and Secure eBay cookies remain in place. Tests use isolated storage
and mocked external services; validation does not create live eBay listings.

## ISBN formatting and preparation diagnostics: version 2026.12.07 (1.1.4)

ISBN fields and ISBNs identified in descriptions use compact numbers without
spaces or dashes, preserving leading zeroes and a final ISBN-10 X. Formatting
does not repair guessed digits or make an invalid checksum valid: the existing
invalid-ISBN warning remains. Newly analyzed/prepared listings, edits, and loaded
unposted batches receive the cleanup. Already posted listings are not rewritten.

Category and condition lookups now report which request failed, the category,
HTTP status and structured eBay error code/message in the app and server terminal.
Credentials and tokens are redacted. A failed read-only metadata GET retries once
for temporary server/connection failures; a rejected application token is renewed
once. A seller authorization failure still requires reconnection. Rate limits
are reported for manual retry; inventory, photo and publish writes are not retried
by this change. Missing requirements still block preparation/publication instead
of guessing a category or condition.

After installing, retain the environment settings and full data directory, run
npm ci and npm run build, restart, then refresh the browser and confirm version
2026.12.07. Retry Prepare for eBay. If it still fails, the new message identifies
the failing service and category; share that message rather than any credentials.

## Ordinary book preparation: version 2026.12.08 (1.1.5)

An ordinary US book now defaults to the Books leaf category 261186. Words such as
"antique" or "collecting" in a book's subject/title no longer make the first
automatic choice Antiquarian & Collectible Books (29223). Both remain visible
as category choices when suggested by eBay, and an explicitly selected category
is never silently replaced. Other item types and marketplaces retain their
existing category selection.

Existing US book cards offer Use standard Books category. Choosing it clears
the previous category/condition review; click Prepare for eBay again and review
the resolved category, condition and required specifics. You can also enter
261186 in the category field directly. Use this category only for an ordinary
book where it is appropriate.

The app's Inventory workflow requires a verified supported condition grade.
An empty condition policy for 29223 now explains the category limitation and
offers the ordinary Books alternative instead of suggesting reconnection.
It never invents condition IDs, treats a failed lookup as permission to publish,
or silently moves an explicitly chosen antiquarian listing into another category.
Condition policies must match the requested category, and are still freshly
checked before staging and publication. All other publication protections remain.

Install the complete release, retaining settings and the entire data directory.
Run npm ci and npm run build, restart and refresh the browser. Confirm version
2026.12.08 before retrying preparation.

## Publishing and batch reliability: version 2026.12.08.1 (1.1.6)

This release fixes ten issues found in the follow-up review:

1. Navigation, deletion, re-sorting and other destructive edits are locked while
   publication is pending. Confirmed results remain associated with the item.
2. AI results are checked against their photo/rotation snapshot before acceptance.
   Changed inputs require a manual rewrite; no automatic paid retry is added.
3. Single-value free-text specifics preserve names such as War and Peace and
   Simon & Schuster. Metadata still controls genuine multiple-value fields.
4. Staged-offer discovery now enumerates inventory and retrieves offers per SKU,
   matching eBay's API. A request checks at most 80 SKUs/four inventory pages,
   with four concurrent SKU lookups and a 60-second budget. Partial results and
   Load more retain the first unfinished inventory position for retry. The
   continuation offset now describes inventory records, not account-wide offers.
5. Batch-list recovery handles null/primitive/malformed index metadata while
   preserving the historical SKU counter from independent trusted storage. If
   every historical counter source is unavailable, restore it from backup.
6. Readiness and publication share reviewed-specific parsing. Placeholder edits
   are blocked visibly instead of appearing ready and failing after upload.
7. Size fields and specifics synchronize in both directions, including blank
   values and removal. Cards and exports use the reviewed specific if an old
   saved main Size disagrees with it.
8. eBay authorization reserves its tab during the user click, before network
   waits. Its opener is severed and referrers suppressed. A blocked/closed tab
   produces a clickable Continue to eBay link with noopener/noreferrer protection.
9. Connect/disconnect updates listing controls and policy loading immediately.
   Stale status requests cannot override newer connection state.
10. Successful saves return compact revision/batch metadata without echoing all
    photos. Full snapshots remain available through load/create/duplicate.

Publishing still requires category and condition review, freshly verified
metadata/policies, complete ordered photo receipts, seller ownership, SKU locks,
durable operation receipts, and a final comparison with reviewed values.
Secure eBay cookies, stale-save conflicts, atomic writes and private photo storage
remain in place. No live eBay listings are created by the release tests.

Stop the old app and back up the full data directory and environment settings.
Install the complete release, run npm ci and npm run build, then restart and
refresh every browser tab. Confirm version 2026.12.08.1. Old tabs retain the old
UI guards until refreshed; do not leave them working during the upgrade.
