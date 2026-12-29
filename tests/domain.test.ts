import { describe, expect, it } from "vitest";
import { classifyReply } from "../src/domain/confirm.js";
import { resolveDate, speakDate } from "../src/domain/dates.js";
import { formatNaira, nairaToKobo } from "../src/domain/money.js";
import { matchByName, nameKey } from "../src/domain/names.js";
import { maskPhone, normalisePhone } from "../src/domain/phone.js";

const tuesday = new Date("2026-12-29T10:00:00+01:00");

describe("money", () => {
  it("converts naira to integer kobo", () => {
    expect(nairaToKobo(160_000)).toBe(16_000_000n);
    expect(nairaToKobo(10.5)).toBe(1050n);
    expect(formatNaira(16_000_000n)).toBe("160,000 naira");
    expect(formatNaira(1050n)).toBe("10 naira 50 kobo");
  });

  it("rejects amounts that are not real money", () => {
    for (const bad of [0, -1, NaN, Infinity, 1.005, 2_000_000_000]) {
      expect(() => nairaToKobo(bad)).toThrow();
    }
  });
});

describe("dates in Lagos time", () => {
  it.each([
    ["Friday", "2027-01-01"],
    ["on Friday", "2027-01-01"],
    ["next Friday", "2027-01-01"],
    ["tomorrow", "2026-12-30"],
    ["next tomorrow", "2026-12-31"],
    ["today", "2026-12-29"],
    ["Tuesday", "2027-01-05"],
    ["in two weeks", "2027-01-12"],
    ["month end", "2026-12-31"],
    ["5th January", "2027-01-05"],
    ["the 30th", "2026-12-30"],
  ])("resolves %s", (phrase, expected) => {
    expect(resolveDate(phrase, tuesday)).toBe(expected);
  });

  it("uses the Lagos day, not the UTC day", () => {
    expect(resolveDate("today", new Date("2026-12-29T23:30:00Z"))).toBe("2026-12-30");
  });

  it("returns null for the past or nonsense", () => {
    expect(resolveDate("2026-12-01", tuesday)).toBeNull();
    expect(resolveDate("when I can", tuesday)).toBeNull();
    expect(resolveDate("31 February", tuesday)).toBeNull();
  });

  it("says the full date", () => {
    expect(speakDate("2027-01-01")).toBe("Friday 1 January 2027");
  });
});

describe("names and phones", () => {
  it("matches every customer who shares a name", () => {
    const customers = ["Musa Bello", "Musa Ibrahim", "Ngozi"].map((n) => ({ nameKey: nameKey(n) }));
    expect(matchByName("musa", customers)).toHaveLength(2);
    expect(matchByName("Musa Bello", customers)).toHaveLength(1);
    expect(matchByName("Mus", customers)).toHaveLength(0);
  });

  it("normalises and masks numbers", () => {
    expect(normalisePhone("0803 123 4567")).toBe("+2348031234567");
    expect(normalisePhone("12345")).toBeNull();
    expect(maskPhone("+2348031234567")).toBe("+234•••••4567");
  });
});

describe("confirmation replies", () => {
  it.each(["yes", "Yes.", "yes please", "that's right", "1"])("%s is yes", (t) => {
    expect(classifyReply(t)).toBe("yes");
  });
  it.each(["yes but make it 150,000", "yesterday", "okay", "no it was 150", "I think so"])(
    "%s is not a yes",
    (t) => expect(classifyReply(t)).not.toBe("yes"),
  );
  it("recognises no", () => expect(classifyReply("No.")).toBe("no"));
});
