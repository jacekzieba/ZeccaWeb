export type RecordType =
  | "account"
  | "asset"
  | "transaction"
  | "manualValuation"
  | "income"
  | "settings"
  | "marketQuote";

export type ValuationPoint = {
  label: string;
  date: string;
  value: number;
};

export type AllocationSlice = {
  label: string;
  percent: number;
};

export type PortfolioSummary = {
  id: string;
  name: string;
  baseCurrency: string;
  value: number;
  dailyChange: number;
  positions: number;
  /** Recent daily values for an inline sparkline (chronological). */
  sparkline: number[];
  /** Zapisany kolor konta z kontraktu synchronizacji — dowolny hex, w tym
   * osiem starych barw sprzed migracji na Skarbiec. Renderuj wyłącznie przez
   * `portfolioDotColor()`, nigdy wprost — patrz jej komentarz. */
  colorHex: string;
};

export type IncomeSummary = {
  earningCount: number;
  burdenCount: number;
  earningsPLN: number;
  burdensPLN: number;
  netPLN: number;
};

export type PortfolioMetrics = {
  /** Net external capital contributed (deposits − withdrawals), base currency. */
  netInvested: number;
  /** Open-position market value minus FIFO cost basis, base/display currency. */
  unrealizedPnl: number;
  /** Open-position unrealized P&L relative to FIFO cost basis, percent. */
  unrealizedPnlPct: number;
  /** Ile z `unrealizedPnl` wynika ze zmiany kursu waluty od zakupu (reszta to zysk instrumentów).
   * Tylko partie z zapisanym kursem zakupu; bez niego brak informacji ≠ zmiana kursu. */
  unrealizedFxEffect: number;
  /** Time-weighted total return, percent, neutral to deposits/withdrawals. */
  totalReturnPct: number;
  /** Annualised time-weighted return (CAGR) over the valuation span, percent. */
  cagrPct: number;
  /** Inflation-adjusted total return, percent. */
  realReturnPct: number;
  /** Annualised money-weighted return (XIRR), percent, or null if unsolvable. */
  xirrPct: number | null;
  /** Dni od pierwszej wpłaty do wyceny. Poniżej 365 UI nie pokazuje wyników
   * rocznych (XIRR, CAGR), tylko zwrot za okres. Opcjonalne dla danych demo. */
  historyDays?: number;
  /** Zwrot za okres ważony kapitałem (zmodyfikowany Dietz), procent, bez
   * annualizacji. Pokazywany zamiast XIRR przy historii krótszej niż rok. */
  periodReturnPct?: number | null;
  /** Trailing xirrPct, resampled at up to 12 points across the available
   * valuation history (most recent last) — same definition as xirrPct, not
   * a separate metric. Used for the KPI sparkline; empty when there isn't
   * enough history to sample more than one point. */
  xirrHistory: number[];
  /** The same samples as `xirrHistory` with their dates (percent). Optional so
   * demo/sample snapshots can omit it. */
  xirrSeries?: ValuationPoint[];
  /** Maximum drawdown of the valuation series, non-positive percent. */
  maxDrawdownPct: number;
  /** Realised P&L from closed positions (FIFO proceeds − cost basis), base
   * currency. Exact for single-currency data; FX figures are converted at the
   * as-of rate. */
  realizedPnl: number;
  /** Assumed annual inflation used for the real return, percent. */
  inflationPct: number;
};

/** Portfolio cashflows aggregated from transactions, in the base currency.
 * Distinct from {@link IncomeSummary}, which tracks the user's *personal*
 * earnings/burdens (salary, expenses) and must never be shown as dividends. */
export type CashflowSummary = {
  dividends: number;
  interest: number;
  fees: number;
  taxes: number;
  /** Dividends and interest per calendar month ("YYYY-MM"), ascending, months
   * without either omitted. Optional so demo/sample snapshots can omit it. */
  monthly?: { month: string; dividends: number; interest: number }[];
};

export type InvestorDataSnapshot = {
  /** Actual external flows used by TWR/XIRR, including contribution-neutral transfers. */
  externalFlowSeries?: ValuationPoint[];
  asOf: string;
  totalValue: number;
  monthlyChange: number;
  cash: number;
  income: IncomeSummary;
  cashflows: CashflowSummary;
  portfolios: PortfolioSummary[];
  valuationSeries: ValuationPoint[];
  /** Cumulative net external capital (deposits − withdrawals) at each
   * valuation-series date, display currency. Aligned 1:1 with valuationSeries
   * so the two can be overlaid (value vs. contributions). */
  netInvestedSeries: ValuationPoint[];
  /** Time-weighted return index (growth of 100), neutral to deposits/withdrawals.
   * Use this — not raw value — to compare actual performance vs a benchmark. */
  performanceSeries: ValuationPoint[];
  allocation: AllocationSlice[];
  metrics: PortfolioMetrics;
  /** Gate-relevant settings surfaced for telemetry. Optional: demo/sample
   * snapshots omit it, which keeps the telemetry gate closed by default. */
  settings?: SnapshotSettings;
  /** Data-quality warnings the engine would otherwise resolve silently (a held
   * asset with no price, a foreign currency with no FX rate, a bond period with
   * no macro reading). Empty when everything needed was available. Carries no
   * monetary amounts. Optional so demo/sample snapshots can omit it. */
  diagnostics?: SnapshotDiagnostic[];
};

export type SnapshotDiagnosticCode =
  | "price-missing"
  | "fx-missing"
  | "bond-missing-macro"
  | "bond-estimated-coupon"
  | "bond-missing-coupon"
  | "record-skipped"
  | "transaction-incomplete"
  | "oversell";

/** A single data-quality warning. `context` names the affected subject (an
 * instrument symbol or currency code) and never includes amounts. */
export type SnapshotDiagnostic = {
  code: SnapshotDiagnosticCode;
  severity: "warning" | "info";
  context: string;
};

/** Subset of the synced settings record needed to gate telemetry. Carries no
 * financial values — only consent flags and the sync mode. */
export type SnapshotSettings = {
  telemetryEnabled: boolean;
  hasAcknowledgedPrivacyDisclosure: boolean;
  syncMode: string | null;
};

export type HoldingRow = {
  instrumentId: string;
  symbol: string;
  name: string;
  kind: string;
  quantity: number;
  lastPrice: number;
  /** Source session/observation date of `lastPrice`, not the UI refresh time. */
  lastPriceDate: string | null;
  currency: string;
  valuationSource: "manual" | "market" | "transaction" | "treasuryBond" | "missing";
  valuationSourceLabel: string;
  marketValue: number;
  portfolioPercent: number;
  /** FIFO cost of the open lots in the display currency; absent in demo/sample data. */
  costBasis?: number;
};

export type CashBalance = {
  currency: string;
  amount: number;
};

export type PortfolioDetail = {
  id: string;
  name: string;
  baseCurrency: string;
  totalValue: number;
  cashValue: number;
  holdings: HoldingRow[];
  cashBalances: CashBalance[];
  valuationSeries: ValuationPoint[];
  /** Cumulative net external capital aligned to valuationSeries (see snapshot). */
  netInvestedSeries: ValuationPoint[];
  /** Return/risk metrics for this portfolio, computed like the global snapshot. */
  metrics: PortfolioMetrics;
  /** Dividends / interest / fees / taxes booked on this portfolio. */
  cashflows: CashflowSummary;
};

export type TransactionRow = {
  id: string;
  date: string;
  portfolioId: string;
  portfolioName: string;
  instrumentId: string | null;
  instrumentSymbol: string | null;
  instrumentName: string | null;
  transactionType: string;
  quantity: number | null;
  price: number | null;
  grossAmount: number;
  currency: string;
  fees: number;
  taxes: number;
  /** Pola wspólnego formatu wymiany CSV z aplikacją natywną (eksport transakcji). */
  bookingDate?: string | null;
  fxRateToBase?: number | null;
  notes?: string;
  externalImportID?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  targetCurrency?: string | null;
  targetGrossAmount?: number | null;
  sourcePortfolioID?: string | null;
  transferKind?: string | null;
  transferSourceKind?: string | null;
  contributionTreatment?: string | null;
  transferCostBasisMode?: string | null;
  /** Partie przeniesienia; `acquisitionDate` w ISO. */
  transferLots?: { acquisitionDate: string; quantity: number; unitCost: number; currency: string; fxRateToBase?: number | null }[] | null;
};

export type InstrumentRow = {
  id: string;
  symbol: string;
  name: string;
  kind: string;
  /** Settlement currency stored on the asset; remains stable if a quote trades elsewhere. */
  assetCurrency: string;
  currency: string;
  isin: string | null;
  marketDataID: string | null;
  lastPrice: number;
  lastPriceDate: string | null;
  valuationSource: "manual" | "market" | "transaction" | "treasuryBond" | "missing";
  valuationSourceLabel: string;
  totalQuantity: number;
  marketValue: number;
  portfolios: string[];
};

/** Share of each asset class at the end of a month; `slices` percents sum to 100. */
export type AllocationHistoryPoint = {
  label: string;
  date: string;
  slices: AllocationSlice[];
};
