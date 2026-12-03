import { describe, expect, it } from "vitest";
import { ebayConnectionNeedsHttps } from "@/lib/ebay/connection-origin";
describe("secure eBay connection origins", () => {
  it("requires HTTPS on a LAN IP or ordinary hostname", () => {
    expect(ebayConnectionNeedsHttps(new URL("http://192.168.4.5:3001"))).toBe(true);
    expect(ebayConnectionNeedsHttps(new URL("http://my-server:3001"))).toBe(true);
    expect(ebayConnectionNeedsHttps(new URL("http://localhost.example.com"))).toBe(true);
  });
  it("allows HTTPS and the browser's localhost development exception", () => {
    expect(ebayConnectionNeedsHttps(new URL("https://lister.example.com"))).toBe(false);
    expect(ebayConnectionNeedsHttps(new URL("https://192.168.4.5"))).toBe(false);
    expect(ebayConnectionNeedsHttps(new URL("http://localhost:3001"))).toBe(false);
    expect(ebayConnectionNeedsHttps(new URL("http://dev.localhost:3001"))).toBe(false);
  });
});
