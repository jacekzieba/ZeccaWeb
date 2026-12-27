import { warsawCalendarDay } from "@/lib/calendar-date";
import { lowercaseUuids } from "@/sync/records/encrypted-records";
import { z } from "@/lib/zod";
import { kindToAssetClass } from "@/domain/allocation/asset-class";
import { findOversells } from "@/domain/ledger/oversell";
import { ASSET_CLASSES } from "@/features/portfolios/asset-classes";
import { toOversellInput } from "./oversell-check";
import type {
  AllocationHistoryPoint,
  AllocationSlice,
  CashBalance,
  HoldingRow,
  IncomeSummary,
  InstrumentRow,
  InvestorDataSnapshot,
  PortfolioDetail,
  PortfolioMetrics,
  PortfolioSummary,
  SnapshotDiagnostic,
  SnapshotSettings,
  TransactionRow,
  ValuationPoint,
} from "@/domain/models/investor-data";
import {
  buildIncomeListsFromRows,
  type EarningBurdenCategory,
  type EarningBurdenRow,
  type EarningRow,
  type EmploymentType,
  type IncomeLists,
} from "@/domain/models/earnings";
import {
  computeMaxDrawdownPct,
  computeRealReturnPct,
  computeTotalReturnPct,
  computeXirr,
  computePeriodReturnPct,
  historySpanDays,
  type CashflowPoint,
} from "@/domain/metrics/portfolio-metrics";
import {
  hasMissingTreasuryCoupon,
  treasuryCouponPeriods,
  treasuryCouponCents,
  treasuryBondMacroGaps,
  valueCashBalances,
  valueInstrumentPosition,
  type PositionAssetInput,
  type PositionValuation,
  type CalculationQuality,
  type CalculationSource,
  type PositionValuationDataset,
  type FxRateInput,
} from "@/domain/valuation/position-valuator";
import {
  CPI_YOY,
  type CpiSeries,
  type ReferenceRateSeries,
} from "@/domain/valuation/bond-rates";
import {
  resolveFxRate,
  type FxTransactionInput,
  type MarketQuoteInput,
} from "@/domain/valuation/price-resolver";
import {
  knownTreasuryBondValuationParams,
  normalizeTreasuryBondParams,
} from "@/domain/valuation/treasury-bond-issues";
import type { DecryptedRecord } from "@/sync/records/encrypted-records";

/** Resolves how many units of the native (PLN) base currency one unit of the
 * chosen display currency is worth on a given date. Returns 1 for PLN so the
 * default view is byte-identical to the native computation (preserving macOS
 * parity); for EUR/USD it divides PLN amounts down into the display currency
 * using the per-day NBP history loaded into `fxRates`. */
type BaseToPln = (date: Date) => number;

function makeBaseToPln(
  displayCurrency: string,
  dataset: ParsedDataset,
): BaseToPln {
  if (displayCurrency === "PLN") {
    return () => 1;
  }
  const transactions = fxTransactionInputs(dataset);
  return (date) => {
    const resolved = resolveFxRate(
      displayCurrency,
      transactions,
      date,
      dataset.fxRates,
      { latestTransactionRate: dataset.useLatestTransactionFxRate },
    );
    // Missing/zero rate → fall back to 1 (no conversion) rather than divide by
    // zero. The UI never gets here for the as-of date: `useDisplayCurrency`
    // switches to PLN while `hasDisplayCurrencyRate` is false (DATA-002).
    return resolved.source !== "missing" && resolved.rate > EPSILON
      ? resolved.rate
      : 1;
  };
}

function fxTransactionInputs(dataset: ParsedDataset): FxTransactionInput[] {
  return dataset.transactions.map((transaction) => ({
    id: transaction.id,
    createdAt: transaction.createdAt ? toDate(transaction.createdAt) : null,
    transactionType: transaction.transactionType,
    currency: transaction.currency,
    grossAmount: transaction.grossAmount,
    fxRateToBase: transaction.fxRateToBase,
    targetCurrency: transaction.targetCurrency,
    targetGrossAmount: transaction.targetGrossAmount,
    date: toDate(transaction.date),
  }));
}

const fxTransactionsByRecords = new WeakMap<DecryptedRecord[], FxTransactionInput[]>();

/** Whether `currency` has a real rate on `asOf` (NBP series, then the user's own
 * transactions — the same resolution the snapshot uses). Without one the snapshot
 * would divide by 1 and label PLN amounts as USD/EUR (DATA-002). Parsed
 * transactions are cached per records array, since every page asks. */
export function hasDisplayCurrencyRate(
  records: DecryptedRecord[] | null,
  currency: string,
  fxRates: FxRateInput[],
  asOf: Date,
  options: { useLatestTransactionFxRate?: boolean } = {},
): boolean {
  if (currency.toUpperCase() === "PLN") return true;
  let transactions: FxTransactionInput[] = [];
  if (records) {
    const cached = fxTransactionsByRecords.get(records);
    transactions = cached ?? fxTransactionInputs(parseDataset(records, {}));
    if (!cached) fxTransactionsByRecords.set(records, transactions);
  }
  const resolved = resolveFxRate(currency.toUpperCase(), transactions, asOf, fxRates, {
    latestTransactionRate: options.useLatestTransactionFxRate ?? true,
  });
  return resolved.source !== "missing" && resolved.rate > EPSILON;
}

const APPLE_REFERENCE_DATE_UNIX_MS = Date.UTC(2001, 0, 1);
const EPSILON = 0.000001;
/** Resztka partii albo pozycji po sprzedaży, nie większa niż ta część
 * sprzedanej ilości, jest błędem arytmetyki (0,1 + 0,2 − 0,3), a nie
 * posiadaniem. Próg względny jak w natywnym LedgerEngine: 1 satoshi
 * (1e-8 BTC) zostaje, a stałe EPSILON je ukrywało. */
const DUST_TOLERANCE = 1e-9;

// A date must actually parse: an unparseable value would otherwise crash the
// snapshot build (Invalid time value) or stall the incremental series cursor.
const swiftDateSchema = z
  .union([z.number(), z.string()])
  .refine((value) => !Number.isNaN(toDate(value).getTime()), {
    message: "unparseable date",
  });

const accountPayloadSchema = z.object({
  recordType: z.literal("account"),
  id: z.string().uuid(),
  name: z.string(),
  accountType: z.string().optional(),
  baseCurrency: z.string().min(1),
  colorHex: z.string().optional(),
  targetAllocation: z.record(z.string(), z.number()).optional(),
});

const assetPayloadSchema = z.object({
  recordType: z.literal("asset"),
  id: z.string().uuid(),
  kind: z.string(),
  symbol: z.string(),
  name: z.string(),
  currency: z.string().min(1),
  exchange: z.string().nullable().optional(),
  country: z.string().nullable().optional(),
  isin: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  marketDataID: z.string().nullable().optional(),
  bondParams: z.object({
    parserVersion: z.number().optional(),
    sourceURL: z.string().optional(),
    issueDate: swiftDateSchema,
    maturityDate: swiftDateSchema,
    nominalValue: z.number(),
    firstPeriodRate: z.number(),
    subsequentBase: z.string(),
    marginOverBase: z.number(),
    capitalization: z.string(),
    interestPayment: z.string(),
  }).nullable().optional(),
  listedBondParams: z.unknown().nullable().optional(),
  depositParams: z.unknown().nullable().optional(),
});

const transferLotSchema = z.object({
  acquisitionDate: swiftDateSchema,
  quantity: z.number(),
  unitCost: z.number(),
  currency: z.string(),
  fxRateToBase: z.number().nullable().optional(),
});

const transactionPayloadSchema = z.object({
  recordType: z.literal("transaction"),
  id: z.string().uuid(),
  date: swiftDateSchema,
  bookingDate: swiftDateSchema.nullable().optional(),
  portfolioID: z.string().uuid(),
  instrumentID: z.string().uuid().nullable().optional(),
  transactionType: z.string(),
  quantity: z.number().nullable().optional(),
  price: z.number().nullable().optional(),
  grossAmount: z.number(),
  currency: z.string().min(1),
  fees: z.number(),
  taxes: z.number(),
  fxRateToBase: z.number().nullable().optional(),
  targetCurrency: z.string().nullable().optional(),
  targetGrossAmount: z.number().nullable().optional(),
  notes: z.string().optional(),
  externalImportID: z.string().nullable().optional(),
  sourcePortfolioID: z.string().uuid().nullable().optional(),
  transferKind: z.string().nullable().optional(),
  transferSourceKind: z.string().nullable().optional(),
  contributionTreatment: z.string().nullable().optional(),
  transferCostBasisMode: z.string().nullable().optional(),
  transferLots: z.array(transferLotSchema).nullable().optional(),
  createdAt: swiftDateSchema.optional(),
  updatedAt: swiftDateSchema.optional(),
});

const manualValuationPayloadSchema = z.object({
  recordType: z.literal("manualValuation"),
  id: z.string().uuid(),
  instrumentID: z.string().uuid(),
  date: swiftDateSchema,
  value: z.number(),
  currency: z.string().min(1),
  note: z.string().optional(),
  createdAt: swiftDateSchema.optional(),
  updatedAt: swiftDateSchema.optional(),
});

const marketQuotePayloadSchema = z.object({
  recordType: z.literal("marketQuote"),
  id: z.string().uuid(),
  instrumentID: z.string().uuid(),
  date: swiftDateSchema,
  price: z.number(),
  quality: z.enum(["fresh", "stale", "estimated", "partial", "unavailable"]).optional(),
  priceType: z.enum(["clean", "dirty"]).optional(),
  currency: z.string().min(1),
  source: z.string().optional(),
  previousClose: z.number().nullable().optional(),
  createdAt: swiftDateSchema.optional(),
  updatedAt: swiftDateSchema.optional(),
});

const incomePayloadSchema = z.object({
  recordType: z.literal("income"),
  id: z.string().uuid(),
  entryKind: z.enum(["earning", "burden"]),
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  employmentType: z.string().nullable().optional(),
  enteredAmount: z.number().nullable().optional(),
  currency: z.string().nullable().optional(),
  fxRateToPLN: z.number().nullable().optional(),
  plnAmount: z.number().nullable().optional(),
  source: z.string().nullable().optional(),
  burdenCategory: z.string().nullable().optional(),
  amountPLN: z.number().nullable().optional(),
  note: z.string().nullable().optional(),
});

const settingsPayloadSchema = z.object({
  recordType: z.literal("settings"),
  id: z.string().uuid().optional(),
  syncMode: z.string().optional(),
  accountProvider: z.string().optional(),
  telemetryEnabled: z.boolean().optional(),
  hasAcknowledgedPrivacyDisclosure: z.boolean().optional(),
  baseCurrency: z.string().min(1).optional(),
  showBelkaTax: z.boolean().optional(),
  useFIFO: z.boolean().optional(),
  showRealReturns: z.boolean().optional(),
  autoRefreshEnabled: z.boolean().optional(),
  selectedProvider: z.string().optional(),
  fxProvider: z.string().optional(),
  inflationRegion: z.string().optional(),
  inflationRate: z.number().optional(),
  appLanguage: z.string().optional(),
  updatedAt: swiftDateSchema.optional(),
});

type AccountPayload = z.infer<typeof accountPayloadSchema>;
type AssetPayload = z.infer<typeof assetPayloadSchema>;
type TransactionPayload = z.infer<typeof transactionPayloadSchema> & {
  estimatedCoupon?: boolean;
  /** Kurs do PLN z historii NBP z dnia transakcji, wyliczony przy wczytaniu dla
   * transakcji w walucie obcej BEZ własnego `fxRateToBase`. Nie pochodzi z
   * synchronizacji. Używany wyłącznie do przepływów (wpłaty/wypłaty, XIRR, TWR)
   * i podsumowania dywidend/opłat — koszt partii i wycena go nie czytają. */
  historicalFxRateToBase?: number;
};
type ManualValuationPayload = z.infer<typeof manualValuationPayloadSchema>;
type MarketQuotePayload = z.infer<typeof marketQuotePayloadSchema>;
type IncomePayload = z.infer<typeof incomePayloadSchema>;
type SettingsPayload = z.infer<typeof settingsPayloadSchema>;

type Ledger = {
  positions: Map<string, number>;
  cashBalances: Map<string, number>;
  openLots: Map<string, OpenLot[]>;
  couponDays: Map<string, number[]>;
  estimatedCoupons: Set<string>;
};

type OpenLot = {
  purchaseDate: Date;
  quantity: number;
  costPerUnit: number;
  currency: string;
  fxRateToBase?: number | null;
};

type ParsedDataset = {
  accounts: AccountPayload[];
  assets: AssetPayload[];
  transactions: TransactionPayload[];
  manualValuations: ManualValuationPayload[];
  marketQuotes: MarketQuotePayload[];
  /** Daily quotes fetched live from a market-data provider (e.g. Yahoo) and
   * injected via options, rather than parsed from synced `marketQuote` records.
   * Already in resolver-ready form (keyed by instrumentID, dates as `Date`). */
  externalMarketQuotes: MarketQuoteInput[];
  income: IncomePayload[];
  settings: SettingsPayload[];
  fxRates: FxRateInput[];
  useMarketQuotes: boolean;
  useLatestTransactionFxRate: boolean;
  /** Optional CPI override for inflation-indexed bond valuation; see
   * `SnapshotBuildOptions.cpi`. Undefined → hardcoded GUS table. */
  cpi?: CpiSeries;
  /** Optional NBP reference-rate history; undefined uses the fallback table. */
  referenceRates?: ReferenceRateSeries;
  /**
   * Optional CPI series (revised/current GUS values) used for the portfolio's
   * real-return metric. Kept separate from `cpi` (as-announced) because GUS
   * revises the index annually while treasury-bond coupons stay fixed on the
   * originally announced value. Undefined → hardcoded GUS table.
   */
  metricsCpi?: CpiSeries;
  /** Records that failed schema validation and were skipped (lenient mode). */
  skipped: SkippedRecord[];
};

/** A synced record the runtime could not decode. Carries only the record id,
 * type and a short issue string — never payload contents. */
export type SkippedRecord = {
  id: string;
  type: string;
  issue: string;
};

export type SnapshotBuildOptions = {
  fxRates?: FxRateInput[];
  /** Live daily market quotes (per instrument) used to fill day-to-day price
   * movement in the valuation history between sparse manual valuations. Only
   * consulted when `useMarketQuotes` is set. */
  marketQuotes?: MarketQuoteInput[];
  asOf?: Date;
  historyGranularity?: "monthly" | "daily";
  useMarketQuotes?: boolean;
  useLatestTransactionFxRate?: boolean;
  /** Presentation currency for all monetary fields. Defaults to the native base
   * (PLN). When set to EUR/USD the snapshot is converted using per-day NBP rates
   * from `fxRates`; percentages, allocation and the performance index stay
   * currency-consistent because flows and values convert together. */
  displayCurrency?: string;
  /** CPI series (klucz "RRRR-MM" → CPI r/r %) for pricing inflation-indexed
   * treasury bonds. When omitted, the hardcoded GUS table in `bond-rates` is
   * used. Injecting a series lets callers value bonds against a specific
   * inflation path — e.g. cross-platform parity with the native engine, which
   * takes its CPI series as an explicit parameter. */
  cpi?: CpiSeries;
  /** NBP reference-rate history for ROR/DOR valuation. */
  referenceRates?: ReferenceRateSeries;
  /** Revised CPI series for the real-return metric; see the field of the same
   * name on `ParsedDataset`. Undefined → hardcoded GUS table. */
  metricsCpi?: CpiSeries;
  /**
   * When true, a record that fails schema validation throws instead of being
   * skipped. Used by the parity/certification path so a schema drift from the
   * native app fails loudly in CI; the runtime UI leaves it false so one bad
   * record degrades to a warning rather than blanking the dashboard.
   */
  strict?: boolean;
};

/** Jedna otwarta partia w koszcie pozycji: koszt w walucie partii oraz w PLN po kursie z dnia
 * zakupu i po bieżącym. Waluta prezentacji przelicza z niej koszt kursem z dnia zakupu, zamiast
 * dzielić koszt w PLN przez dzisiejszy kurs (ADR-0009, natywnie `HoldingCostLeg`). */
type CostLeg = {
  purchaseDate: Date;
  currency: string;
  nativeCost: number;
  costBase: number;
  costBaseAtCurrentFx: number;
};

type PortfolioValuation = {
  quality: CalculationQuality;
  asOf: Date;
  reasons: string[];
  sources: CalculationSource[];
  positions: Map<string, PositionValuation & { quantity: number; costBasis: number }>;
  totalValue: number;
  holdingsValue: number;
  cashValue: number;
  costBasis: number;
  /** Efekt kursowy w zysku niezrealizowanym (PLN): koszt po kursie bieżącym − po kursie zakupu. */
  fxEffect: number;
  /** Partie składające się na `costBasis` — z nich waluta prezentacji liczy koszt (ADR-0009). */
  costLegs: CostLeg[];
  positionCount: number;
  allocationValues: Map<string, number>;
};

export function buildInvestorDataSnapshot(
  records: DecryptedRecord[],
  options: SnapshotBuildOptions = {},
): InvestorDataSnapshot {
  const dataset = parseDataset(records, options);
  const baseCurrency = getBaseCurrency(dataset);
  const displayCurrency = (options.displayCurrency ?? baseCurrency).toUpperCase();
  const asOf = getAsOf(records, dataset, options);
  const baseToPln = makeBaseToPln(displayCurrency, dataset);
  const accounts = getAccounts(dataset, baseCurrency);
  // Dataset-level valuation inputs are shared by every per-account loop below;
  // build them once instead of once per (loop × account).
  const precomputed = precomputeValuation(dataset);
  const portfolios = accounts.map((account) =>
    buildPortfolioSummary(account, dataset, asOf, baseToPln, precomputed),
  );
  const totalValue = portfolios.reduce(
    (sum, portfolio) => sum + portfolio.value,
    0,
  );
  const asOfRate = baseToPln(asOf);
  const cash =
    accounts.reduce((sum, account) => {
      const transactions = transactionsForPortfolio(dataset.transactions, account.id);
      const ledger = computeLedger(transactions, asOf);
      return sum + valueCash(ledger, dataset, asOf, precomputed.valuationDataset);
    }, 0) / asOfRate;
  const valuationSeries = convertSeriesCurrency(
    buildValuationSeries(accounts, dataset, asOf, options, precomputed),
    baseToPln,
  );
  const monthlyChange = calculateMonthlyChange(valuationSeries);
  const income = buildIncomeSummary(dataset.income, asOfRate);
  const cashflows = buildCashflowSummary(accounts, dataset, asOf, baseToPln);
  const netInvestedSeries = buildNetInvestedSeries(
    accounts,
    dataset,
    valuationSeries,
    baseToPln,
  );
  const performanceSeries = buildPerformanceSeries(
    accounts,
    dataset,
    valuationSeries,
    baseToPln,
  );
  const openPositionStats = buildOpenPositionStats(
    accounts,
    dataset,
    asOf,
    baseToPln,
    precomputed,
    displayCurrency,
  );
  const metrics = buildMetrics(
    accounts,
    dataset,
    asOf,
    totalValue,
    performanceSeries,
    valuationSeries,
    baseToPln,
    openPositionStats,
  );

  const externalFlowByDay = buildExternalFlowByDay(accounts, dataset, baseToPln);
  return {
    externalFlowSeries: valuationSeries.map((point) => ({ ...point, value: externalFlowByDay.get(startOfLocalDay(toDate(point.date)).toISOString()) ?? 0 })),
    asOf: asOf.toISOString(),
    totalValue,
    monthlyChange,
    cash,
    income,
    cashflows,
    portfolios,
    valuationSeries,
    netInvestedSeries,
    performanceSeries,
    // Allocation is a set of ratios, so it stays currency-invariant and is
    // computed from the native PLN valuation.
    allocation: buildAllocation(accounts, dataset, asOf, precomputed),
    metrics,
    settings: getTelemetrySettings(dataset),
    diagnostics: collectDiagnostics(accounts, dataset, asOf),
  };
}

/**
 * Surfaces the data gaps the valuation would otherwise paper over: a held asset
 * with no resolvable price (dropped from the total), a foreign currency with no
 * FX rate (silently treated as 1:1 PLN), or a bond period with no CPI/reference
 * reading (rate fell back to margin-only). Carries symbols/currencies but no
 * amounts, so it is safe to log or send as telemetry.
 */
function collectDiagnostics(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
): SnapshotDiagnostic[] {
  const assetsByID = new Map(dataset.assets.map((asset) => [asset.id, asset]));
  const valuationDataset = toPositionValuationDataset(dataset);
  const diagnostics: SnapshotDiagnostic[] = [];
  const missingPrice = new Set<string>();
  const missingFx = new Set<string>();
  const bondGap = new Set<string>();

  // A record the runtime couldn't decode was dropped rather than crashing the
  // view; report it (by type only) so the gap is visible, not silent.
  for (const type of new Set(dataset.skipped.map((record) => record.type))) {
    diagnostics.push({ code: "record-skipped", severity: "warning", context: type });
  }

  // A transaction that decoded fine but lacks an instrument, a quantity or a
  // price is skipped by both engines. Import lets such a record through on a
  // warning, so without this the record would sit in the data contributing
  // nothing and the gap would be invisible.
  for (const type of new Set(
    dataset.transactions
      .filter(isIncompleteInstrumentTransaction)
      .map((transaction) => transaction.transactionType),
  )) {
    diagnostics.push({ code: "transaction-incomplete", severity: "warning", context: type });
  }

  // Sprzedaż ponad stan: silnik odcina ją do posiadanych sztuk i księguje wpływ tylko za
  // nie (natywnie taki zapis jest odrzucany). Bez tego wpis siedziałby w danych, a gotówka
  // różniłaby się od wyciągu brokera bez śladu przyczyny.
  const oversoldInstruments = new Set(
    findOversells(
      dataset.transactions.flatMap((transaction) => {
        const input = toOversellInput(transaction, transaction.id);
        return input && input.dateMs <= asOf.getTime() ? [input] : [];
      }),
    ).map((issue) => issue.instrumentID),
  );
  for (const instrumentID of oversoldInstruments) {
    const asset = assetsByID.get(instrumentID);
    const label = asset?.symbol?.trim() || asset?.name?.trim() || instrumentID.slice(0, 8);
    diagnostics.push({ code: "oversell", severity: "warning", context: label });
  }

  const checkFx = (currency: string) => {
    const code = currency.trim().toUpperCase();
    if (code === "PLN" || !/^[A-Z]{3}$/.test(code) || missingFx.has(code)) return;
    const resolved = resolveFxRate(code, valuationDataset.transactions, asOf, dataset.fxRates, {
      latestTransactionRate: dataset.useLatestTransactionFxRate,
    });
    if (resolved.source === "missing") {
      missingFx.add(code);
      diagnostics.push({ code: "fx-missing", severity: "warning", context: code });
    }
  };

  for (const account of accounts) {
    const ledger = computeLedger(
      transactionsForPortfolio(dataset.transactions, account.id),
      asOf,
    );

    for (const id of ledger.estimatedCoupons) {
      diagnostics.push({ code: "bond-estimated-coupon", severity: "info", context: assetsByID.get(id)?.symbol || id });
    }
    for (const [instrumentID, quantity] of ledger.positions) {
      if (quantity <= 0) continue;
      const asset = assetsByID.get(instrumentID);
      const assetInput = toPositionAssetInput(asset);
      const lots = ledger.openLots.get(instrumentID) ?? [];
      const valuation = valueInstrumentPosition({
        instrumentID,
        quantity,
        asset: assetInput,
        lots,
        dataset: valuationDataset,
        asOf,
      });
      const label = asset?.symbol?.trim() || asset?.name?.trim() || instrumentID.slice(0, 8);

      if (valuation.source === "missing" && !missingPrice.has(instrumentID)) {
        missingPrice.add(instrumentID);
        diagnostics.push({ code: "price-missing", severity: "warning", context: label });
      } else {
        checkFx(valuation.currency);
      }

      if (
        assetInput?.kind === "treasuryBond" &&
        assetInput.bondParams &&
        valuation.source === "treasuryBond"
      ) {
        if (hasMissingTreasuryCoupon(assetInput.bondParams, lots, asOf, ledger.couponDays.get(instrumentID))) {
          diagnostics.push({ code: "bond-missing-coupon", severity: "warning", context: label });
        }
        if (bondGap.has(instrumentID)) continue;
        const earliestPurchase = lots.reduce(
          (min, lot) => (lot.purchaseDate.getTime() < min.getTime() ? lot.purchaseDate : min),
          asOf,
        );
        if (
          treasuryBondMacroGaps(
            assetInput.bondParams,
            earliestPurchase,
            asOf,
            dataset.cpi,
            dataset.referenceRates,
          )
        ) {
          bondGap.add(instrumentID);
          diagnostics.push({ code: "bond-missing-macro", severity: "info", context: label });
        }
      }
    }

    for (const [currency, amount] of ledger.cashBalances) {
      if (Math.abs(amount) > EPSILON) checkFx(currency);
    }
  }

  return diagnostics;
}

/** Divides each valuation point by the display-currency rate on that point's
 * own date, so a multi-year chart reflects how FX moved over time. The rate is
 * read at end-of-day to match the instant `buildValuationSeries` values each
 * point (it labels points with the day start but values them at the day end). */
function convertSeriesCurrency(
  series: InvestorDataSnapshot["valuationSeries"],
  baseToPln: BaseToPln,
): InvestorDataSnapshot["valuationSeries"] {
  return series.map((point) => ({
    ...point,
    value: point.value / baseToPln(endOfLocalDay(new Date(point.date))),
  }));
}

/** Latest settings record by `updatedAt`. Used for both base currency and the
 * telemetry gate so they agree on which record "wins". */
function getLatestSettings(dataset: ParsedDataset): SettingsPayload | undefined {
  return dataset.settings
    .slice()
    .sort(
      (left, right) =>
        toDate(left.updatedAt ?? 0).getTime() -
        toDate(right.updatedAt ?? 0).getTime(),
    )
    .at(-1);
}

/** Surface only the gate-relevant flags. Defaults mirror native
 * `InvestorAppSettings`: telemetry opt-in is on, but stays gated until the
 * privacy disclosure is acknowledged — so no record means the gate is closed. */
function getTelemetrySettings(dataset: ParsedDataset): SnapshotSettings {
  const latest = getLatestSettings(dataset);
  return {
    telemetryEnabled: latest?.telemetryEnabled ?? true,
    hasAcknowledgedPrivacyDisclosure:
      latest?.hasAcknowledgedPrivacyDisclosure ?? false,
    syncMode: latest?.syncMode ?? null,
  };
}

/** Build a time-weighted-return index (growth of 100) from the valuation series,
 * removing the effect of deposits/withdrawals so the line reflects real
 * performance rather than how much capital was added. */
function buildExternalFlowByDay(
  accounts: AccountPayload[], dataset: ParsedDataset, baseToPln: BaseToPln,
): Map<string, number> {
  const accountIds = new Set(accounts.map((account) => account.id));
  // Net capital flowing INTO the portfolio per calendar day (deposit +, withdrawal −).
  // Flows convert at their own date to match the already-converted valuation
  // series, so the time-weighted index reflects the display currency.
  const flowByDay = new Map<string, number>();
  for (const transaction of dataset.transactions) {
    if (!accountIds.has(transaction.portfolioID)) continue;
    const external = externalCashflowBaseAmount(transaction);
    if (external == null) continue;
    const converted = external / baseToPln(toDate(transaction.date));
    const key = startOfLocalDay(toDate(transaction.date)).toISOString();
    flowByDay.set(key, (flowByDay.get(key) ?? 0) - converted); // −converted = into portfolio
  }

  return flowByDay;
}

function buildPerformanceSeries(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  valuationSeries: InvestorDataSnapshot["valuationSeries"],
  baseToPln: BaseToPln,
): InvestorDataSnapshot["valuationSeries"] {
  if (valuationSeries.length === 0) return [];

  const flowByDay = buildExternalFlowByDay(accounts, dataset, baseToPln);

  const dayKey = (iso: string) => startOfLocalDay(new Date(iso)).toISOString();
  let index = 100;
  let previousValue = valuationSeries[0].value;

  return valuationSeries.map((point, i) => {
    if (i > 0) {
      if (previousValue > EPSILON) {
        const flow = flowByDay.get(dayKey(point.date)) ?? 0;
        // Mirrors the native PerformanceEngine.periodReturn: divide the period
        // gain by the capital actually at work during the period — the opening
        // value plus any same-day inflow. Dividing by the opening value alone
        // makes a large deposit-and-buy into a near-empty account divide a tiny
        // accrual by cash dust and explode the index. Clamp the per-period
        // factor at 0 so a >100% drop can't drive the index negative.
        const denominator = previousValue + Math.max(flow, 0);
        const periodReturn = (point.value - flow - previousValue) / denominator;
        index *= Math.max(0, 1 + periodReturn);
      }
      previousValue = point.value;
    }
    return { label: point.label, date: point.date, value: index };
  });
}

/** Aggregate portfolio dividends / interest / fees / taxes from transactions,
 * converted to the base currency. */
function buildCashflowSummary(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
  baseToPln: BaseToPln,
): InvestorDataSnapshot["cashflows"] {
  const accountIds = new Set(accounts.map((account) => account.id));
  let dividends = 0;
  let interest = 0;
  let fees = 0;
  let taxes = 0;
  const monthly = new Map<string, { dividends: number; interest: number }>();
  const addMonthly = (date: Date, kind: "dividends" | "interest", amount: number) => {
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    const bucket = monthly.get(month) ?? { dividends: 0, interest: 0 };
    bucket[kind] += amount;
    monthly.set(month, bucket);
  };
  // Otwarte lokaty (FIFO per portfel i instrument), koszt w walucie prezentacji po kursie
  // z dnia otwarcia — do wyliczenia odsetek przy zamknięciu.
  const openDeposits = new Map<string, { quantity: number; unitCost: number }[]>();

  for (const transaction of dataset.transactions) {
    if (!accountIds.has(transaction.portfolioID)) continue;
    if (toDate(transaction.date).getTime() > asOf.getTime()) continue;

    // Convert PLN booked amounts into the display currency at the rate on the
    // transaction's own date, so a lifetime dividend total reflects FX history.
    const ownRate = transaction.fxRateToBase || transaction.historicalFxRateToBase;
    const transactionRate =
      transaction.currency === "PLN" || !ownRate || ownRate <= 0 ? 1 : ownRate;
    const fxRate = transactionRate / baseToPln(toDate(transaction.date));
    const gross = transaction.grossAmount * fxRate;

    fees += transaction.fees * fxRate;
    taxes += transaction.taxes * fxRate;

    switch (transaction.transactionType) {
      case "dividend":
        dividends += gross;
        addMonthly(toDate(transaction.date), "dividends", gross);
        break;
      case "interest":
      case "bondCoupon":
        interest += gross;
        addMonthly(toDate(transaction.date), "interest", gross);
        break;
      // Odsetki od lokaty to nie osobna transakcja, tylko różnica między kwotą przy
      // zamknięciu a wpłaconą przy otwarciu — tak liczy je natywny LedgerEngine
      // (`dividendsInterest += max(0, kwota − koszt)`); web pomijał je w „odsetkach”.
      case "depositOpen": {
        const key = `${transaction.portfolioID}|${transaction.instrumentID ?? ""}`;
        const lots = openDeposits.get(key) ?? [];
        lots.push({ quantity: 1, unitCost: gross });
        openDeposits.set(key, lots);
        break;
      }
      case "depositClose": {
        const key = `${transaction.portfolioID}|${transaction.instrumentID ?? ""}`;
        const lots = openDeposits.get(key) ?? [];
        let remaining = (transaction.quantity ?? 0) > EPSILON ? transaction.quantity! : 1;
        let cost = 0;
        while (remaining > EPSILON && lots.length > 0) {
          const take = Math.min(lots[0].quantity, remaining);
          cost += take * lots[0].unitCost;
          lots[0].quantity -= take;
          remaining -= take;
          if (lots[0].quantity <= EPSILON) lots.shift();
        }
        interest += Math.max(0, gross - cost);
        addMonthly(toDate(transaction.date), "interest", Math.max(0, gross - cost));
        break;
      }
      case "fee":
        fees += gross;
        break;
      case "tax":
        taxes += gross;
        break;
    }
  }

  return {
    dividends,
    interest,
    fees,
    taxes,
    monthly: [...monthly.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, sums]) => ({ month, ...sums })),
  };
}

/** Amount of an external (investor ⇄ portfolio) cashflow in the base currency,
 * signed from the investor's perspective: contributions negative, distributions
 * positive. Returns null for non-external (internal) transactions. */
function externalCashflowBaseAmount(
  transaction: TransactionPayload,
): number | null {
  const base = transactionBaseAmount(transaction);
  switch (transaction.transactionType) {
    case "cashDeposit":
    case "transferIn":
    // A transfer in from another of the user's accounts is fresh capital from
    // the scoped portfolio's perspective, not market performance — counting it
    // as a contribution keeps the time-weighted index, XIRR and net-invested
    // honest in the per-portfolio view. In the aggregate view it cancels
    // against the paired `transferOut` on the source account, so the total
    // stays neutral. Both cash and asset transfers carry their value in
    // grossAmount (the native editor books an asset transfer's grossAmount as
    // the summed lot cost basis, Σ quantity × unitCost), so the flow is
    // neutralised here just like cash — the holding's market value entering the
    // valuation is offset by this flow, leaving only any embedded gain.
    case "accountTransferIn":
      return -base;
    case "cashWithdrawal":
    case "transferOut":
      return base;
    case "correction":
      return -base;
    default:
      return null;
  }
}

/** Like {@link externalCashflowBaseAmount}, but for the "net contributions"
 * (wpłaty) line rather than performance neutralisation. A transfer in from
 * another of the user's own accounts is an internal reallocation, not fresh
 * external capital, so it counts as a contribution only when the user marked it
 * `countAsContribution` — mirroring native HistoryEngine.contributionFlowAmount
 * (default `ignoreForContributions`). It is still neutralised for TWR/XIRR via
 * {@link externalCashflowBaseAmount}. */
function contributionBaseAmount(
  transaction: TransactionPayload,
): number | null {
  const base = transactionBaseAmount(transaction);
  switch (transaction.transactionType) {
    case "cashDeposit":
    case "transferIn":
      return -base;
    case "accountTransferIn":
      return transaction.contributionTreatment === "countAsContribution"
        ? -base
        : null;
    case "cashWithdrawal":
    case "transferOut":
      return base;
    case "correction":
      return -base;
    default:
      return null;
  }
}

function transactionBaseAmount(transaction: TransactionPayload): number {
  if (transaction.currency === "PLN") return transaction.grossAmount;
  const rate = transaction.fxRateToBase || transaction.historicalFxRateToBase;
  return rate ? transaction.grossAmount * rate : transaction.grossAmount;
}

/** Wpłata w USD bez `fxRateToBase` wchodzi do wyceny po kursie NBP z tego dnia,
 * więc przepływ też musi — inaczej różnica (tu 300 zł na wpłacie 100 USD) jest
 * liczona jako zysk i zawyża TWR/XIRR. Bez żadnego kursu z historii zostaje 1:1
 * (jak dotąd); przed pierwszym punktem historii bierzemy najnowszy znany kurs,
 * tak jak natywny HistoryEngine. */
function withHistoricalFxRate(
  transaction: TransactionPayload,
  history: FxRateInput[],
): TransactionPayload {
  if (transaction.currency === "PLN" || (transaction.fxRateToBase ?? 0) > 0) {
    return transaction;
  }
  const atDate = resolveFxRate(transaction.currency, [], toDate(transaction.date), history);
  const rate =
    atDate.source === "history"
      ? atDate.rate
      : history
          .filter((entry) => entry.currency === transaction.currency && entry.rate > 0)
          .sort((a, b) => a.date.getTime() - b.date.getTime())
          .at(-1)?.rate;
  return rate ? { ...transaction, historicalFxRateToBase: rate } : transaction;
}

function lotBaseCost(lot: OpenLot, currentRate: number): number {
  const rate = lot.currency === "PLN" ? 1 : lot.fxRateToBase && lot.fxRateToBase > 0 ? lot.fxRateToBase : currentRate;
  return lot.quantity * lot.costPerUnit * rate;
}

function buildOpenPositionStats(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
  baseToPln: BaseToPln,
  precomputed: PrecomputedValuation,
  displayCurrency: string,
): { unrealizedPnl: number; unrealizedPnlPct: number; unrealizedFxEffect: number } {
  let holdingsValue = 0;
  let costBasis = 0;
  let fxEffect = 0;
  const costLegs: CostLeg[] = [];

  for (const account of accounts) {
    const ledger = computeLedger(
      transactionsForPortfolio(dataset.transactions, account.id),
      asOf,
    );
    const valuation = valuePortfolio(ledger, dataset, asOf, { precomputed });
    holdingsValue += valuation.holdingsValue;
    costBasis += valuation.costBasis;
    fxEffect += valuation.fxEffect;
    costLegs.push(...valuation.costLegs);
  }

  if (displayCurrency === "PLN") {
    const unrealizedPnlBase = holdingsValue - costBasis;
    return {
      unrealizedPnl: unrealizedPnlBase,
      unrealizedPnlPct: costBasis > EPSILON ? (unrealizedPnlBase / costBasis) * 100 : 0,
      unrealizedFxEffect: fxEffect,
    };
  }

  // ADR-0009: koszt w walucie prezentacji po jej kursie z dnia zakupu — partia w tej walucie po
  // własnym koszcie. Dzielenie kosztu w PLN przez dzisiejszy kurs pokazywało zysk i efekt kursowy
  // na pozycji, która w walucie prezentacji stoi w miejscu.
  const asOfRate = baseToPln(asOf);
  const purchaseRates = new Map<number, number>();
  let cost = 0;
  let costAtCurrentFx = 0;
  for (const leg of costLegs) {
    if (leg.currency.toUpperCase() === displayCurrency) {
      cost += leg.nativeCost;
      costAtCurrentFx += leg.nativeCost;
      continue;
    }
    const day = leg.purchaseDate.getTime();
    const purchaseRate = purchaseRates.get(day) ?? baseToPln(leg.purchaseDate);
    purchaseRates.set(day, purchaseRate);
    cost += leg.costBase / purchaseRate;
    costAtCurrentFx += leg.costBaseAtCurrentFx / asOfRate;
  }
  const unrealizedPnl = holdingsValue / asOfRate - cost;
  return {
    unrealizedPnl,
    unrealizedPnlPct: cost > EPSILON ? (unrealizedPnl / cost) * 100 : 0,
    unrealizedFxEffect: costAtCurrentFx - cost,
  };
}

/** Cumulative net external capital (contributions − withdrawals) at each
 * valuation date, in display currency, so the deposits line can be overlaid on
 * the value line. Each flow is converted at its own date, consistent with the
 * `netInvested` metric and the already-converted valuation series. */
function buildNetInvestedSeries(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  valuationSeries: ValuationPoint[],
  baseToPln: BaseToPln,
): ValuationPoint[] {
  const accountIds = new Set(accounts.map((account) => account.id));
  const flows = dataset.transactions
    .filter((transaction) => accountIds.has(transaction.portfolioID))
    .map((transaction) => {
      const plnAmount = contributionBaseAmount(transaction);
      if (plnAmount == null) return null;
      const date = toDate(transaction.date);
      // Contributions increase invested capital, so negate the investor-signed flow.
      // Bucket by calendar day: the valuation series labels points at the day
      // start but values them at the day end, so a same-day flow must count for
      // that point. Comparing the raw timestamp instead would push an
      // afternoon deposit one point ahead of the value that already reflects it.
      return { time: startOfLocalDay(date).getTime(), invested: -(plnAmount / baseToPln(date)) };
    })
    .filter((flow): flow is { time: number; invested: number } => flow !== null)
    .sort((a, b) => a.time - b.time);

  return valuationSeries.map((point) => {
    const cutoff = startOfLocalDay(toDate(point.date)).getTime();
    let cumulative = 0;
    for (const flow of flows) {
      if (flow.time > cutoff) break;
      cumulative += flow.invested;
    }
    return { label: point.label, date: point.date, value: cumulative };
  });
}

/** External-flow cashflows for XIRR, as of an arbitrary date — shared by the
 * point-in-time xirrPct and the resampled xirrHistory below, so the two
 * can never drift apart on what counts as a flow. */
function buildXirrCashflows(
  accountIds: Set<string>,
  dataset: ParsedDataset,
  asOf: Date,
  terminalValue: number,
  baseToPln: BaseToPln,
): CashflowPoint[] {
  const cashflows: CashflowPoint[] = [];
  for (const transaction of dataset.transactions) {
    if (!accountIds.has(transaction.portfolioID)) continue;
    if (toDate(transaction.date).getTime() > asOf.getTime()) continue;
    const date = startOfLocalDay(toDate(transaction.date));
    // Convert each flow at its own date so XIRR is stated in the display
    // currency consistently with the (already converted) terminal value.
    const rate = baseToPln(date);
    // XIRR must neutralise every external flow, including internal account
    // transfers, so it uses the broad external-flow definition.
    const external = externalCashflowBaseAmount(transaction);
    if (external != null) {
      cashflows.push({ date, amount: external / rate });
    }
  }
  if (terminalValue > EPSILON) {
    cashflows.push({ date: startOfLocalDay(asOf), amount: terminalValue });
  }
  return cashflows;
}

/** Trailing xirrPct, resampled at up to `points` dates spread across the
 * available valuation history (most recent last). Recomputes XIRR at each
 * sampled date using only the flows that had happened by then — same
 * definition as xirrPct, just sampled monthly-ish instead of once. Feeds the
 * KPI sparkline only; not a metric shown on its own.
 *
 * Takes valuationSeries (real money), NOT performanceSeries — the latter is
 * a time-weighted return INDEX (growth of 100), and feeding an index value
 * into XIRR as if it were a terminal portfolio value produces nonsense. */
function buildXirrHistory(
  accountIds: Set<string>,
  dataset: ParsedDataset,
  valuationSeries: InvestorDataSnapshot["valuationSeries"],
  baseToPln: BaseToPln,
  points = 12,
): ValuationPoint[] {
  if (valuationSeries.length < 2) return [];

  const step = Math.max(1, Math.floor((valuationSeries.length - 1) / (points - 1)));
  const indexes: number[] = [];
  for (let i = valuationSeries.length - 1; i >= 0 && indexes.length < points; i -= step) {
    indexes.push(i);
  }
  const sampled = indexes.sort((a, b) => a - b).map((i) => valuationSeries[i]);

  const samples: ValuationPoint[] = [];
  for (const point of sampled) {
    const asOf = toDate(point.date);
    const rate = computeXirr(buildXirrCashflows(accountIds, dataset, asOf, point.value, baseToPln));
    if (rate != null) samples.push({ label: point.label, date: point.date, value: rate * 100 });
  }
  return samples;
}

function buildMetrics(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
  totalValue: number,
  performanceSeries: InvestorDataSnapshot["performanceSeries"],
  valuationSeries: InvestorDataSnapshot["valuationSeries"],
  baseToPln: BaseToPln,
  openPositionStats: { unrealizedPnl: number; unrealizedPnlPct: number; unrealizedFxEffect: number },
): PortfolioMetrics {
  const accountIds = new Set(accounts.map((account) => account.id));
  let netInvested = 0;

  for (const transaction of dataset.transactions) {
    if (!accountIds.has(transaction.portfolioID)) continue;
    if (toDate(transaction.date).getTime() > asOf.getTime()) continue;
    const date = toDate(transaction.date);
    const rate = baseToPln(date);
    // Net-invested counts only genuine contributions: an unflagged account
    // transfer is an internal move, not fresh capital (parity with native).
    const contribution = contributionBaseAmount(transaction);
    if (contribution != null) {
      netInvested -= contribution / rate; // contribution increases invested
    }
  }

  const cashflows = buildXirrCashflows(accountIds, dataset, asOf, totalValue, baseToPln);
  const xirr = computeXirr(cashflows);
  const externalFlows = totalValue > EPSILON ? cashflows.slice(0, -1) : cashflows;
  // Okres inwestowania kończy się na dacie wyceny tylko dopóki w portfelu jest
  // wartość; po całkowitej wypłacie liczy się do ostatniego przepływu, inaczej
  // zamknięty po kilku dniach portfel „starzałby się” do rocznego XIRR.
  const lastFlowTime = externalFlows.reduce((max, flow) => Math.max(max, flow.date.getTime()), 0);
  const periodEnd = totalValue > EPSILON || lastFlowTime === 0 ? asOf : new Date(lastFlowTime);
  const historyDays = historySpanDays(externalFlows, periodEnd);
  const periodReturnPct = computePeriodReturnPct(externalFlows, totalValue, periodEnd);
  // The sampled series' own last point lands near `asOf` but not exactly on
  // it (valuationSeries's last entry vs. the precise totalValue/asOf pair
  // above can differ by a rounding tick), so it drifts a hair from `xirr`.
  // The sparkline's endpoint must read as the *same* number as the headline
  // above it, not an approximation of it — overwrite the last sample with
  // the authoritative value instead of trusting the resample to land on it.
  const xirrSamples = buildXirrHistory(accountIds, dataset, valuationSeries, baseToPln);
  const xirrSeries =
    xirr != null && xirrSamples.length > 0
      ? [...xirrSamples.slice(0, -1), { ...xirrSamples[xirrSamples.length - 1], value: xirr * 100 }]
      : xirrSamples;
  const xirrHistory = xirrSeries.map((point) => point.value);
  const inflationPct = getInflationPct(dataset, asOf);
  const totalReturnPct = computePerformanceReturnPct(performanceSeries);
  const cagrPct = computeCagrPct(performanceSeries);
  // Real return is stated on an ANNUAL basis: deflate the annualised nominal
  // return (CAGR) by the annual inflation rate. Deflating the *cumulative*
  // multi-year return by a single year's inflation would mix horizons and
  // overstate the real result for any portfolio older than a year.
  const realReturnPct = computeRealReturnPct(cagrPct, inflationPct);
  const maxDrawdownPct = computeMaxDrawdownPct(
    performanceSeries.map((point) => point.value),
  );
  const realizedPnl =
    buildRealizedPnl(accountIds, dataset, asOf) / baseToPln(asOf);

  return {
    netInvested: Math.max(netInvested, 0),
    unrealizedPnl: openPositionStats.unrealizedPnl,
    unrealizedPnlPct: openPositionStats.unrealizedPnlPct,
    unrealizedFxEffect: openPositionStats.unrealizedFxEffect,
    totalReturnPct,
    cagrPct,
    realReturnPct,
    xirrPct: xirr == null ? null : xirr * 100,
    historyDays,
    periodReturnPct,
    xirrHistory,
    xirrSeries,
    maxDrawdownPct,
    realizedPnl,
    inflationPct,
  };
}

/** Annualises the time-weighted (deposit-neutral) index over its own span. */
function computeCagrPct(
  performanceSeries: InvestorDataSnapshot["performanceSeries"],
): number {
  const first = performanceSeries[0];
  const last = performanceSeries.at(-1);
  if (!first || !last || first.value <= EPSILON) return 0;
  const years =
    (warsawCalendarDay(toDate(last.date)).getTime() - warsawCalendarDay(toDate(first.date)).getTime()) /
    (365.25 * 24 * 60 * 60 * 1000);
  if (years < 30 / 365.25) return 0;
  const growth = last.value / first.value;
  if (growth <= 0) return 0;
  return (Math.pow(growth, 1 / years) - 1) * 100;
}

type RealizedLot = { quantity: number; costBasisBase: number };

/** Self-contained FIFO realised-P&L pass. Kept separate from `computeLedger`
 * so the parity-tested valuation path is untouched: it replays position exits
 * (sell / bondRedemption / depositClose) against FIFO lots and sums
 * proceeds − cost basis, all in the native PLN base. */
function buildRealizedPnl(
  accountIds: Set<string>,
  dataset: ParsedDataset,
  asOf: Date,
): number {
  const toBase = (currency: string, fxRateToBase: number | null | undefined) =>
    currency === "PLN" || !fxRateToBase ? 1 : fxRateToBase;
  const lotsByInstrument = new Map<string, RealizedLot[]>();
  let realizedBase = 0;

  const pushLot = (
    instrumentID: string | null | undefined,
    quantity: number,
    costPerUnitBase: number,
    // Acquisition costs (e.g. buy commission) capitalised into the lot's cost
    // basis, so realised P&L nets out entry costs the way the exit side already
    // nets out fees/taxes from proceeds.
    extraCostBase = 0,
  ) => {
    if (!instrumentID || quantity <= 0) return;
    const lots = lotsByInstrument.get(instrumentID) ?? [];
    lots.push({
      quantity,
      costBasisBase: costPerUnitBase * quantity + Math.max(0, extraCostBase),
    });
    lotsByInstrument.set(instrumentID, lots);
  };

  const consume = (
    instrumentID: string | null | undefined,
    quantity: number,
  ): { costBase: number; quantity: number } => {
    if (!instrumentID || quantity <= 0) return { costBase: 0, quantity: 0 };
    const lots = lotsByInstrument.get(instrumentID) ?? [];
    let remaining = quantity;
    let costBase = 0;
    while (remaining > 0 && lots.length > 0) {
      const lot = lots[0];
      const consumed = Math.min(lot.quantity, remaining);
      const unitCost = lot.quantity > EPSILON ? lot.costBasisBase / lot.quantity : 0;
      costBase += unitCost * consumed;
      lot.quantity -= consumed;
      lot.costBasisBase -= unitCost * consumed;
      remaining -= consumed;
      if (lot.quantity <= quantity * DUST_TOLERANCE) lots.shift();
    }
    lotsByInstrument.set(instrumentID, lots);
    return { costBase, quantity: quantity - remaining };
  };

  const transactions = dataset.transactions
    .filter(
      (transaction) =>
        accountIds.has(transaction.portfolioID) &&
        toDate(transaction.date).getTime() <= asOf.getTime(),
    )
    .sort((a, b) => toDate(a.date).getTime() - toDate(b.date).getTime());

  for (const transaction of transactions) {
    const quantity = transaction.quantity ?? 0;
    const fx = toBase(transaction.currency, transaction.fxRateToBase);
    switch (transaction.transactionType) {
      case "buy": {
        // A skipped buy leaves no lot to price a later disposal against, so the
        // ledger and this FIFO pass have to skip exactly the same records.
        if (isIncompleteInstrumentTransaction(transaction)) {
          break;
        }
        pushLot(transaction.instrumentID, quantity, (transaction.price ?? 0) * fx);
        break;
      }
      case "depositOpen":
        pushLot(transaction.instrumentID, 1, transaction.grossAmount * fx);
        break;
      case "accountTransferIn":
        if (transaction.transferKind === "asset") {
          const transferLots = transaction.transferLots ?? [];
          if (transferLots.length > 0) {
            for (const lot of transferLots) {
              pushLot(
                transaction.instrumentID,
                lot.quantity,
                lot.unitCost * toBase(lot.currency, lot.fxRateToBase),
              );
            }
          } else {
            const costPerUnit =
              transaction.price ??
              (quantity > 0 ? transaction.grossAmount / quantity : 0);
            pushLot(transaction.instrumentID, quantity, costPerUnit * fx);
          }
        }
        break;
      // Native books realised P&L inside its guarded branches; without the
      // guard a price-less sell derives a price from `grossAmount` and reports
      // profit on a position the ledger still holds open.
      case "sell":
      case "bondRedemption": {
        if (isIncompleteInstrumentTransaction(transaction)) {
          break;
        }
        const consumed = consume(transaction.instrumentID, quantity);
        // Credit proceeds only for the fraction actually backed by open lots,
        // mirroring `lotCoverage` on the ledger side. Without it a disposal the
        // ledger paid no cash for would still book a full gain — profit on
        // units that were never acquired. A consistent dataset always has full
        // coverage, so this is a no-op there and parity with native holds.
        const coverage =
          quantity > 0 ? consumed.quantity / quantity : 1;
        const proceedsBase = transaction.grossAmount * fx * coverage;
        realizedBase += proceedsBase - consumed.costBase;
        break;
      }
      case "depositClose":
        consume(transaction.instrumentID, quantity <= EPSILON ? 1 : quantity);
        break;
    }
  }

  return realizedBase;
}

function computePerformanceReturnPct(
  performanceSeries: InvestorDataSnapshot["performanceSeries"],
) {
  const first = performanceSeries[0];
  const last = performanceSeries.at(-1);
  if (!first || !last || first.value <= EPSILON) return 0;
  return computeTotalReturnPct(last.value, first.value);
}

function getInflationPct(dataset: ParsedDataset, asOf: Date): number {
  // Pick the rate from the most recently updated settings record, consistent
  // with how base currency and the telemetry gate resolve "latest" — array
  // order is not reliable, so sort by `updatedAt`.
  const latestSettings = getLatestSettings(dataset);
  const latest = latestSettings?.inflationRate;
  if (latest != null) {
    // Stored either as a fraction (0.035) or a percentage (3.5).
    return Math.abs(latest) <= 1 ? latest * 100 : latest;
  }

  if ((latestSettings?.inflationRegion ?? "PL").toUpperCase() === "PL") {
    // Portfolio real-return deflates by the CURRENT official CPI (as revised by
    // GUS), not the "as announced" values that treasury bonds locked in for
    // their coupons. Bonds keep their as-announced series (`dataset.cpi`); this
    // metrics path uses the revised series when provided, else the static table.
    return latestCpiYoyOnOrBefore(asOf, dataset.metricsCpi ?? CPI_YOY) ?? 0;
  }

  return 0;
}

function latestCpiYoyOnOrBefore(asOf: Date, cpi: CpiSeries): number | null {
  const asOfMonth = Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), 1);
  let bestTime = Number.NEGATIVE_INFINITY;
  let bestRate: number | null = null;

  for (const [key, rate] of Object.entries(cpi)) {
    const match = /^(\d{4})-(\d{2})$/.exec(key);
    if (!match) continue;
    const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, 1);
    if (time <= asOfMonth && time > bestTime) {
      bestTime = time;
      bestRate = rate;
    }
  }

  return bestRate;
}

function parseDataset(
  records: DecryptedRecord[],
  options: SnapshotBuildOptions = {},
): ParsedDataset {
  const dataset: ParsedDataset = {
    accounts: [],
    assets: [],
    transactions: [],
    manualValuations: [],
    marketQuotes: [],
    externalMarketQuotes: options.marketQuotes ?? [],
    income: [],
    settings: [],
    fxRates: options.fxRates ?? [],
    useMarketQuotes: options.useMarketQuotes ?? false,
    useLatestTransactionFxRate: options.useLatestTransactionFxRate ?? false,
    cpi: options.cpi,
    referenceRates: options.referenceRates,
    metricsCpi: options.metricsCpi,
    skipped: [],
  };

  // In lenient (runtime) mode a record that fails validation is collected and
  // skipped so one malformed record can't blank the whole view; in strict mode
  // (parity/certification) it re-throws so schema drift fails loudly in CI.
  const collect = <T>(
    schema: z.ZodType<T>,
    record: DecryptedRecord,
    target: T[],
  ) => {
    const result = schema.safeParse(lowercaseUuids(record.envelope.payload));
    if (result.success) {
      target.push(result.data);
      return;
    }
    if (options.strict) throw result.error;
    dataset.skipped.push({
      id: record.id,
      type: record.envelope.type,
      issue: result.error.issues[0]?.message ?? "invalid record",
    });
  };

  const manualValuationSavedAt = new Map<string, string>();
  for (const record of records) {
    if (record.deletedAt) {
      continue;
    }

    switch (record.envelope.type) {
      case "account":
        collect(accountPayloadSchema, record, dataset.accounts);
        break;
      case "asset":
        collect(assetPayloadSchema, record, dataset.assets);
        break;
      case "transaction":
        collect(transactionPayloadSchema, record, dataset.transactions);
        break;
      case "manualValuation":
        collect(manualValuationPayloadSchema, record, dataset.manualValuations);
        manualValuationSavedAt.set(record.id, record.updatedAt);
        break;
      case "marketQuote":
        collect(marketQuotePayloadSchema, record, dataset.marketQuotes);
        break;
      case "settings":
        collect(settingsPayloadSchema, record, dataset.settings);
        break;
      case "income":
        collect(incomePayloadSchema, record, dataset.income);
        break;
    }
  }

  dataset.transactions.sort(
    (left, right) =>
      toDate(left.date).getTime() - toDate(right.date).getTime() ||
      toDate(left.createdAt ?? 0).getTime() - toDate(right.createdAt ?? 0).getTime() ||
      left.id.localeCompare(right.id),
  );
  // Wycena z tego samego dnia: wygrywa ostatnio zapisana (rozstrzyga resolver,
  // który przy równej dacie bierze ostatnią na liście).
  const savedAt = (id: string) => Date.parse(manualValuationSavedAt.get(id) ?? "") || 0;
  dataset.manualValuations.sort(
    (left, right) =>
      toDate(left.date).getTime() - toDate(right.date).getTime() ||
      savedAt(left.id) - savedAt(right.id),
  );
  dataset.marketQuotes.sort(
    (left, right) =>
      toDate(left.date).getTime() - toDate(right.date).getTime(),
  );
  dataset.transactions = dataset.transactions.map((transaction) =>
    withHistoricalFxRate(transaction, dataset.fxRates),
  );

  const coupons = estimatedBondCoupons(dataset, getAsOf(records, dataset, options));
  if (coupons.length) {
    dataset.transactions.push(...coupons);
    dataset.transactions.sort((a, b) => toDate(a.date).getTime() - toDate(b.date).getTime());
  }
  return dataset;
}

// Calculation only. A real interest history (PKO, manual or synced) owns
// the cash for its portfolio and instrument. Never persist synthetic rows.
function estimatedBondCoupons(dataset: ParsedDataset, asOf: Date): TransactionPayload[] {
  const result: TransactionPayload[] = [];
  const settings = [...dataset.settings].sort((a, b) =>
    toDate(b.updatedAt ?? 0).getTime() - toDate(a.updatedAt ?? 0).getTime())[0];
  const bonds = new Map(dataset.assets.filter(a => a.kind === "treasuryBond" && a.currency === "PLN")
    .map(a => [a.id, toPositionAssetInput(a)?.bondParams]));
  if (!bonds.size) return result;
  const groups = new Map<string, TransactionPayload[]>();
  for (const tx of dataset.transactions) {
    if (!tx.instrumentID || !bonds.has(tx.instrumentID) || toDate(tx.date) > asOf) continue;
    const key = tx.portfolioID + ":" + tx.instrumentID;
    const group = groups.get(key) ?? [];
    group.push(tx);
    groups.set(key, group);
  }
  for (const entries of groups.values()) {
    const { portfolioID, instrumentID } = entries[0];
    const account = dataset.accounts.find(a => a.id === portfolioID);
    if (!account || !instrumentID) continue;
    const params = bonds.get(instrumentID);
    if (!params || !["co rok", "co miesiąc"].includes(params.interestPayment)) continue;
    if (entries.some(tx => tx.transactionType === "interest" || tx.transactionType === "bondCoupon")) continue;
    const taxable = settings?.showBelkaTax !== false && !/^(ike|ikze)$/i.test(account.accountType?.trim() ?? "");
    const schedule = new Map<number, Map<number, number>>();
    for (const tx of entries) {
      if (tx.transactionType !== "buy" && tx.transactionType !== "accountTransferIn") continue;
      const purchases = tx.transferLots?.length ? tx.transferLots.map(lot => toDate(lot.acquisitionDate)) : [toDate(tx.date)];
      for (const purchase of purchases) {
        for (const period of treasuryCouponPeriods(params, purchase, asOf)) {
          const cents = treasuryCouponCents(params, period, dataset.cpi, dataset.referenceRates);
          if (cents == null || cents <= 0) continue;
          const byPurchase = schedule.get(period.day) ?? new Map<number, number>();
          byPurchase.set(purchase.getTime(), cents);
          schedule.set(period.day, byPurchase);
        }
      }
    }
    const ledger = emptyLedger();
    let index = 0;
    for (const [day, amounts] of [...schedule].sort(([a], [b]) => a - b)) {
      while (index < entries.length && warsawCalendarDay(toDate(entries[index].date)).getTime() < day) {
        applyTransaction(ledger, entries[index++]);
      }
      const cents = (ledger.openLots.get(instrumentID) ?? []).reduce((sum, lot) =>
        sum + lot.quantity * (amounts.get(lot.purchaseDate.getTime()) ?? 0), 0);
      if (!Number.isSafeInteger(cents) || cents <= 0) continue;
      result.push({
        recordType: "transaction", id: `estimated:${portfolioID}:${instrumentID}:${day}`,
        portfolioID, instrumentID, date: new Date(Math.min(day, asOf.getTime())).toISOString(),
        transactionType: "bondCoupon", grossAmount: cents / 100, currency: "PLN", fees: 0,
        taxes: taxable ? Math.ceil(cents * 19 / 100) / 100 : 0, estimatedCoupon: true,
      });
    }
  }
  return result;
}

function buildIncomeSummary(
  income: IncomePayload[],
  asOfRate: number,
): IncomeSummary {
  let earningCount = 0;
  let burdenCount = 0;
  let earningsPLN = 0;
  let burdensPLN = 0;

  for (const item of income) {
    if (item.entryKind === "earning") {
      earningCount += 1;
      earningsPLN += (item.plnAmount ?? 0) / asOfRate;
    } else {
      burdenCount += 1;
      burdensPLN += (item.amountPLN ?? 0) / asOfRate;
    }
  }

  return {
    earningCount,
    burdenCount,
    earningsPLN,
    burdensPLN,
    netPLN: earningsPLN - burdensPLN,
  };
}

function getBaseCurrency(dataset: ParsedDataset) {
  return (
    dataset.settings
      .filter((settings) => settings.baseCurrency)
      .sort(
        (left, right) =>
          toDate(left.updatedAt ?? 0).getTime() -
          toDate(right.updatedAt ?? 0).getTime(),
      )
      .at(-1)?.baseCurrency ??
    dataset.accounts[0]?.baseCurrency ??
    "PLN"
  );
}

function getAsOf(
  records: DecryptedRecord[],
  dataset: ParsedDataset,
  options: SnapshotBuildOptions = {},
) {
  if (options.asOf) {
    return options.asOf;
  }

  const dates = [
    ...records.map((record) => new Date(record.updatedAt)),
    ...dataset.transactions.map((transaction) => toDate(transaction.date)),
    ...dataset.manualValuations.map((valuation) => toDate(valuation.date)),
    ...dataset.marketQuotes.map((quote) => toDate(quote.date)),
  ].filter((date) => !Number.isNaN(date.getTime()));

  if (dates.length === 0) {
    return new Date();
  }

  return new Date(Math.max(...dates.map((date) => date.getTime())));
}

/** Sentinel id of the synthetic, never-persisted "Portfel" fallback account
 * `getAccounts` returns below — never a real record. app-shell.tsx lazily
 * creates a real one the moment it sees no account records; this constant
 * lets UI that lists portfolios (e.g. the delete/edit actions in
 * portfolio-list-page.tsx) recognize and disable actions on this stand-in
 * for the brief window before that real record exists. */
export const SYNTHETIC_FALLBACK_ACCOUNT_ID = "00000000-0000-4000-8000-000000000000";

function getAccounts(dataset: ParsedDataset, baseCurrency: string) {
  if (dataset.accounts.length > 0) {
    return dataset.accounts;
  }

  return [
    {
      recordType: "account" as const,
      id: SYNTHETIC_FALLBACK_ACCOUNT_ID,
      name: "Portfel",
      baseCurrency,
    },
  ];
}

function buildPortfolioSummary(
  account: AccountPayload,
  dataset: ParsedDataset,
  asOf: Date,
  baseToPln: BaseToPln,
  precomputed: PrecomputedValuation,
): PortfolioSummary {
  const transactions = transactionsForPortfolio(dataset.transactions, account.id);
  const todayLedger = computeLedger(transactions, asOf);
  const valuation = valuePortfolio(todayLedger, dataset, asOf, { precomputed });
  const value = valuation.totalValue / baseToPln(asOf);

  const previousDay = endOfLocalDay(addLocalDays(asOf, -1));
  // For the 1D comparison we want yesterday's POSITIONS at today's PRICES.
  // If a market quote or manual valuation arrived today (date > previousDay),
  // excluding it from the previous-day calculation would compare today's market
  // price against yesterday's formula price, producing a spurious daily jump.
  // Backdating any "future" prices to previousDay keeps the valuation source
  // consistent across both days.
  const datasetForPreviousDay = withPricesCappedAt(dataset, previousDay);
  const previousLedger = computeLedger(transactions, previousDay);

  // Daily-change basis: value treasury bonds by their accrual formula on BOTH
  // days. A bond valued from sparse manual valuations is otherwise flat between
  // entries — and `withPricesCappedAt` backdates a fresh entry onto the previous
  // day — so the 1D move would read 0% even though the bond accrues interest
  // every day. The formula yields the true daily accrual; non-bond assets are
  // unaffected by the flag and keep their quote/valuation pricing.
  const valueForDelta =
    valuePortfolio(todayLedger, dataset, asOf, { bondsUseFormula: true, precomputed })
      .totalValue / baseToPln(asOf);
  const previousValueForDelta =
    valuePortfolio(previousLedger, datasetForPreviousDay, previousDay, {
      bondsUseFormula: true,
    }).totalValue / baseToPln(previousDay);
  const periodFlow =
    portfolioFlowIntoBaseAmount(transactions, previousDay, asOf) / baseToPln(asOf);
  // Divide by the capital at work during the day (opening value + same-day
  // inflow), matching the native PerformanceEngine.periodReturn, so a deposit
  // into a near-empty account doesn't divide a tiny accrual by cash dust.
  const dailyDenominator = previousValueForDelta + Math.max(periodFlow, 0);
  const dailyChange =
    previousValueForDelta > EPSILON
      ? ((valueForDelta - periodFlow - previousValueForDelta) / dailyDenominator) *
        100
      : 0;

  const sparkline = buildValuationSeries([account], dataset, asOf, {
    historyGranularity: "daily",
  })
    .slice(-30)
    .map((point) => point.value / baseToPln(endOfLocalDay(new Date(point.date))));

  return {
    id: account.id,
    name: account.name,
    baseCurrency: account.baseCurrency,
    value,
    dailyChange,
    positions: valuation.positionCount,
    sparkline,
    // Ten sam domyślny hex co macos-payloads.ts i natywny model konta —
    // rekord bez zapisanego koloru dostaje ten sam kolor na każdej platformie.
    colorHex: account.colorHex ?? "#7EA16B",
  };
}

// Returns a copy of dataset where any market quote or manual valuation whose
// date is strictly after `cap` is backdated to `cap`. This lets the 1D
// comparison use the same price source for both today and yesterday, avoiding
// spurious jumps when a new quote/valuation appears with today's date.
function withPricesCappedAt(dataset: ParsedDataset, cap: Date): ParsedDataset {
  const capMs = cap.getTime();
  const capStr = cap.toISOString();
  const needsCap = (d: z.infer<typeof swiftDateSchema>) =>
    toDate(d).getTime() > capMs;

  return {
    ...dataset,
    marketQuotes: dataset.marketQuotes.map((q) =>
      needsCap(q.date) ? { ...q, date: capStr } : q,
    ),
    manualValuations: dataset.manualValuations.map((mv) =>
      needsCap(mv.date) ? { ...mv, date: capStr } : mv,
    ),
  };
}

function portfolioFlowIntoBaseAmount(
  transactions: TransactionPayload[],
  after: Date,
  beforeOrOn: Date,
) {
  let flow = 0;

  for (const transaction of transactions) {
    const date = toDate(transaction.date);
    if (date.getTime() <= after.getTime() || date.getTime() > beforeOrOn.getTime()) {
      continue;
    }

    switch (transaction.transactionType) {
      case "cashDeposit":
      case "transferIn":
      case "accountTransferIn":
        flow += transactionBaseAmount(transaction);
        break;
      case "cashWithdrawal":
      case "transferOut":
        flow -= transactionBaseAmount(transaction);
        break;
    }
  }

  return flow;
}

function transactionsForPortfolio(
  transactions: TransactionPayload[],
  portfolioID: string,
) {
  return transactions.filter(
    (transaction) => transaction.portfolioID === portfolioID,
  );
}

function emptyLedger(): Ledger {
  return {
    positions: new Map(),
    cashBalances: new Map(),
    openLots: new Map(),
    couponDays: new Map(),
    estimatedCoupons: new Set(),
  };
}

function computeLedger(transactions: TransactionPayload[], asOf: Date): Ledger {
  const ledger: Ledger = emptyLedger();

  for (const transaction of transactions) {
    if (toDate(transaction.date).getTime() > asOf.getTime()) {
      continue;
    }

    applyTransaction(ledger, transaction);
  }

  return ledger;
}

/**
 * Whether an instrument transaction is missing a field both engines require, so
 * neither the ledger nor the FIFO pass can book it. Native `LedgerEngine`
 * guards `.buy`/`.sell` on instrument, quantity and price, and
 * `.bondRedemption` on instrument and quantity only — a redemption is priced by
 * its redemption amount, not a unit price.
 *
 * Single source for the guards and the `transaction-incomplete` diagnostic, so
 * what the engines silently skip is always exactly what the banner reports.
 */
function isIncompleteInstrumentTransaction(transaction: TransactionPayload) {
  const type = transaction.transactionType;
  if (type !== "buy" && type !== "sell" && type !== "bondRedemption") {
    return false;
  }
  if (!transaction.instrumentID || transaction.quantity == null) {
    return true;
  }
  return type !== "bondRedemption" && transaction.price == null;
}

function applyTransaction(ledger: Ledger, transaction: TransactionPayload) {
  const type = transaction.transactionType;
  const grossAmount = transaction.grossAmount;
  const fees = transaction.fees;
  const taxes = transaction.taxes;
  const currency = transaction.currency;
  const fxRate = transaction.fxRateToBase;

  switch (type) {
    case "cashDeposit":
    case "transferIn":
      addCash(ledger, currency, grossAmount);
      break;
    case "accountTransferIn":
      if (transaction.transferKind === "asset") {
        addAssetTransfer(ledger, transaction);
      } else {
        addCash(ledger, currency, grossAmount);
      }
      break;
    case "cashWithdrawal":
    case "transferOut":
      addCash(ledger, currency, -grossAmount);
      break;
    case "buy":
      // Native `LedgerEngine` skips a buy missing any of instrument/quantity/
      // price, so the cash never leaves the account there. Draining cash here
      // would value the same synced records differently on web than on
      // macOS/iOS.
      if (isIncompleteInstrumentTransaction(transaction)) {
        break;
      }
      addCashForTrade(ledger, transaction, -(grossAmount + fees));
      addPosition(ledger, transaction.instrumentID, transaction.quantity ?? 0);
      addLot(ledger, transaction);
      break;
    case "sell": {
      // Native `LedgerEngine` skips a sell missing any of instrument/quantity/
      // price, so no proceeds are credited and the position stays open there.
      // Crediting them here would value the same synced records differently on
      // web than on macOS/iOS.
      if (isIncompleteInstrumentTransaction(transaction)) {
        break;
      }
      const soldQuantity = transaction.quantity ?? 0;
      const consumed = consumeLots(ledger, transaction.instrumentID, soldQuantity);
      const coverage = lotCoverage(transaction.instrumentID, soldQuantity, consumed);
      addCashForTrade(ledger, transaction, (grossAmount - fees - taxes) * coverage);
      addPosition(ledger, transaction.instrumentID, -soldQuantity);
      break;
    }
    case "dividend":
    case "interest":
    case "bondCoupon":
      if (type !== "dividend" && transaction.instrumentID && grossAmount > 0) {
        if (transaction.estimatedCoupon) ledger.estimatedCoupons.add(transaction.instrumentID);
        const days = ledger.couponDays.get(transaction.instrumentID) ?? [];
        days.push(warsawCalendarDay(toDate(transaction.date)).getTime());
        ledger.couponDays.set(transaction.instrumentID, days);
      }
      addCash(ledger, currency, grossAmount - taxes);
      break;
    case "bondRedemption": {
      const quantity = transaction.quantity ?? 0;
      const consumed = consumeLots(ledger, transaction.instrumentID, quantity);
      addCash(
        ledger,
        currency,
        (grossAmount - fees - taxes) * lotCoverage(transaction.instrumentID, quantity, consumed),
      );
      addPosition(ledger, transaction.instrumentID, -quantity);
      break;
    }
    case "depositOpen":
      addCash(ledger, currency, -grossAmount);
      addPosition(ledger, transaction.instrumentID, 1);
      addLot(ledger, {
        ...transaction,
        quantity: 1,
        price: grossAmount,
      });
      break;
    case "depositClose": {
      const quantity = transaction.quantity ?? 1;
      const consumed = consumeLots(ledger, transaction.instrumentID, quantity);
      addCash(
        ledger,
        currency,
        (grossAmount - taxes) * lotCoverage(transaction.instrumentID, quantity, consumed),
      );
      addPosition(ledger, transaction.instrumentID, -quantity);
      break;
    }
    case "fee":
    case "tax":
      addCash(ledger, currency, -grossAmount);
      break;
    case "fxConversion":
      addCash(ledger, currency, -grossAmount);
      if (transaction.targetCurrency && transaction.targetGrossAmount) {
        addCash(
          ledger,
          transaction.targetCurrency,
          transaction.targetGrossAmount,
        );
      } else if (fxRate) {
        addCash(ledger, "PLN", grossAmount * fxRate);
      }
      break;
    case "correction":
      addCash(ledger, currency, grossAmount);
      break;
  }
}

function addAssetTransfer(ledger: Ledger, transaction: TransactionPayload) {
  const instrumentID = transaction.instrumentID;
  if (!instrumentID) {
    return;
  }

  const lots = transaction.transferLots ?? [];
  const quantity =
    lots.length > 0
      ? lots.reduce((sum, lot) => sum + lot.quantity, 0)
      : transaction.quantity ?? 0;

  addPosition(ledger, instrumentID, quantity);

  if (lots.length > 0) {
    const openLots = ledger.openLots.get(instrumentID) ?? [];
    openLots.push(
      ...lots.map((lot) => ({
        purchaseDate: toDate(lot.acquisitionDate),
        quantity: lot.quantity,
        costPerUnit: lot.unitCost,
        currency: lot.currency,
        fxRateToBase: lot.fxRateToBase,
      })),
    );
    ledger.openLots.set(instrumentID, openLots);
    return;
  }

  addLot(ledger, transaction);
}

function addCashForTrade(
  ledger: Ledger,
  transaction: TransactionPayload,
  amount: number,
) {
  if (transaction.currency !== "PLN" && transaction.fxRateToBase) {
    addCash(ledger, "PLN", amount * transaction.fxRateToBase);
    return;
  }

  addCash(ledger, transaction.currency, amount);
}

function addCash(ledger: Ledger, currency: string, amount: number) {
  ledger.cashBalances.set(currency, (ledger.cashBalances.get(currency) ?? 0) + amount);
}

function addPosition(
  ledger: Ledger,
  instrumentID: string | null | undefined,
  quantity: number,
) {
  if (!instrumentID || quantity === 0) {
    return;
  }

  const next = (ledger.positions.get(instrumentID) ?? 0) + quantity;
  ledger.positions.set(
    instrumentID,
    Math.abs(next) <= Math.abs(quantity) * DUST_TOLERANCE ? 0 : next,
  );
}

function addLot(ledger: Ledger, transaction: TransactionPayload) {
  const instrumentID = transaction.instrumentID;
  const quantity = transaction.quantity ?? 0;
  if (!instrumentID || quantity <= 0) {
    return;
  }

  const costPerUnit =
    transaction.price ??
    (transaction.grossAmount > EPSILON ? transaction.grossAmount / quantity : 0);
  const lots = ledger.openLots.get(instrumentID) ?? [];
  lots.push({
    purchaseDate: toDate(transaction.date),
    quantity,
    costPerUnit,
    currency: transaction.currency,
    fxRateToBase: transaction.fxRateToBase,
  });
  ledger.openLots.set(instrumentID, lots);
}

/**
 * Fraction of a disposal actually backed by open lots. Proceeds are credited
 * only for this fraction: with the acquisition record missing (e.g. skipped as
 * malformed in lenient mode), full proceeds would add cash the ledger never
 * paid out. A consistent dataset always has full coverage, so this is a no-op
 * there; without an instrument id (or zero quantity) lots can't be tracked and
 * the credit stays whole.
 */
function lotCoverage(
  instrumentID: string | null | undefined,
  quantity: number,
  consumed: number,
) {
  return instrumentID && quantity > 0 ? consumed / quantity : 1;
}

/** Consumes FIFO lots and returns the quantity actually covered by them. */
function consumeLots(
  ledger: Ledger,
  instrumentID: string | null | undefined,
  quantity: number,
): number {
  if (!instrumentID || quantity <= 0) {
    return 0;
  }

  const lots = ledger.openLots.get(instrumentID) ?? [];
  let remaining = quantity;

  while (remaining > 0 && lots.length > 0) {
    const lot = lots[0];
    const consumed = Math.min(lot.quantity, remaining);
    lot.quantity -= consumed;
    remaining -= consumed;
    if (lot.quantity <= quantity * DUST_TOLERANCE) {
      lots.shift();
    }
  }

  ledger.openLots.set(instrumentID, lots);
  return quantity - remaining;
}

/**
 * Dataset-level inputs to {@link valuePortfolio} that do not change day to day
 * (the resolver-ready valuation dataset and the asset lookup). Building them is
 * the dominant cost when valuing a long daily series, so callers that value the
 * same dataset across many dates precompute them once via {@link precomputeValuation}.
 */
type PrecomputedValuation = {
  valuationDataset: PositionValuationDataset;
  assetsByID: Map<string, AssetPayload>;
};

function precomputeValuation(dataset: ParsedDataset): PrecomputedValuation {
  return {
    valuationDataset: toPositionValuationDataset(dataset),
    assetsByID: new Map(dataset.assets.map((asset) => [asset.id, asset])),
  };
}

function valuePortfolio(
  ledger: Ledger,
  dataset: ParsedDataset,
  asOf: Date,
  options: { bondsUseFormula?: boolean; precomputed?: PrecomputedValuation } = {},
): PortfolioValuation {
  const { assetsByID, valuationDataset } = options.precomputed ?? precomputeValuation(dataset);
  const allocationValues = new Map<string, number>();
  let holdingsValue = 0;
  let costBasis = 0;
  let fxEffect = 0;
  const costLegs: CostLeg[] = [];
  let positionCount = 0;
  const positions: PortfolioValuation["positions"] = new Map();
  const reasons = new Set<string>();
  const sources: CalculationSource[] = [];
  let quality: CalculationQuality = ledger.estimatedCoupons.size ? "estimated" : "fresh";
  if (ledger.estimatedCoupons.size) reasons.add("estimatedCoupon");
  let valuationAsOf = asOf;
  let unavailable = 0;
  const severity = { fresh: 0, estimated: 1, stale: 2, partial: 3, unavailable: 4 };
  const currentRates = new Map<string, number>();
  const currentRate = (currency: string): number => {
    if (currency === "PLN") return 1;
    const cached = currentRates.get(currency);
    if (cached !== undefined) return cached;
    const resolved = resolveFxRate(currency, valuationDataset.transactions, asOf, dataset.fxRates, {
      latestTransactionRate: dataset.useLatestTransactionFxRate,
    });
    const rate = resolved.source === "missing" ? 0 : resolved.rate;
    currentRates.set(currency, rate);
    return rate;
  };

  for (const [instrumentID, quantity] of ledger.positions) {
    if (quantity <= 0) {
      continue;
    }

    const asset = assetsByID.get(instrumentID);
    const input = toPositionAssetInput(asset);
    const lots = ledger.openLots.get(instrumentID) ?? [];
    const valuation = valueInstrumentPosition(
      {
        instrumentID,
        quantity,
        asset: input,
        lots,
        dataset: valuationDataset,
        asOf,
        bondsUseFormula: options.bondsUseFormula,
      },
    );
    const marketValue = valuation.marketValue;
    if (valuation.source === "treasuryBond" && input?.bondParams &&
        hasMissingTreasuryCoupon(input.bondParams, lots, asOf, ledger.couponDays.get(instrumentID))) {
      quality = "partial";
      reasons.add("missingCoupon");
    }

    const costBefore = costBasis;
    for (const reason of valuation.reasons) reasons.add(reason);
    sources.push(...valuation.sources);
    if (valuation.asOf < valuationAsOf) valuationAsOf = valuation.asOf;
    if (marketValue <= EPSILON) unavailable++;
    else if (valuation.quality !== "unavailable" && severity[valuation.quality] > severity[quality]) quality = valuation.quality;
    for (const lot of ledger.openLots.get(instrumentID) ?? []) {
      if (currentRate(lot.currency) <= 0) continue;
      const nativeCost = lot.quantity * lot.costPerUnit;
      const costBase = lotBaseCost(lot, currentRate(lot.currency));
      // Efekt kursu: tylko partie z zapisanym kursem zakupu (bez niego nie wiadomo, czy kurs się
      // ruszył — tak samo jak natywnie, gdzie koszt bez kursu zostaje po bieżącym).
      let lotFxEffect = 0;
      if (lot.currency !== "PLN" && lot.fxRateToBase && lot.fxRateToBase > 0) {
        const now = currentRate(lot.currency);
        if (now > 0) lotFxEffect = nativeCost * (now - lot.fxRateToBase);
      }
      costBasis += costBase;
      fxEffect += lotFxEffect;
      costLegs.push({
        purchaseDate: lot.purchaseDate,
        currency: lot.currency,
        nativeCost,
        costBase,
        costBaseAtCurrentFx: costBase + lotFxEffect,
      });
    }
    positions.set(instrumentID, { ...valuation, quantity, costBasis: costBasis - costBefore });
    if (marketValue <= EPSILON) continue;
    holdingsValue += marketValue;
    positionCount += 1;
    const assetClass = assetClassLabel(asset?.kind);
    allocationValues.set(
      assetClass,
      (allocationValues.get(assetClass) ?? 0) + marketValue,
    );
  }

  const cashValue = valueCash(ledger, dataset, asOf, valuationDataset);

  if (cashValue > EPSILON) {
    allocationValues.set(
      "Gotówka",
      (allocationValues.get("Gotówka") ?? 0) + cashValue,
    );
  }

  let documentedCash = false;
  for (const [currency, balance] of ledger.cashBalances) {
    if (balance === 0) continue;
    const fx = resolveFxRate(currency, valuationDataset.transactions, asOf, dataset.fxRates, { latestTransactionRate: dataset.useLatestTransactionFxRate });
    if (fx.source === "missing") { unavailable++; reasons.add("missingFXRate"); }
    else {
      documentedCash = true;
      if (currency !== "PLN") sources.push({ provenance: "provider", identifier: `fx:${currency}/PLN`, asOf });
    }
  }
  if (unavailable) quality = positionCount || documentedCash ? "partial" : "unavailable";
  return {
    quality, asOf: valuationAsOf, reasons: [...reasons].sort(), sources, positions,
    totalValue: holdingsValue + cashValue,
    holdingsValue,
    cashValue,
    costBasis,
    fxEffect,
    costLegs,
    positionCount,
    allocationValues,
  };
}

function valueCash(
  ledger: Ledger,
  dataset: Pick<
    ParsedDataset,
    | "manualValuations"
    | "marketQuotes"
    | "externalMarketQuotes"
    | "transactions"
    | "fxRates"
    | "useMarketQuotes"
    | "useLatestTransactionFxRate"
  >,
  asOf: Date,
  precomputedDataset?: PositionValuationDataset,
) {
  return valueCashBalances(
    ledger.cashBalances,
    precomputedDataset ?? toPositionValuationDataset(dataset),
    asOf,
  );
}

function toPositionValuationDataset(
  dataset: Pick<
    ParsedDataset,
    | "manualValuations"
    | "marketQuotes"
    | "externalMarketQuotes"
    | "transactions"
    | "fxRates"
    | "useMarketQuotes"
    | "useLatestTransactionFxRate"
    | "cpi"
    | "referenceRates"
  >,
): PositionValuationDataset {
  const transactions = dataset.transactions.map((transaction) => ({
    id: transaction.id,
    createdAt: transaction.createdAt ? toDate(transaction.createdAt) : null,
    instrumentID: transaction.instrumentID,
    price: transaction.price,
    transactionType: transaction.transactionType,
    currency: transaction.currency,
    grossAmount: transaction.grossAmount,
    fxRateToBase: transaction.fxRateToBase,
    targetCurrency: transaction.targetCurrency,
    targetGrossAmount: transaction.targetGrossAmount,
    date: toDate(transaction.date),
  }));
  const rawMarketQuotes = dataset.useMarketQuotes
    ? [
        ...dataset.marketQuotes.map((quote) => ({
          instrumentID: quote.instrumentID,
          price: quote.price,
          quality: quote.quality,
          priceType: quote.priceType,
          currency: quote.currency,
          date: toDate(quote.date),
        })),
        ...dataset.externalMarketQuotes,
      ]
    : [];

  // A quote series is useful only when its FX covers the beginning of that
  // series. Applying a lone current GBP fixing to today's VWRL.L quote while
  // pricing every older GBP quote 1:1 creates a fake final-day gain. Until the
  // history arrives, retain the internally consistent transaction valuation.
  const firstQuoteByCurrency = new Map<string, Date>();
  for (const quote of rawMarketQuotes) {
    if (quote.currency === "PLN") continue;
    const first = firstQuoteByCurrency.get(quote.currency);
    if (!first || quote.date < first) firstQuoteByCurrency.set(quote.currency, quote.date);
  }
  const currenciesWithCoverage = new Set(["PLN"]);
  for (const [currency, firstDate] of firstQuoteByCurrency) {
    const resolved = resolveFxRate(currency, transactions, firstDate, dataset.fxRates, {
      latestTransactionRate: dataset.useLatestTransactionFxRate,
    });
    if (resolved.source !== "missing" || resolveFxRate(currency, transactions, new Date(8_640_000_000_000_000), dataset.fxRates).source === "missing") {
      currenciesWithCoverage.add(currency);
    }
  }

  return {
    manualValuations: dataset.manualValuations.map((valuation) => ({
      instrumentID: valuation.instrumentID,
      value: valuation.value,
      currency: valuation.currency,
      date: toDate(valuation.date),
    })),
    marketQuotes: rawMarketQuotes.filter((quote) =>
      currenciesWithCoverage.has(quote.currency),
    ),
    transactions,
    fxRates: dataset.fxRates,
    useLatestTransactionFxRate: dataset.useLatestTransactionFxRate,
    cpi: dataset.cpi,
    referenceRates: dataset.referenceRates,
  };
}

function normalizeListedBondParams(raw: unknown): PositionAssetInput["listedBondParams"] {
  const parsed = z.object({
    issueDate: swiftDateSchema, maturityDate: swiftDateSchema, nominalValue: z.number().positive(),
    rateType: z.enum(["fixed", "floating"]), couponRate: z.number(),
    currentReferenceRate: z.number().default(0), marginOverBase: z.number().default(0),
    couponFrequency: z.enum(["zero", "annual", "semiAnnual", "quarterly", "monthly"]),
    couponDates: z.array(swiftDateSchema).default([]),
    dayCount: z.enum(["actual365", "actualActual", "thirty360"]),
    priceQuoteMode: z.enum(["percentOfNominal", "unitPrice"]),
  }).safeParse(raw);
  if (!parsed.success) return undefined;
  const p = parsed.data;
  return { ...p, issueDate: toDate(p.issueDate), maturityDate: toDate(p.maturityDate), couponDates: p.couponDates.map(toDate) };
}

function toPositionAssetInput(
  asset: AssetPayload | undefined,
): PositionAssetInput | undefined {
  if (!asset) {
    return undefined;
  }

  return {
    kind: asset.kind,
    symbol: asset.symbol,
    currency: asset.currency,
    listedBondParams: normalizeListedBondParams(asset.listedBondParams),
    bondParams: asset.bondParams
      ? normalizeTreasuryBondParams(asset.symbol, {
          parserVersion: asset.bondParams.parserVersion,
          sourceURL: asset.bondParams.sourceURL,
          issueDate: toDate(asset.bondParams.issueDate),
          maturityDate: toDate(asset.bondParams.maturityDate),
          nominalValue: asset.bondParams.nominalValue,
          firstPeriodRate: asset.bondParams.firstPeriodRate,
          subsequentBase: asset.bondParams.subsequentBase,
          marginOverBase: asset.bondParams.marginOverBase,
          capitalization: asset.bondParams.capitalization,
          interestPayment: asset.bondParams.interestPayment,
        })
      : knownTreasuryBondValuationParams(asset.symbol),
  };
}

function buildAllocation(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
  precomputed: PrecomputedValuation,
): AllocationSlice[] {
  const values = new Map<string, number>();

  for (const account of accounts) {
    const ledger = computeLedger(
      transactionsForPortfolio(dataset.transactions, account.id),
      asOf,
    );
    const valuation = valuePortfolio(ledger, dataset, asOf, { precomputed });

    for (const [label, value] of valuation.allocationValues) {
      values.set(label, (values.get(label) ?? 0) + value);
    }
  }

  // Allocation is a ratio, so normalise against its own total. This is
  // currency-invariant: switching display currency does not change the shares.
  const total = [...values.values()].reduce((sum, value) => sum + value, 0);
  if (total <= EPSILON) {
    return [];
  }

  return [...values.entries()]
    .filter(([, value]) => value > EPSILON)
    .sort(([, left], [, right]) => right - left)
    .map(([label, value]) => ({
      label,
      percent: (value / total) * 100,
    }));
}

/**
 * Asset-class shares at every month end, for the "allocation over time" chart.
 * Separate from the snapshot (and so lazy): it replays valuation per month and is
 * only needed by one dashboard section.
 */
export function buildAllocationHistory(
  records: DecryptedRecord[],
  options: SnapshotBuildOptions = {},
): AllocationHistoryPoint[] {
  const dataset = parseDataset(records, options);
  const asOf = getAsOf(records, dataset, options);
  const accounts = getAccounts(dataset, getBaseCurrency(dataset));
  const precomputed = precomputeValuation(dataset);
  const runners = accounts.map((account) => ({
    transactions: transactionsForPortfolio(dataset.transactions, account.id),
    ledger: emptyLedger(),
    cursor: 0,
  }));

  const points: AllocationHistoryPoint[] = [];
  for (const date of fullMonthEndDates(dataset, asOf)) {
    const dayEnd = endOfLocalDay(date);
    const values = new Map<string, number>();
    for (const runner of runners) {
      while (
        runner.cursor < runner.transactions.length &&
        toDate(runner.transactions[runner.cursor].date).getTime() <= dayEnd.getTime()
      ) {
        applyTransaction(runner.ledger, runner.transactions[runner.cursor]);
        runner.cursor += 1;
      }
      const valuation = valuePortfolio(runner.ledger, dataset, dayEnd, { precomputed });
      for (const [label, value] of valuation.allocationValues) {
        values.set(label, (values.get(label) ?? 0) + value);
      }
    }
    const total = [...values.values()].reduce((sum, value) => sum + Math.max(0, value), 0);
    if (total <= EPSILON) continue;
    points.push({
      label: monthLabel(date),
      date: date.toISOString(),
      slices: [...values.entries()]
        .filter(([, value]) => value > EPSILON)
        .sort(([, left], [, right]) => right - left)
        .map(([label, value]) => ({ label, percent: (value / total) * 100 })),
    });
  }
  return points;
}

function buildValuationSeries(
  accounts: AccountPayload[],
  dataset: ParsedDataset,
  asOf: Date,
  options: SnapshotBuildOptions = {},
  precomputed: PrecomputedValuation = precomputeValuation(dataset),
) {
  // Monthly is the default (kept for parity with the native app); the UI opts
  // into a daily series so the period selector and chart show day-to-day moves.
  const daily = options.historyGranularity === "daily";
  const dates = daily
    ? fullDailyDates(dataset, asOf)
    : fullMonthEndDates(dataset, asOf);

  // Each account keeps a running ledger advanced across the (ascending) dates
  // by applying only the transactions that fall in each step, rather than
  // replaying the whole history per day. `dataset.transactions` is already
  // sorted ascending, so the per-account slice preserves that order and the
  // resulting ledger is byte-identical to a full `computeLedger` at each date.
  const runners = accounts.map((account) => ({
    transactions: transactionsForPortfolio(dataset.transactions, account.id),
    ledger: emptyLedger(),
    cursor: 0,
  }));

  return dates.map((date) => {
    const dayEnd = endOfLocalDay(date);
    const dayEndMs = dayEnd.getTime();
    let value = 0;
    for (const runner of runners) {
      while (
        runner.cursor < runner.transactions.length &&
        toDate(runner.transactions[runner.cursor].date).getTime() <= dayEndMs
      ) {
        applyTransaction(runner.ledger, runner.transactions[runner.cursor]);
        runner.cursor += 1;
      }
      value += valuePortfolio(runner.ledger, dataset, dayEnd, { precomputed }).totalValue;
    }

    return {
      label: daily ? dayLabel(date) : monthLabel(date),
      date: date.toISOString(),
      value,
    };
  });
}

function fullDailyDates(dataset: ParsedDataset, asOf: Date): Date[] {
  const allDates = [
    ...dataset.transactions.map((t) => toDate(t.date)),
    ...dataset.manualValuations.map((v) => toDate(v.date)),
    ...dataset.marketQuotes.map((q) => toDate(q.date)),
    ...dataset.externalMarketQuotes.map((q) => q.date),
  ].filter((d) => !Number.isNaN(d.getTime()));

  if (allDates.length === 0) {
    return [startOfLocalDay(asOf)];
  }

  const earliest = startOfLocalDay(
    new Date(Math.min(...allDates.map((d) => d.getTime()))),
  );
  const end = startOfLocalDay(asOf);
  const dates: Date[] = [];
  let current = earliest;

  while (current.getTime() <= end.getTime()) {
    dates.push(current);
    current = addLocalDays(current, 1);
  }

  return dates;
}

function fullMonthEndDates(dataset: ParsedDataset, asOf: Date): Date[] {
  const allDates = [
    ...dataset.transactions.map((t) => toDate(t.date)),
    ...dataset.manualValuations.map((v) => toDate(v.date)),
    ...dataset.marketQuotes.map((q) => toDate(q.date)),
    ...dataset.externalMarketQuotes.map((q) => q.date),
  ].filter((d) => !Number.isNaN(d.getTime()));

  if (allDates.length === 0) {
    return [asOf];
  }

  const earliest = new Date(Math.min(...allDates.map((d) => d.getTime())));
  const dates: Date[] = [];

  let year = earliest.getUTCFullYear();
  let month = earliest.getUTCMonth();

  while (true) {
    const monthEnd = new Date(Date.UTC(year, month + 1, 0));
    if (monthEnd >= asOf) {
      dates.push(asOf);
      break;
    }
    dates.push(monthEnd);
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }

  return dates;
}

function calculateMonthlyChange(
  valuationSeries: InvestorDataSnapshot["valuationSeries"],
) {
  if (valuationSeries.length === 0) return 0;
  const last = valuationSeries[valuationSeries.length - 1];
  const cutoff = new Date(last.date);
  cutoff.setMonth(cutoff.getMonth() - 1);

  // The most recent point at or before one month ago (series is chronological).
  let previous = valuationSeries[0];
  for (const point of valuationSeries) {
    if (new Date(point.date).getTime() <= cutoff.getTime()) {
      previous = point;
    } else {
      break;
    }
  }

  if (previous.value <= EPSILON) return 0;
  return ((last.value - previous.value) / previous.value) * 100;
}

function startOfLocalDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function endOfLocalDay(date: Date) {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    23,
    59,
    59,
    999,
  );
}

function addLocalDays(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function assetClassLabel(kind: string | undefined) {
  const key = kindToAssetClass(kind);
  return ASSET_CLASSES.find((c) => c.key === key)!.label;
}

function monthLabel(date: Date) {
  return new Intl.DateTimeFormat("pl-PL", { month: "short" }).format(date);
}

function dayLabel(date: Date) {
  return new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "short" }).format(date);
}

// Typed structurally (not via z.infer) — swiftDateSchema's refine calls this,
// so inferring from the schema would be circular.
function toDate(value: number | string) {
  if (typeof value === "number") {
    return new Date(APPLE_REFERENCE_DATE_UNIX_MS + value * 1000);
  }

  return new Date(value);
}

/** Complete production calculation result, including unavailable holdings
 * and source quality; shared by certification and audit/export callers. */
export function buildPortfolioValuation(
  records: DecryptedRecord[], portfolioId: string, options: SnapshotBuildOptions = {},
): PortfolioValuation {
  const dataset = parseDataset(records, options);
  const asOf = getAsOf(records, dataset, options);
  return valuePortfolio(computeLedger(transactionsForPortfolio(dataset.transactions, portfolioId), asOf), dataset, asOf);
}

/** Canonical FIFO state for audit/export consumers. Uses the same decoding,
 * ordering and replay as dashboard/detail, including native date encodings. */
export function buildPortfolioLedger(
  records: DecryptedRecord[],
  portfolioId: string,
  options: SnapshotBuildOptions = {},
): Ledger {
  const dataset = parseDataset(records, options);
  return computeLedger(
    transactionsForPortfolio(dataset.transactions, portfolioId),
    getAsOf(records, dataset, options),
  );
}

export function buildPortfolioDetail(
  records: DecryptedRecord[],
  portfolioId: string,
  options: SnapshotBuildOptions = {},
): PortfolioDetail | null {
  const dataset = parseDataset(records, options);
  const account = dataset.accounts.find((a) => a.id === portfolioId);
  if (!account) return null;

  const asOf = getAsOf(records, dataset, options);
  const displayCurrency = (options.displayCurrency ?? "PLN").toUpperCase();
  const baseToPln = makeBaseToPln(displayCurrency, dataset);
  const asOfRate = baseToPln(asOf);
  const transactions = transactionsForPortfolio(dataset.transactions, portfolioId);
  const ledger = computeLedger(transactions, asOf);
  const assetsByID = new Map(dataset.assets.map((a) => [a.id, a]));
  const valuationDataset = toPositionValuationDataset(dataset);
  const precomputed: PrecomputedValuation = { valuationDataset, assetsByID };

  const holdings: HoldingRow[] = [];
  let holdingsValue = 0;

  for (const [instrumentId, quantity] of ledger.positions) {
    if (quantity <= 0) continue;

    const asset = assetsByID.get(instrumentId);
    const valuation = valueInstrumentPosition(
      {
        instrumentID: instrumentId,
        quantity,
        asset: toPositionAssetInput(asset),
        lots: ledger.openLots.get(instrumentId) ?? [],
        dataset: valuationDataset,
        asOf,
      },
    );
    const marketValue = valuation.marketValue / asOfRate;

    if (marketValue <= EPSILON) continue;

    holdingsValue += marketValue;
    holdings.push({
      instrumentId,
      symbol: asset?.symbol ?? instrumentId.slice(0, 8),
      name: asset?.name ?? asset?.symbol ?? instrumentId.slice(0, 8),
      kind: asset?.kind ?? "unknown",
      quantity,
      lastPrice: valuation.price,
      lastPriceDate: valuation.priceDate?.toISOString() ?? null,
      currency: valuation.currency,
      valuationSource: valuation.source,
      valuationSourceLabel: valuation.sourceLabel,
      marketValue,
      portfolioPercent: 0,
      costBasis:
        (ledger.openLots.get(instrumentId) ?? []).reduce((sum, lot) => sum + lotBaseCost(lot, resolveFxRate(lot.currency, valuationDataset.transactions, asOf, dataset.fxRates, { latestTransactionRate: dataset.useLatestTransactionFxRate }).rate), 0) /
        asOfRate,
    });
  }

  // cashValue is in the display currency; per-currency cashBalances below stay
  // in their own currency (each carries its `currency`).
  const cashValue = valueCash(ledger, dataset, asOf) / asOfRate;
  const totalValue = holdingsValue + cashValue;

  for (const h of holdings) {
    h.portfolioPercent = totalValue > EPSILON ? (h.marketValue / totalValue) * 100 : 0;
  }

  holdings.sort((a, b) => b.marketValue - a.marketValue);

  const cashBalances: CashBalance[] = [...ledger.cashBalances.entries()]
    .filter(([, amount]) => Math.abs(amount) > EPSILON)
    .map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => b.amount - a.amount);

  const valuationSeries = convertSeriesCurrency(
    buildValuationSeries([account], dataset, asOf, options, precomputed),
    baseToPln,
  );

  const cashflows = buildCashflowSummary([account], dataset, asOf, baseToPln);
  const netInvestedSeries = buildNetInvestedSeries(
    [account],
    dataset,
    valuationSeries,
    baseToPln,
  );
  const performanceSeries = buildPerformanceSeries(
    [account],
    dataset,
    valuationSeries,
    baseToPln,
  );
  const metrics = buildMetrics(
    [account],
    dataset,
    asOf,
    totalValue,
    performanceSeries,
    valuationSeries,
    baseToPln,
    buildOpenPositionStats([account], dataset, asOf, baseToPln, precomputed, displayCurrency),
  );

  return {
    id: account.id,
    name: account.name,
    baseCurrency: account.baseCurrency,
    totalValue,
    cashValue,
    holdings,
    cashBalances,
    valuationSeries,
    netInvestedSeries,
    metrics,
    cashflows,
  };
}

export function buildTransactionList(
  records: DecryptedRecord[],
  options: SnapshotBuildOptions = {},
): TransactionRow[] {
  const dataset = parseDataset(records, options);
  const accountsById = new Map(dataset.accounts.map((a) => [a.id, a]));
  const assetsById = new Map(dataset.assets.map((a) => [a.id, a]));

  return dataset.transactions
    .filter(tx => !tx.estimatedCoupon)
    .map((tx) => {
      const portfolio = accountsById.get(tx.portfolioID);
      const asset = tx.instrumentID ? assetsById.get(tx.instrumentID) : undefined;
      return {
        id: tx.id,
        date: toDate(tx.date).toISOString(),
        portfolioId: tx.portfolioID,
        portfolioName: portfolio?.name ?? tx.portfolioID.slice(0, 8),
        instrumentId: tx.instrumentID ?? null,
        instrumentSymbol: asset?.symbol ?? null,
        instrumentName: asset?.name ?? null,
        transactionType: tx.transactionType,
        quantity: tx.quantity ?? null,
        price: tx.price ?? null,
        grossAmount: tx.grossAmount,
        currency: tx.currency,
        fees: tx.fees,
        taxes: tx.taxes,
        bookingDate: tx.bookingDate != null ? toDate(tx.bookingDate).toISOString() : null,
        fxRateToBase: tx.fxRateToBase ?? null,
        notes: tx.notes ?? "",
        externalImportID: tx.externalImportID ?? null,
        createdAt: tx.createdAt != null ? toDate(tx.createdAt).toISOString() : null,
        updatedAt: tx.updatedAt != null ? toDate(tx.updatedAt).toISOString() : null,
        targetCurrency: tx.targetCurrency ?? null,
        targetGrossAmount: tx.targetGrossAmount ?? null,
        sourcePortfolioID: tx.sourcePortfolioID ?? null,
        transferKind: tx.transferKind ?? null,
        transferSourceKind: tx.transferSourceKind ?? null,
        contributionTreatment: tx.contributionTreatment ?? null,
        transferCostBasisMode: tx.transferCostBasisMode ?? null,
        transferLots: tx.transferLots
          ? tx.transferLots.map((lot) => ({
              acquisitionDate: toDate(lot.acquisitionDate).toISOString(),
              quantity: lot.quantity,
              unitCost: lot.unitCost,
              currency: lot.currency,
              fxRateToBase: lot.fxRateToBase ?? null,
            }))
          : null,
      } satisfies TransactionRow;
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

const employmentTypes = new Set<EmploymentType>(["employment", "business"]);
const burdenCategories = new Set<EarningBurdenCategory>([
  "incomeTax",
  "vat",
  "zus",
  "accounting",
]);

function isEmploymentType(value: string | null | undefined): value is EmploymentType {
  return typeof value === "string" && employmentTypes.has(value as EmploymentType);
}

function isBurdenCategory(value: string | null | undefined): value is EarningBurdenCategory {
  return typeof value === "string" && burdenCategories.has(value as EarningBurdenCategory);
}

export function buildIncomeLists(records: DecryptedRecord[]): IncomeLists {
  const dataset = parseDataset(records);
  const updatedAtByIncomeId = new Map(
    records
      .filter((record) => !record.deletedAt && record.envelope.type === "income")
      .map((record) => [record.id, record.updatedAt] as const),
  );
  const earnings: EarningRow[] = [];
  const burdens: EarningBurdenRow[] = [];

  for (const item of dataset.income) {
    if (item.entryKind === "earning") {
      if (
        !isEmploymentType(item.employmentType) ||
        typeof item.enteredAmount !== "number" ||
        typeof item.currency !== "string" ||
        typeof item.fxRateToPLN !== "number" ||
        typeof item.plnAmount !== "number"
      ) {
        continue;
      }

      earnings.push({
        id: item.id,
        kind: "earning",
        year: item.year,
        month: item.month,
        employmentType: item.employmentType,
        enteredAmount: item.enteredAmount,
        currency: item.currency,
        fxRateToPLN: item.fxRateToPLN,
        plnAmount: item.plnAmount,
        source: item.source?.trim() || "Wynagrodzenie",
        note: item.note?.trim() || null,
        sourceUpdatedAt: updatedAtByIncomeId.get(item.id) ?? null,
      });
    } else {
      if (!isBurdenCategory(item.burdenCategory) || typeof item.amountPLN !== "number") {
        continue;
      }

      burdens.push({
        id: item.id,
        kind: "burden",
        year: item.year,
        month: item.month,
        category: item.burdenCategory,
        amountPLN: item.amountPLN,
        note: item.note?.trim() || null,
        sourceUpdatedAt: updatedAtByIncomeId.get(item.id) ?? null,
      });
    }
  }

  return buildIncomeListsFromRows(earnings, burdens);
}

export function buildInstrumentList(
  records: DecryptedRecord[],
  options: SnapshotBuildOptions = {},
): InstrumentRow[] {
  const dataset = parseDataset(records, options);
  const asOf = getAsOf(records, dataset, options);
  const valuationDataset = toPositionValuationDataset(dataset);
  const displayCurrency = (options.displayCurrency ?? "PLN").toUpperCase();
  const asOfRate = makeBaseToPln(displayCurrency, dataset)(asOf);

  // Aggregate quantity held per instrument across all portfolios
  const quantityByInstrument = new Map<string, number>();
  const aggregateLedger = emptyLedger();
  const portfoliosByInstrument = new Map<string, Set<string>>();

  for (const account of dataset.accounts) {
    const txs = transactionsForPortfolio(dataset.transactions, account.id);
    const ledger = computeLedger(txs, asOf);
    for (const [instrumentId, qty] of ledger.positions) {
      if (qty <= EPSILON) continue;
      quantityByInstrument.set(instrumentId, (quantityByInstrument.get(instrumentId) ?? 0) + qty);
      aggregateLedger.positions.set(
        instrumentId,
        (aggregateLedger.positions.get(instrumentId) ?? 0) + qty,
      );
      aggregateLedger.openLots.set(
        instrumentId,
        [
          ...(aggregateLedger.openLots.get(instrumentId) ?? []),
          ...(ledger.openLots.get(instrumentId) ?? []),
        ],
      );
      const pfSet = portfoliosByInstrument.get(instrumentId) ?? new Set();
      pfSet.add(account.name);
      portfoliosByInstrument.set(instrumentId, pfSet);
    }
  }

  const rows: InstrumentRow[] = [];

  for (const asset of dataset.assets) {
    const totalQuantity = quantityByInstrument.get(asset.id) ?? 0;
    const valuation = valueInstrumentPosition(
      {
        instrumentID: asset.id,
        quantity: totalQuantity,
        asset: toPositionAssetInput(asset),
        lots: aggregateLedger.openLots.get(asset.id) ?? [],
        dataset: valuationDataset,
        asOf,
      },
    );

    rows.push({
      id: asset.id,
      symbol: asset.symbol,
      name: asset.name,
      kind: asset.kind,
      assetCurrency: asset.currency,
      currency: valuation.currency,
      isin: asset.isin ?? null,
      marketDataID: asset.marketDataID ?? null,
      lastPrice: valuation.price,
      lastPriceDate: valuation.priceDate?.toISOString() ?? null,
      valuationSource: valuation.source,
      valuationSourceLabel: valuation.sourceLabel,
      totalQuantity,
      // marketValue is in the display currency; lastPrice stays in the
      // instrument's own currency (shown alongside its `currency`).
      marketValue: valuation.marketValue / asOfRate,
      portfolios: [...(portfoliosByInstrument.get(asset.id) ?? [])],
    });
  }

  // Sort: held first (by market value), then unowned alphabetically
  return rows.sort((a, b) => {
    const aHeld = a.totalQuantity > EPSILON;
    const bHeld = b.totalQuantity > EPSILON;
    if (aHeld && !bHeld) return -1;
    if (!aHeld && bHeld) return 1;
    if (aHeld && bHeld) return b.marketValue - a.marketValue;
    return a.name.localeCompare(b.name, "pl");
  });
}
