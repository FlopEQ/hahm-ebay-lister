import { afterEach, describe, expect, it, vi } from "vitest";
import { printInventoryLabels } from "@/lib/labelPrint";

afterEach(() => vi.unstubAllGlobals());

describe("inventory label printing", () => {
  it("prints escaped labels through a trusted load handler without inline scripts", () => {
    let onLoad: (() => void) | undefined;
    let markup = "";
    const popup = {
      closed: false,
      document: {
        // document.open clears previous listeners in a real popup.
        open: vi.fn(() => { onLoad = undefined; }),
        write: vi.fn((html: string) => { markup = html; }),
        close: vi.fn(() => { onLoad?.(); onLoad = undefined; }),
      },
      addEventListener: vi.fn((name: string, callback: () => void) => {
        if (name === "load") onLoad = callback;
      }),
      focus: vi.fn(), print: vi.fn(), close: vi.fn(),
    };
    vi.stubGlobal("window", { open: vi.fn(() => popup), alert: vi.fn() });
    printInventoryLabels([{ sku: 'BIN-<1>', title: 'Book </script><script>alert(1)</script>' }]);
    expect(markup).toContain("BIN-&lt;1&gt;");
    expect(markup).not.toMatch(/<script\b/i);
    expect(popup.addEventListener).toHaveBeenCalledWith("load", expect.any(Function), { once: true });
    expect(popup.focus).toHaveBeenCalledOnce();
    expect(popup.print).toHaveBeenCalledOnce();
    expect(popup.close).not.toHaveBeenCalled();
  });

  it("explains a blocked popup instead of silently doing nothing", () => {
    const alert = vi.fn();
    vi.stubGlobal("window", { open: vi.fn(() => null), alert });
    printInventoryLabels([{ sku: "BIN-A", title: "Book" }]);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("Allow pop-ups"));
  });

  it("does not open a print window when there are no printable SKUs", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    printInventoryLabels([{ sku: " ", title: "Book" }]);
    expect(open).not.toHaveBeenCalled();
  });
});
