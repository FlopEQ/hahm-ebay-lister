// Secure connection cookies must never be downgraded for a plain-HTTP LAN URL.
// Browsers permit the localhost development exception; other hosts need HTTPS.
export function ebayConnectionNeedsHttps(location: { protocol: string; hostname: string }): boolean {
  const host = location.hostname.toLowerCase();
  return location.protocol !== "https:" && host !== "localhost" && !host.endsWith(".localhost");
}

export const EBAY_HTTPS_GUIDANCE = "Open this app at its HTTPS address to connect or post to eBay. A plain-HTTP LAN address cannot keep the secure eBay connection. For local development, use localhost on the server itself.";
