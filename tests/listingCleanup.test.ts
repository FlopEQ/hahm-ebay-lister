import { describe, expect, test } from "vitest";
import { cleanIsbnValue, cleanListingIdentifiers } from "@/lib/listingCleanup";
import * as legacyCleanup from "@/lib/ebay/listingCleanup";
import { extractProductIdentifiers, validIsbn } from "@/lib/ebay/identifiers";
import type { ListingResult } from "@/lib/types";

describe("listing cleanup", () => {
  test("normalizes valid ISBN-13 values", () => {
    expect(cleanIsbnValue("978-0-306-40615-7")).toBe("9780306406157");
    expect(cleanIsbnValue("978 0 306 40615 7")).toBe("9780306406157");
    expect(cleanIsbnValue("ISBN: 978-0-306-40615-7")).toBe("9780306406157");
  });

  test.each(["0-8044-2957-X", "0 8044 2957 x", "ISBN: 0-8044-2957-X", "ISBN-10: 0-8044-2957-x"])(
    "preserves a valid ISBN-10 X check digit in %s", value => {
      expect(cleanIsbnValue(value)).toBe("080442957X");
      const cleaned = cleanListingIdentifiers({title:"Book",description:"Description",item_specifics:{ISBN:value}});
      expect(extractProductIdentifiers(cleaned)).toEqual({isbn:"080442957X"});
    }
  );

  test("accepts a typed ISBN-13 label and preserves leading zeroes in ISBN-10", () => {
    expect(cleanIsbnValue("ISBN-13: 978-0-306-40615-7")).toBe("9780306406157");
    expect(cleanIsbnValue("ISBN 10: 0-306-40615-2")).toBe("0306406152");
  });

  test.each([["0-8044-2957-0","0804429570"], ["978-0-306-40615-8","9780306406158"], ["ISBN: 12345","12345"],
    ["Does not apply","Does not apply"], ["978a0306406157","978a0306406157"], ["0000000000","0000000000"]])(
    "formats invalid ISBN input without changing its digits or accepting its checksum: %s", (value,formatted) => {
      expect(cleanIsbnValue(value)).toBe(formatted);
      const cleaned = cleanListingIdentifiers({title:"Book",description:"Description",item_specifics:{ISBN:value}});
      expect(extractProductIdentifiers(cleaned).isbn).toBeUndefined();
    }
  );

  test("does not join multiple identifiers", () => {
    const multiple = "9780306406157 / 080442957X";
    expect(cleanIsbnValue(multiple)).toBe(multiple);
    expect(validIsbn(multiple)).toBeNull();
    expect(cleanIsbnValue(null)).toBe("");
  });

  test("legacy imports share the exact canonical functions", () => {
    expect(legacyCleanup.cleanIsbnValue).toBe(cleanIsbnValue);
    expect(legacyCleanup.cleanListingIdentifiers).toBe(cleanListingIdentifiers);
  });

  test("cleans ISBN item specifics without changing other fields", () => {
    const listing: ListingResult = {
      title: "Book",
      description: "Description",
      item_specifics: {
        ISBN: "978-0-306-40615-7",
        Author: "Carl Sagan",
      },
    };

    expect(cleanListingIdentifiers(listing).item_specifics).toEqual({
      ISBN: "9780306406157",
      Author: "Carl Sagan",
    });
  });

  test("matches ISBN key case-insensitively", () => {
    const listing: ListingResult = {
      title: "Book",
      description: "Description",
      item_specifics: { Isbn: "0 306 40615 2" },
    };

    expect(cleanListingIdentifiers(listing).item_specifics?.Isbn).toBe("0306406152");
  });

  test("formats ISBNs in both specifics and buyer description, preserving X and every digit", () => {
    const listing: ListingResult = {title:"Book", description:"ISBN-10: 0 8044 2957 x. ISBN-13: 978-0-306-40615-7. Printed in 1991.",
      item_specifics:{ISBN:"0 8044 2957 x"}};
    const cleaned=cleanListingIdentifiers(listing);
    expect(cleaned.item_specifics?.ISBN).toBe("080442957X");
    expect(cleaned.description).toBe("ISBN-10: 080442957X. ISBN-13: 9780306406157. Printed in 1991.");
    expect(listing.description).toContain("0 8044 2957 x");
    expect(cleanListingIdentifiers(cleaned)).toBe(cleaned);
  });

  test("keeps the user's invalid ISBN invalid while removing its separators in both fields", () => {
    const cleaned=cleanListingIdentifiers({title:"Book",description:"ISBN: 0-87069-569-9",item_specifics:{ISBN:"0 87069 569 9"}});
    expect(cleaned.description).toBe("ISBN: 0870695699");
    expect(cleaned.item_specifics?.ISBN).toBe("0870695699");
    expect(extractProductIdentifiers(cleaned).isbn).toBeUndefined();
  });

  test("cleans labelled descriptions without specifics and handles Unicode number separators", () => {
    const cleaned=cleanListingIdentifiers({title:"Book",description:"ISBN: 978\u20110306\u201140615\u20117; ISBN: 0\u00a08044\u00a02957\u00a0X"});
    expect(cleaned.description).toBe("ISBN: 9780306406157; ISBN: 080442957X");
    expect(cleaned.item_specifics).toBeUndefined();
  });

  test("does not merge ISBNs or change years, phone numbers, or ordinary description prose", () => {
    const description="ISBN: 0-8044-2957-X / 978-0-306-40615-7. Published 1991. Size 12-34 inches. Phone 212-555-1234.";
    const cleaned=cleanListingIdentifiers({title:"Book",description});
    expect(cleaned.description).toBe("ISBN: 080442957X / 9780306406157. Published 1991. Size 12-34 inches. Phone 212-555-1234.");
  });
});
