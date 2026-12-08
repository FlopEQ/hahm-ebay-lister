"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiPost } from "@/lib/api-client";
import { ebayConnectionNeedsHttps, EBAY_HTTPS_GUIDANCE } from "@/lib/ebay/connection-origin";
import { ebayAuthorizationUrl, reserveAuthorizationWindow, navigateAuthorizationWindow } from "@/lib/ebay/authorization-window";

interface Status {
  configured: boolean;
  connected: boolean;
}

export function EbayConnect({onConnectionChange}: {onConnectionChange?: (connected:boolean) => void}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [needsHttps, setNeedsHttps] = useState(false);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const statusSequence = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++statusSequence.current;
    try {
      const r = await fetch("/api/ebay/status", { cache: "no-store" });
      if (!r.ok) throw new Error("Could not check the eBay connection.");
      const current = (await r.json()) as Status;
      if (typeof current.configured !== "boolean" || typeof current.connected !== "boolean")
        throw new Error("Could not read the eBay connection status.");
      if (sequence === statusSequence.current) {
        setStatus(current);
        onConnectionChange?.(current.connected);
      }
      return current;
    } catch {
      if (sequence === statusSequence.current) {
        setStatus(previous => previous ? {...previous,connected:false} : {configured:false,connected:false});
        onConnectionChange?.(false);
      }
      return null;
    }
  }, [onConnectionChange]);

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
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus",onFocus);
    return () => { ++statusSequence.current; window.removeEventListener("focus",onFocus); };
  }, [refresh]);

  const disconnect = async () => {
    setBusy(true);
    try {
      const response = await apiPost("/api/ebay/disconnect", {});
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not disconnect from eBay.");
      const current = await refresh();
      if (!current || current.connected) throw new Error("Could not confirm the eBay disconnection. Retry before leaving this device.");
      setAuthorizationUrl(null);
      setNotice({ ok: true, msg: "Disconnected from eBay." });
    } catch(e) {
      setNotice({ok:false,msg:(e as Error).message});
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
    setAuthorizationUrl(null);
    const popup = reserveAuthorizationWindow();
    try {
      const r = await apiPost("/api/ebay/auth", {});
      const data = (await r.json()) as { ok: boolean; url?: string; error?: string };
      if (!data.ok || !data.url) throw new Error(data.error || "Couldn't start eBay authorization.");
      const url = ebayAuthorizationUrl(data.url);
      if (!navigateAuthorizationWindow(popup,url)) {
        setAuthorizationUrl(url);
        setNotice({ok:false,msg:"The authorization tab was blocked or closed. Use Continue to eBay below, or allow pop-ups and try again."});
      }
    } catch (e) {
      popup?.close();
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
      setAuthorizationUrl(null);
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
      {authorizationUrl && <a className="btn-ghost" href={authorizationUrl} target="_blank" rel="noopener noreferrer">Continue to eBay ↗</a>}
      {notice && (
        <span className={`ebay-notice${notice.ok ? "" : " err"}`}>
          {notice.msg}
        </span>
      )}
    </div>
  );
}
