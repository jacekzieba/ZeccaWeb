import { describe, expect, it } from "vitest";
import { dirtyListedBondPrice, listedBondYearFraction, listedBondCouponSchedule, type ListedBondParamsInput } from "@/domain/valuation/listed-bond-valuator";
import { valueInstrumentPosition } from "@/domain/valuation/position-valuator";

const day = (s: string) => new Date(`${s}T00:00:00Z`);
const params: ListedBondParamsInput = {
  issueDate: day("2024-01-01"), maturityDate: day("2025-01-01"), nominalValue: 1000,
  rateType: "fixed", couponRate: 12, currentReferenceRate: 5, marginOverBase: 3,
  couponFrequency: "annual", couponDates: [], dayCount: "actual365", priceQuoteMode: "percentOfNominal",
};

describe("listed-bond clean quote conversion", () => {
  it.each([
    ["actual365", 120 * 135 / 365], ["actualActual", 120 * 135 / 366], ["thirty360", 120 * 134 / 360],
  ] as const)("uses civil days across DST for %s", (dayCount, interest) => {
    expect(dirtyListedBondPrice({ ...params, dayCount }, 101, day("2024-05-15"))).toBeCloseTo(1010 + interest, 10);
  });
  it("uses reference rate plus margin for a floating coupon", () => {
    expect(dirtyListedBondPrice({ ...params, rateType: "floating" }, 101, day("2024-05-15"))).toBeCloseTo(1010 + 80 * 135 / 365, 10);
  });
  it("caps both month-end days in the supported 30/360 convention", () => {
    expect(listedBondYearFraction(day("2024-01-01"), day("2024-01-31"), "thirty360")).toBeCloseTo(29 / 360, 12);
  });
  it("unit quotes retain their monetary value", () => {
    expect(dirtyListedBondPrice({ ...params, priceQuoteMode: "unitPrice" }, 1010, day("2024-05-15"))).toBeCloseTo(1010 + 120 * 135 / 365, 10);
  });
  it.each(["monthly", "quarterly", "semiAnnual"] as const)("starts a new coupon at the %s boundary", (couponFrequency) => {
    expect(dirtyListedBondPrice({ ...params, couponFrequency }, 101, day("2024-07-01"))).toBe(1010);
  });
  it("zero-coupon bonds do not accrue a coupon", () => {
    expect(dirtyListedBondPrice({ ...params, couponFrequency: "zero" }, 101, day("2024-05-15"))).toBe(1010);
    expect(listedBondCouponSchedule({ ...params, couponFrequency: "zero" })).toEqual([params.maturityDate]);
  });
  it("honours explicit coupon dates", () => {
    const p = { ...params, couponDates: [day("2024-06-30"), day("2024-03-31")] };
    expect(listedBondCouponSchedule(p)).toEqual([day("2024-03-31"), day("2024-06-30")]);
    expect(dirtyListedBondPrice(p, 101, day("2024-05-15"))).toBeCloseTo(1010 + 120 * 45 / 365, 10);
  });
  it("splits ACT/ACT at the year boundary and rejects nonpositive spans", () => {
    expect(listedBondYearFraction(day("2024-12-01"), day("2025-02-01"), "actualActual")).toBeCloseTo(31 / 366 + 31 / 365, 12);
    expect(listedBondYearFraction(day("2025-02-01"), day("2024-12-01"), "actual365")).toBe(0);
    expect(listedBondYearFraction(day("2024-01-31"), day("2024-02-29"), "thirty360")).toBeCloseTo(29 / 360, 12);
  });
  it("clamps dates before issue and after maturity", () => {
    expect(dirtyListedBondPrice(params, 101, day("2023-01-01"))).toBe(1010);
    expect(dirtyListedBondPrice(params, 101, day("2026-01-01"))).toBe(1010);
  });
  it("converts only explicitly clean market quotes in the actual position valuator", () => {
    const input = { instrumentID: "listed", quantity: 2,
      asset: { kind: "listedBond", currency: "PLN", listedBondParams: params },
      lots: [{ purchaseDate: params.issueDate, quantity: 2 }], asOf: day("2024-05-15"),
      dataset: { manualValuations: [], transactions: [], fxRates: [], marketQuotes: [
        { instrumentID: "listed", date: day("2024-05-15"), price: 101, currency: "PLN", priceType: "clean" as const },
      ] },
    };
    expect(valueInstrumentPosition(input).marketValue).toBeCloseTo(2 * (1010 + 120 * 135 / 365), 10);
    expect(valueInstrumentPosition({ ...input, dataset: { ...input.dataset, marketQuotes: [
      { instrumentID: "listed", date: day("2024-05-15"), price: 1050, currency: "PLN", priceType: "dirty" as const },
    ] } }).marketValue).toBe(2100);
  });
});
