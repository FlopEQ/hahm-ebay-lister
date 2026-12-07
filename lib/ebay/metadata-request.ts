import { boundedFetch } from "@/lib/network";

export class EbayMetadataLookupError extends Error {
  constructor(message: string) { super(message); this.name = "EbayMetadataLookupError"; }
}

function safeMessage(message: string, tokens: string[] = []): string {
  let safe = message;
  for (const secret of [...tokens, process.env.EBAY_CLIENT_ID, process.env.EBAY_CLIENT_SECRET,
    process.env.EBAY_RU_NAME, process.env.APP_SECRET, process.env.SESSION_SECRET])
    if (secret) safe = safe.split(secret).join("[redacted]");
  return safe.replace(/(?:Bearer|Basic)\s+[^\s,;]+/gi, "Authorization [redacted]")
    .replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500);
}

export function metadataUnavailable(context: string, detail: string): never {
  const error = new EbayMetadataLookupError(`${context}: ${safeMessage(detail)}`);
  console.warn(`[ebay/metadata] ${error.message}`);
  throw error;
}

export function metadataHttpFailure(response: Response, body: any, context: string, tokens: string[] = []): never {
  const entry = Array.isArray(body?.errors) ? body.errors[0] : undefined;
  const id = Number.isSafeInteger(entry?.errorId) ? `; eBay error ${entry.errorId}` : "";
  const raw = entry?.longMessage || entry?.message || body?.error_description || body?.error;
  const reason = typeof raw === "string" ? ` ${safeMessage(raw, tokens)}` : "";
  const guidance = response.status === 401 ? "Reconnect eBay; for application authorization, check the server's Production eBay App ID and Cert ID."
    : response.status === 403 ? "Check this app's eBay API permissions and reconnect the seller account."
    : response.status === 429 ? "eBay's lookup rate limit was reached. Wait before preparing again."
    : response.status === 400 || response.status === 404 ? "Check the selected leaf category and the server's marketplace/category-tree settings."
    : "The lookup could not be verified. Retry preparation when eBay is available.";
  metadataUnavailable(context, `HTTP ${response.status}${id}.${reason} ${guidance}`);
}

/** Only read-only metadata GETs retry, once. Never falls back to guessed requirements. */
export async function readMetadata(url: string, token: string, context: string,
  renewAppToken?: () => Promise<string>): Promise<any> {
  let bearer = token;
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      response = await boundedFetch(url, { headers: { Authorization:`Bearer ${bearer}`,
        Accept:"application/json", "Accept-Language":"en-US" }, redirect:"error", signal:AbortSignal.timeout(12_000) });
    } catch {
      if (attempt === 0) continue;
      metadataUnavailable(context, "The read-only eBay request timed out or could not connect. Check the server's internet connection and retry preparation.");
    }
    const body = await response.json().catch(() => null);
    if (attempt === 0 && response.status === 401 && renewAppToken) { bearer = await renewAppToken(); continue; }
    if (attempt === 0 && response.status >= 500 && response.status <= 599) continue;
    if (!response.ok) metadataHttpFailure(response, body, context, [bearer]);
    if (!body || typeof body !== "object" || Array.isArray(body) || body.errors?.length)
      metadataUnavailable(context, "eBay returned an unreadable metadata response. Retry preparation; no category or condition was assumed.");
    return body;
  }
  metadataUnavailable(context, "The eBay metadata request could not be completed.");
}
