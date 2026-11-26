import { describe, expect, it } from "vitest";
import { parseCsvImport } from "@/features/import/import-parser";
import { buildInvestorDataSnapshot, buildPortfolioLedger } from "@/sync/records/investor-snapshot";
import { computeXirr } from "@/domain/metrics/portfolio-metrics";
import { makeRecord } from "./helpers/records";

const portfolio = "11111111-1111-4111-8111-111111111111";
const asset = "22222222-2222-4222-8222-222222222222";
const refs = { portfolios: [{ id: portfolio, name: "P" }], instruments: [{ id: asset, symbol: "STK", name: "STK", currency: "PLN" }],
  existingTransactionIds: new Set<string>(), existingManualValuationIds: new Set<string>() };
const csv = ["date,portfolio,instrument,type,quantity,price,gross_amount,currency,created_at,updated_at",
  "2026-01-01,P,STK,sell,1,12,12,PLN,2025-01-01T00:00:01.000Z,2025-01-01T00:00:01.000Z",
  "2026-01-01,P,STK,buy,2,10,20,PLN,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z"].join("\n");

describe("financial exchange regressions", () => {
  it("preserves FIFO ordering through CSV and arbitrary record order", () => {
    const preview = parseCsvImport(csv, refs);
    expect(preview.errorRows).toEqual([]);
    const records = [makeRecord("account", portfolio, { recordType: "account", id: portfolio, name: "P", accountType: "custom", baseCurrency: "PLN" }),
      makeRecord("asset", asset, { recordType: "asset", id: asset, symbol: "STK", name: "STK", kind: "stock", currency: "PLN" }),
      ...preview.validRows.map((row) => makeRecord("transaction", row.payload!.id, row.payload)),
    ];
    const options = { asOf: new Date("2026-01-02T00:00:00Z"), strict: true };
    for (const input of [records, records.slice().reverse()]) {
      const ledger = buildPortfolioLedger(input, portfolio, options);
      expect(ledger.openLots.get(asset)?.map((lot) => lot.quantity)).toEqual([1]);
      expect(buildInvestorDataSnapshot(input, options).metrics.realizedPnl).toBe(2);
    }
  });
  it("rejects malformed ordering timestamps instead of replacing them with now", () => {
    expect(parseCsvImport(csv.replace("2025-01-01T00:00:01.000Z", "invalid"), refs).errorRows).toHaveLength(1);
  });
  it("rejects a foreign buy without its acquisition FX rate", () => {
    expect(parseCsvImport(csv.replaceAll(",PLN,", ",USD,"), refs).validRows).toHaveLength(0);
  });
  it("does not invent an annual rate for cashflows on one day", () => {
    const date = new Date("2026-01-01T00:00:00Z");
    expect(computeXirr([{ date, amount: -1000 }, { date, amount: 1000 }])).toBeNull();
  });
});
