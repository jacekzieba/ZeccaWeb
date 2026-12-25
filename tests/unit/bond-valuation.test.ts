import { describe, expect, it } from "vitest";
import {
  treasuryBondMacroGaps,
  valueInstrumentPosition,
  type BondParamsInput,
  type PositionValuationDataset,
} from "@/domain/valuation/position-valuator";
import { bondPeriodRate, inflationReferenceRate } from "@/domain/valuation/bond-rates";
import { normalizeTreasuryBondParams } from "@/domain/valuation/treasury-bond-issues";

const EMPTY_DATASET: PositionValuationDataset = {
  manualValuations: [],
  marketQuotes: [],
  transactions: [],
  fxRates: [],
};

/** Wartość bieżąca jednej obligacji (per sztuka) liczona przez silnik. */
function unitPrice(
  bondParams: BondParamsInput,
  purchaseDate: Date,
  asOf: Date,
  dataset: PositionValuationDataset = EMPTY_DATASET,
): number {
  return valueInstrumentPosition({
    instrumentID: "00000000-0000-4000-8000-000000000000",
    quantity: 1,
    asset: { kind: "treasuryBond", currency: "PLN", bondParams },
    lots: [{ purchaseDate, quantity: 1 }],
    dataset,
    asOf,
  }).price;
}

const inflationParams = (
  maturity: string,
  firstPeriodRate: number,
  marginOverBase: number,
): BondParamsInput => ({
  maturityDate: new Date(maturity),
  nominalValue: 100,
  firstPeriodRate,
  subsequentBase: "inflacja",
  marginOverBase,
  capitalization: "roczna",
  interestPayment: "przy wykupie",
});

describe("treasury bond inflation-indexed valuation", () => {
  // Stan na dzień zrzutu ekranu użytkownika.
  const asOf = new Date("2026-06-21T00:00:00.000Z");

  // Emisje, kwoty i daty zakupu/wykupu jak w portfelu użytkownika.
  // Oczekiwane wartości bieżące per sztuka pochodzą z obligacjeskarbowe.pl.
  const holdings = [
    {
      code: "ROS1228",
      params: inflationParams("2028-12-22T00:00:00.000Z", 7.2, 1.5),
      purchase: new Date("2022-12-22T00:00:00.000Z"),
      quantity: 15,
      expectedUnit: 126.05,
    },
    {
      code: "ROS0229",
      params: inflationParams("2029-02-27T00:00:00.000Z", 7.2, 1.5),
      purchase: new Date("2023-02-27T00:00:00.000Z"),
      quantity: 100,
      expectedUnit: 124.11,
    },
    {
      code: "ROS1129",
      params: inflationParams("2029-11-30T00:00:00.000Z", 6.95, 1.75),
      purchase: new Date("2023-11-30T00:00:00.000Z"),
      quantity: 20,
      expectedUnit: 117.01,
    },
    {
      code: "ROD0338",
      params: inflationParams("2038-03-27T00:00:00.000Z", 5.85, 2.5),
      purchase: new Date("2026-03-27T00:00:00.000Z"),
      quantity: 50,
      expectedUnit: 101.38,
    },
  ];

  it.each(holdings)(
    "reproduces official current value for $code",
    ({ params, purchase, expectedUnit }) => {
      expect(unitPrice(params, purchase, asOf)).toBe(expectedUnit);
    },
  );

  it("reproduces the portfolio total of 21 710,95 zł", () => {
    const total = holdings.reduce((sum, h) => {
      const perBond = Math.round(unitPrice(h.params, h.purchase, asOf) * 100) / 100;
      return sum + perBond * h.quantity;
    }, 0);
    expect(total).toBeCloseTo(21_710.95, 2);
  });

  it("normalizes legacy synced issue params before valuation", () => {
    const legacyParams = inflationParams("2029-02-01T00:00:00.000Z", 1.5, 1.5);
    const normalized = normalizeTreasuryBondParams("ROS0229", legacyParams);

    expect(normalized.firstPeriodRate).toBe(7.2);
    expect(normalized.maturityDate.toISOString()).toBe("2029-02-27T00:00:00.000Z");
    expect(unitPrice(normalized, new Date("2023-02-27T00:00:00.000Z"), asOf))
      .toBeCloseTo(124.11, 1);
  });

  it("uses inflation + margin (not margin alone) for periods after year 1", () => {
    // ROS1228 okres 2 startuje 2022-12-22 + 1 rok = 2023-12-22.
    // Referencja inflacji = CPI z października 2023 = 6,6%.
    const periodStart = new Date("2023-12-22T00:00:00.000Z");
    expect(inflationReferenceRate(periodStart)).toBe(6.6);
    const rate = bondPeriodRate(
      { firstPeriodRate: 7.2, subsequentBase: "inflacja", marginOverBase: 1.5 },
      1,
      periodStart,
    );
    expect(rate).toBeCloseTo(8.1, 5); // 6,6% inflacja + 1,5% marża
  });

  it("treats a 'stałe' bond as a fixed coupon", () => {
    const rate = bondPeriodRate(
      { firstPeriodRate: 7.0, subsequentBase: "stałe", marginOverBase: 6.4 },
      2,
      new Date("2025-01-01T00:00:00.000Z"),
    );
    expect(rate).toBe(6.4);
  });

  // List emisyjny ROD1238, ust. 8: odsetki "poczynając od dnia jej sprzedaży".
  describe("bond bought mid-month, with the series dated to the 1st", () => {
    const params: BondParamsInput = {
      ...inflationParams("2038-12-01T00:00:00.000Z", 5.6, 2.5),
      issueDate: new Date("2026-12-01T00:00:00.000Z"),
    };
    const purchase = new Date("2026-12-22T00:00:00.000Z");

    it("accrues from the purchase date", () => {
      // 100 × 5,60% × 3/365 = 0,046
      expect(unitPrice(params, purchase, new Date("2026-12-25T00:00:00.000Z"))).toBe(100.05);
      // Pełny pierwszy okres kończy się w rocznicę zakupu.
      expect(unitPrice(params, purchase, new Date("2027-12-22T00:00:00.000Z"))).toBe(105.6);
    });

    it("matures the full tenor after the purchase date", () => {
      const fixed: BondParamsInput = {
        ...params,
        maturityDate: new Date("2028-12-01T00:00:00.000Z"),
        firstPeriodRate: 10,
        subsequentBase: "stałe",
        marginOverBase: 10,
      };
      // 110 + 110 × 10% × 354/365: w grudniu odsetki jeszcze narastają.
      expect(unitPrice(fixed, purchase, new Date("2028-12-10T00:00:00.000Z"))).toBe(120.64);
      expect(unitPrice(fixed, purchase, new Date("2028-12-22T00:00:00.000Z"))).toBe(121);
      expect(unitPrice(fixed, purchase, new Date("2029-06-01T00:00:00.000Z"))).toBe(121);
    });
  });

  // Obligacje detaliczne sprzedaje się tylko w miesiącu serii. Późniejsza data
  // partii to np. transfer bez historii zakupu, więc obowiązuje kalendarz serii.
  it("keeps the series schedule for a lot dated outside the sale month", () => {
    const params: BondParamsInput = {
      issueDate: new Date("2025-01-01T00:00:00.000Z"),
      maturityDate: new Date("2027-01-01T00:00:00.000Z"),
      nominalValue: 100,
      firstPeriodRate: 12,
      subsequentBase: "inflacja",
      marginOverBase: 12,
      capitalization: "brak",
      interestPayment: "przy wykupie",
    };
    const transfer = new Date("2025-07-01T00:00:00.000Z");
    expect(unitPrice(params, transfer, new Date("2025-10-01T00:00:00.000Z"))).toBe(108.98);
    // Wykup w terminie serii: 12% + (CPI 2025-11 2,4% + 12%), bez dalszych odsetek.
    expect(unitPrice(params, transfer, new Date("2027-01-01T00:00:00.000Z"))).toBe(126.4);
    expect(unitPrice(params, transfer, new Date("2027-06-01T00:00:00.000Z"))).toBe(126.4);
    // Drugi okres serii zaczyna się 1.01.2026, a nie w rocznicę transferu.
    const nbp = { ...params, subsequentBase: "stopa referencyjna NBP" };
    const hasGaps = (asOf: string) => treasuryBondMacroGaps(nbp, transfer, new Date(asOf), undefined, []);
    expect(hasGaps("2025-12-31T00:00:00.000Z")).toBe(false);
    expect(hasGaps("2026-02-01T00:00:00.000Z")).toBe(true);
  });
});

describe("treasury bond monthly coupon valuation", () => {
  const params: BondParamsInput = {
    issueDate: new Date("2026-01-15T00:00:00.000Z"),
    maturityDate: new Date("2027-01-15T00:00:00.000Z"),
    nominalValue: 100,
    firstPeriodRate: 5.75,
    subsequentBase: "stopa referencyjna NBP",
    marginOverBase: 0,
    capitalization: "brak",
    interestPayment: "co miesiąc",
  };
  const purchase = new Date("2026-01-15T00:00:00.000Z");
  const dataset = {
    ...EMPTY_DATASET,
    referenceRates: [
      { date: new Date("2025-12-04T00:00:00.000Z"), rate: 4.0 },
      { date: new Date("2026-03-05T00:00:00.000Z"), rate: 3.75 },
    ],
  };

  // Okres miesięczny to 1/12 stopy rocznej, jak w wypłatach PKO (ROR0623:
  // 0,44 / 0,50 / 0,54 … zł): 100 × 5,75% / 12 × 10/31 = 0,1546 → 100,15.
  // Act/365 dawało 100,16.
  it("accrues the first ROR0127 period as 1/12 of the annual rate", () => {
    expect(unitPrice(params, purchase, new Date("2026-01-25T00:00:00.000Z"), dataset))
      .toBe(100.15);
  });

  it("uses the current NBP rate and drops already-paid monthly coupons", () => {
    expect(unitPrice(params, purchase, new Date("2026-03-20T00:00:00.000Z"), dataset))
      .toBe(100.05);
  });
});
