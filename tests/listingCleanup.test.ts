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

  test.each(["0-8044-2957-0", "978-0-306-40615-8", "ISBN: 12345", "Does not apply", "978a0306406157", "0000000000"])(
    "retains invalid input for correction without manufacturing an ISBN from %s", value => {
      expect(cleanIsbnValue(value)).toBe(value);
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
});
