"use client";

export function ebayAuthorizationUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("The server returned an invalid eBay authorization address. Try connecting again."); }
  if (url.protocol !== "https:" || url.hostname !== "auth.ebay.com" || url.port ||
      url.username || url.password || url.pathname !== "/oauth2/authorize")
    throw new Error("The server returned an invalid eBay authorization address. Try connecting again.");
  return url.href;
}

/** Reserve during the click: waiting for the API can expire popup permission. */
export function reserveAuthorizationWindow(): Window | null {
  let popup: Window | null = null;
  try {
    popup = window.open("about:blank", "_blank");
    if (!popup) return null;
    // Retain a handle for delayed navigation, but sever the child's access to
    // this app immediately. The destination never receives an opener/referrer.
    popup.opener = null;
    const policy = popup.document.createElement("meta");
    policy.name = "referrer";
    policy.content = "no-referrer";
    popup.document.head.appendChild(policy);
    popup.document.title = "Connecting to eBay";
    popup.document.body.textContent = "Preparing your eBay authorization page…";
    return popup;
  } catch {
    popup?.close();
    return null;
  }
}

export function navigateAuthorizationWindow(popup: Window | null, url: string): boolean {
  if (!popup || popup.closed) return false;
  // Navigation through a child-document link carries an explicit referrer
  // policy. Assigning location from the opener can use the opener's policy
  // instead of the blank tab's meta policy in Chromium.
  const link = popup.document.createElement("a");
  link.href = ebayAuthorizationUrl(url);
  link.target = "_self";
  link.rel = "noopener noreferrer";
  link.referrerPolicy = "no-referrer";
  link.textContent = "Continue to eBay";
  popup.document.body.replaceChildren(link);
  link.click();
  return true;
}
