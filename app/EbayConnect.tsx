"use client";

import { useCallback, useEffect, useState } from "react";
import { apiPost } from "@/lib/api-client";
import { ebayConnectionNeedsHttps, EBAY_HTTPS_GUIDANCE } from "@/lib/ebay/connection-origin";

interface Status {
  configured: boolean;
  connected: boolean;
}

export function EbayConnect() {
  const [status, setStatus] = useState<Status | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [needsHttps, setNeedsHttps] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/ebay/status", { cache: "no-store" });
      if (!r.ok) throw new Error("Could not check the eBay connection.");
      const current = (await r.json()) as Status;
      setStatus(current);
      return current;
    } catch {
      setStatus({ configured: false, connected: false });
      return null;
    }
  }, []);

  useEffect(() => {
    setNeedsHttps(ebayConnectionNeedsHttps(window.location));
    // Surface the result of an OAuth round-trip (?ebay=connected|declined|error).
    const params = new URLSearchParams(window.location.search);
    const e = params.get("ebay");
    void refresh().then(current => {
      if (e === "connected") setNotice(current?.connected
        ? { ok: true, msg: "eBay account connected!" }
        : { ok: false, msg: "eBay authorization finished, but this browser could not retain the connection. Open the app at its HTTPS address and connect again." });
    });
    if (e === "declined")
      setNotice({ ok: false, msg: "eBay connection was declined." });
    else if (e === "error")
      setNotice({ ok: false, msg: params.get("msg") || "eBay connection failed." });
    if (e) window.history.replaceState({}, "", window.location.pathname);
  }, [refresh]);

  const disconnect = async () => {
    setBusy(true);
    try {
      await apiPost("/api/ebay/disconnect", {});
      await refresh();
      setNotice({ ok: true, msg: "Disconnected from eBay." });
    } finally {
      setBusy(false);
    }
  };

  const startConnect = async () => {
    if (ebayConnectionNeedsHttps(window.location)) {
      setNotice({ ok: false, msg: EBAY_HTTPS_GUIDANCE });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const r = await apiPost("/api/ebay/auth", {});
      const data = (await r.json()) as { ok: boolean; url?: string; error?: string };
      if (!data.ok || !data.url) throw new Error(data.error || "Couldn't start eBay authorization.");
      window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (e) {
      setNotice({ ok: false, msg: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const finishConnect = async () => {
    if (ebayConnectionNeedsHttps(window.location)) {
      setNotice({ ok: false, msg: EBAY_HTTPS_GUIDANCE });
      return;
    }
    if (!pasteValue.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await apiPost("/api/ebay/connect", { url: pasteValue.trim() });
      const data = (await r.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || "Couldn't connect.");
      setPasteValue("");
      const current = await refresh();
      if (!current?.connected) throw new Error("eBay authorization finished, but this browser could not retain the connection. Open the app at its HTTPS address and connect again.");
      setNotice({ ok: true, msg: "eBay account connected!" });
    } catch (e) {
      setNotice({ ok: false, msg: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  // If eBay isn't configured on the server, show nothing (the writing flow
  // still works fine without it).
  if (!status?.configured) return null;

  return (
    <div className={`ebay-bar${status.connected ? " connected" : ""}`}>
      <span className="ebay-dot" aria-hidden="true" />
      {status.connected ? (
        <>
          <span className="ebay-label">eBay account connected</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={disconnect}
            disabled={busy}
          >
            Disconnect
          </button>
        </>
      ) : (
        <>
          <span className="ebay-label">
            <strong>Step 1:</strong> authorize on eBay
          </span>
          <button
            type="button"
            className="btn-ghost"
            onClick={startConnect}
            disabled={busy || needsHttps}
          >
            Open eBay ↗
          </button>
          <div className="ebay-paste">
            <label htmlFor="ebay-paste">
              <strong>Step 2:</strong> after you click <em>Agree</em>, copy the
              URL from eBay&rsquo;s page and paste it here:
            </label>
            <div className="ebay-paste-row">
              <input
                id="ebay-paste"
                type="text"
                placeholder="https://auth2.ebay.com/oauth2/…?code=…"
                value={pasteValue}
                onChange={(e) => setPasteValue(e.target.value)}
              />
              <button
                type="button"
                className="btn-ghost"
                onClick={finishConnect}
                disabled={busy || needsHttps || !pasteValue.trim()}
              >
                {busy ? "Connecting…" : "Finish connecting"}
              </button>
            </div>
          </div>
        </>
      )}
      {needsHttps && <span className="ebay-notice err">{EBAY_HTTPS_GUIDANCE}</span>}
      {notice && (
        <span className={`ebay-notice${notice.ok ? "" : " err"}`}>
          {notice.msg}
        </span>
      )}
    </div>
  );
}
