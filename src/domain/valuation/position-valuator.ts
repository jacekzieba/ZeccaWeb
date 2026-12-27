import { dirtyListedBondPrice, type ListedBondParamsInput } from "@/domain/valuation/listed-bond-valuator";
import {
  resolveFxRate,
  resolveInstrumentPrice,
  type FxRateInput,
  type FxTransactionInput,
  type MarketQuoteInput,
  type ManualValuationInput,
  type PriceTransactionInput,
} from "@/domain/valuation/price-resolver";
import {
  bondPeriodHasMacroData,
  bondPeriodRate,
  type CpiSeries,
  type ReferenceRateSeries,
} from "@/domain/valuation/bond-rates";
import { warsawCalendarDay } from "@/lib/calendar-date";

export type { FxRateInput } from "@/domain/valuation/price-resolver";


export type BondParamsInput = {
  fullCode?: string;
  parserVersion?: number;
  sourceURL?: string;
  earlyRedemptionFee?: number;
  /** Coupon periods are defined by the issue, never by a later lot purchase. */
  issueDate?: Date;
  maturityDate: Date;
  nominalValue: number;
  firstPeriodRate: number;
  subsequentBase: string;
  marginOverBase: number;
  capitalization: string;
  interestPayment: string;
};

export type OpenLotInput = {
  currency?: string;
  purchaseDate: Date;
  quantity: number;
};

export type PositionAssetInput = {
  symbol?: string;
  listedBondParams?: ListedBondParamsInput | null;
  kind: string;
  currency: string;
  bondParams?: BondParamsInput | null;
};

export type ValuationTransactionInput = PriceTransactionInput & FxTransactionInput;

export type PositionValuationDataset = {
  manualValuations: ManualValuationInput[];
  marketQuotes: MarketQuoteInput[];
  transactions: ValuationTransactionInput[];
  fxRates: FxRateInput[];
  useLatestTransactionFxRate?: boolean;
  /**
   * Optional CPI series (klucz "RRRR-MM" → CPI r/r %) used to price
   * inflation-indexed treasury bonds. When omitted, the hardcoded GUS table
   * in `bond-rates` is used. Injecting a series lets callers value bonds
   * against a specific/synthetic inflation path (e.g. cross-platform parity).
   */
  cpi?: CpiSeries;
  /** Optional NBP reference-rate history used to price ROR/DOR bonds. */
  referenceRates?: ReferenceRateSeries;
};

type PositionValuationValue = {
  price: number;
  currency: string;
  priceDate: Date | null;
  source: "manual" | "market" | "transaction" | "treasuryBond" | "missing";
  sourceLabel: string;
  marketValue: number;
};

export type CalculationQuality = "fresh" | "stale" | "estimated" | "partial" | "unavailable";
export type CalculationSource = { provenance: "provider" | "manual" | "calculated"; identifier: string; asOf: Date };
export type PositionValuation = PositionValuationValue & {
  quality: CalculationQuality; reasons: string[]; asOf: Date; sources: CalculationSource[];
};

export function valueCashBalances(
  cashBalances: Iterable<[string, number]>,
  dataset: Pick<PositionValuationDataset, "transactions" | "fxRates">,
  asOf: Date,
) {
  let value = 0;

  for (const [currency, balance] of cashBalances) {
    value += balance * fxRateForCurrency(currency, dataset, asOf);
  }

  return value;
}

export function valueInstrumentPosition(input: {
  instrumentID: string;
  quantity: number;
  asset?: PositionAssetInput;
  lots: OpenLotInput[];
  dataset: PositionValuationDataset;
  asOf: Date;
  /**
   * When true, treasury bonds are valued by their accrual formula and any
   * explicit manual valuation / market quote is ignored. Used for the
   * day-over-day change so a bond's 1D move reflects real daily interest
   * accrual rather than the flat step between sparse manual valuations.
   */
  bondsUseFormula?: boolean;
}): PositionValuation {
  const { instrumentID, quantity, asset, lots, dataset, asOf, bondsUseFormula } =
    input;

  if (asset?.kind === "treasuryBond" && asset.bondParams) {
    const explicitPrice = bondsUseFormula
      ? null
      : resolveInstrumentPrice(
          instrumentID,
          {
            assetCurrency: asset.currency,
            manualValuations: dataset.manualValuations,
            marketQuotes: dataset.marketQuotes,
            transactions: [],
          },
          asOf,
        );

    if (explicitPrice && explicitPrice.source !== "missing") {
      return qualifyPosition({
        price: explicitPrice.value,
        currency: explicitPrice.currency,
        priceDate: explicitPrice.date,
        source: explicitPrice.source,
        sourceLabel: priceSourceLabel(explicitPrice.source),
        marketValue:
          quantity *
          explicitPrice.value *
          fxRateForCurrency(explicitPrice.currency, dataset, asOf),
      }, input);
    }

    const marketValue = lots.reduce(
      (sum, lot) =>
        sum +
        lot.quantity *
          dirtyTreasuryBondPrice(
            asset.bondParams!,
            lot.purchaseDate,
            asOf,
            dataset.cpi,
            dataset.referenceRates,
          ),
      0,
    );
    const price = quantity > 0 ? marketValue / quantity : 0;

    return qualifyPosition({
      price,
      currency: asset.currency,
      priceDate: asOf,
      source: "treasuryBond",
      sourceLabel: "Obligacja skarbowa",
      marketValue: marketValue * fxRateForCurrency(asset.currency, dataset, asOf),
    }, input);
  }

  const price = resolveInstrumentPrice(
    instrumentID,
    {
      assetCurrency: asset?.currency,
      manualValuations: dataset.manualValuations,
      marketQuotes: dataset.marketQuotes,
      transactions: dataset.transactions,
    },
    asOf,
  );

  const unitPrice = asset?.kind === "listedBond" && asset.listedBondParams && price.priceType === "clean"
    ? dirtyListedBondPrice(asset.listedBondParams, price.value, asOf)
    : price.value;
  return qualifyPosition({
    price: unitPrice,
    currency: price.currency,
    priceDate: price.date,
    source: price.source,
    sourceLabel: priceSourceLabel(price.source),
    marketValue:
      quantity * unitPrice * fxRateForCurrency(price.currency, dataset, asOf),
  }, input);
}

function qualifyPosition(value: PositionValuationValue, input: Parameters<typeof valueInstrumentPosition>[0]): PositionValuation {
  const { asset, dataset, asOf, lots } = input;
  let quality: CalculationQuality = "fresh";
  const reasons: string[] = [];
  const sources: CalculationSource[] = [];
  const valuationDate = value.priceDate ?? asOf;
  if (value.source === "treasuryBond" && asset?.bondParams) {
    sources.push({ provenance: "calculated", identifier: `treasury-bond:${asset.bondParams.fullCode ?? asset.symbol ?? ""}`, asOf });
    const cpiDates = Object.keys(dataset.cpi ?? {}).sort();
    if (cpiDates.length) sources.push({ provenance: "provider", identifier: "cpi", asOf: new Date(`${cpiDates.at(-1)}-01T00:00:00Z`) });
    const referenceDate = dataset.referenceRates?.map((r) => r.date).sort((a, b) => +a - +b).at(-1);
    if (referenceDate) sources.push({ provenance: "provider", identifier: "reference-rate", asOf: referenceDate });
    const purchase = lots.reduce((first, lot) => lot.purchaseDate < first ? lot.purchaseDate : first, asOf);
    if (treasuryBondMacroGaps(asset.bondParams, purchase, asOf, dataset.cpi, dataset.referenceRates)) {
      quality = "estimated";
      reasons.push("incompleteSeries");
    }
  } else if (value.source === "manual") {
    quality = "estimated";
    reasons.push("manualInput");
    sources.push({ provenance: "manual", identifier: "manual-price", asOf: valuationDate });
  } else if (value.price > 0) {
    const quote = dataset.marketQuotes.filter((q) => q.instrumentID === input.instrumentID && +q.date <= +asOf)
      .sort((a, b) => +a.date - +b.date).at(-1);
    quality = quote?.quality ?? "fresh";
    if (quality === "stale") reasons.push("staleInput");
    if (quality === "estimated") reasons.push("fallbackMethod");
    if (quality === "partial") reasons.push("incompleteSeries");
    if (quality === "unavailable") reasons.push("missingPrice");
    sources.push({ provenance: "provider", identifier: "market-price", asOf: valuationDate });
  } else {
    quality = "unavailable";
    reasons.push("missingPrice");
  }
  const fx = resolveFxRate(value.currency, dataset.transactions, asOf, dataset.fxRates, { latestTransactionRate: dataset.useLatestTransactionFxRate });
  if (value.price > 0 && fx.source === "missing") {
    quality = "unavailable";
    reasons.push("missingFXRate");
  } else if (value.currency !== "PLN" && fx.source !== "missing") {
    sources.push({ provenance: "provider", identifier: `fx:${value.currency}/PLN`, asOf });
  }
  if (quality !== "unavailable" && lots.some((lot) => lot.currency && resolveFxRate(lot.currency, dataset.transactions, asOf, dataset.fxRates).source === "missing")) {
    quality = "partial";
    reasons.push("missingFXRate");
  }
  return { ...value, marketValue: quality === "unavailable" ? 0 : value.marketValue, quality, reasons: [...new Set(reasons)].sort(), asOf: valuationDate, sources };
}

function priceSourceLabel(source: PositionValuation["source"]) {
  switch (source) {
    case "manual":
      return "Wycena ręczna";
    case "market":
      return "Cena rynkowa";
    case "transaction":
      return "Cena transakcyjna";
    case "treasuryBond":
      return "Obligacja skarbowa";
    case "missing":
      return "Brak ceny";
  }
}

function fxRateForCurrency(
  currency: string,
  dataset: Pick<
    PositionValuationDataset,
    "transactions" | "fxRates" | "useLatestTransactionFxRate"
  >,
  asOf: Date,
) {
  return resolveFxRate(currency, dataset.transactions, asOf, dataset.fxRates, {
    latestTransactionRate: dataset.useLatestTransactionFxRate,
  }).rate;
}

function dirtyTreasuryBondPrice(
  params: BondParamsInput,
  purchaseDate: Date,
  asOf: Date,
  cpi?: CpiSeries,
  referenceRates?: ReferenceRateSeries,
) {
  // Retail treasury bonds accrue on calendar days in Poland. Normalising
  // timestamps keeps the displayed daily value stable regardless of the
  // import/refresh hour, and reads native dates (local midnight, i.e. the
  // previous day in UTC) as the day the user entered.
  const purchaseDay = warsawCalendarDay(purchaseDate);
  const { startDay, maturityDay } = lotSchedule(params, purchaseDay);
  const valuationDay = warsawCalendarDay(asOf);
  const effectiveAsOf =
    valuationDay.getTime() < maturityDay.getTime() ? valuationDay : maturityDay;
  if (effectiveAsOf.getTime() <= purchaseDay.getTime()) {
    return params.nominalValue;
  }

  // Retail bonds accrue from the day they were sold to the holder (emission
  // letter), so every lot runs its own schedule of interest periods.
  let periodStart = startDay;
  let periodIndex = 0;
  let principal = params.nominalValue;
  let carriedInterest = 0;
  const periodMonths = params.interestPayment === "co miesiąc" ? 1 : 12;

  while (periodStart.getTime() < effectiveAsOf.getTime()) {
    // Period k ends at purchase + (k+1) months, clamped to the month end (issue
    // letter's schedule of interest periods), not a month after the previous
    // end: after February a purchase on the 31st returns to the 31st.
    // A bond shorter than a year (OTS) has a single period ending at maturity.
    const scheduledEnd = addMonths(startDay, periodMonths * (periodIndex + 1));
    const periodEnd =
      scheduledEnd.getTime() < maturityDay.getTime() ? scheduledEnd : maturityDay;
    const annualRate =
      bondPeriodRate(params, periodIndex, periodStart, cpi, referenceRates) / 100;
    const totalDays = Math.max(1, daysBetween(periodStart, periodEnd));
    const periodYearFraction = bondPeriodYearFraction(
      periodMonths,
      totalDays,
      periodEnd.getTime() < scheduledEnd.getTime(),
    );

    if (effectiveAsOf.getTime() < periodEnd.getTime()) {
      const elapsedDays = Math.max(0, daysBetween(periodStart, effectiveAsOf));
      const accrued =
        principal *
        annualRate *
        periodYearFraction *
        Math.min(elapsedDays / totalDays, 1);
      return roundToGrosz(principal + carriedInterest + accrued);
    }

    const fullPeriodInterest = principal * annualRate * periodYearFraction;
    if (params.interestPayment === "przy wykupie") {
      if (params.capitalization === "roczna") {
        principal += fullPeriodInterest;
      } else {
        carriedInterest += fullPeriodInterest;
      }
    }

    periodStart = periodEnd;
    periodIndex += 1;
  }

  return roundToGrosz(principal + carriedInterest);
}

/**
 * First accrual day and maturity of a lot. It accrues from its purchase and
 * matures its full tenor later; `maturityDate` of a series may only name the
 * month. Retail bonds are sold only in the month of their series, so a lot dated
 * over 30 days from the issue (e.g. a transfer without purchase history) has no
 * known sale day and keeps the series schedule, as in the native app. Payloads
 * without an issue date have no known tenor.
 */
function lotSchedule(params: BondParamsInput, purchaseDay: Date) {
  const maturityDay = warsawCalendarDay(params.maturityDate);
  if (!params.issueDate) return { startDay: purchaseDay, maturityDay };
  const issueDay = warsawCalendarDay(params.issueDate);
  const daysFromIssue = Math.abs(daysBetween(issueDay, purchaseDay));
  if (daysFromIssue === 0 || daysFromIssue > 30) return { startDay: issueDay, maturityDay };
  const tenorMonths =
    (maturityDay.getUTCFullYear() - issueDay.getUTCFullYear()) * 12 +
    maturityDay.getUTCMonth() - issueDay.getUTCMonth();
  return { startDay: purchaseDay, maturityDay: addMonths(purchaseDay, tenorMonths) };
}

/** Payment dates are anchored to the original purchase, including after February. */
export function treasuryCouponPeriods(params: BondParamsInput, purchaseDate: Date, asOf: Date) {
  const periods: { day: number; start: Date; index: number; months: number }[] = [];
  if (params.interestPayment !== "co miesiąc" && params.interestPayment !== "co rok") return periods;
  const months = params.interestPayment === "co miesiąc" ? 1 : 12;
  const purchase = warsawCalendarDay(purchaseDate);
  const { startDay, maturityDay } = lotSchedule(params, purchase);
  const limit = Math.min(warsawCalendarDay(asOf).getTime(), maturityDay.getTime());
  for (let index = 0; ; index++) {
    const day = addMonths(startDay, (index + 1) * months).getTime();
    if (!(day <= limit)) return periods;
    if (day > purchase.getTime()) periods.push({ day, start: addMonths(startDay, index * months), index, months });
  }
}

export function treasuryCouponCents(
  params: BondParamsInput, period: ReturnType<typeof treasuryCouponPeriods>[number],
  cpi?: CpiSeries, rates?: ReferenceRateSeries,
): number | undefined {
  if (!bondPeriodHasMacroData(params, period.index, period.start, cpi, rates)) return undefined;
  const rate = bondPeriodRate(params, period.index, period.start, cpi, rates);
  return Math.round(params.nominalValue * rate * period.months / 12);
}

export function hasMissingTreasuryCoupon(
  params: BondParamsInput,
  lots: readonly { purchaseDate: Date }[],
  asOf: Date,
  payments: readonly number[] = [],
): boolean {
  const due = new Set<number>();
  for (const lot of lots) {
    for (const period of treasuryCouponPeriods(params, lot.purchaseDate, asOf)) due.add(period.day);
  }
  if (!due.size) return false;
  // An import can post after a weekend. Do not reuse one receipt for two dates.
  const receipts = [...payments].sort((a, b) => a - b);
  let index = 0;
  for (const day of [...due].sort((a, b) => a - b)) {
    while (index < receipts.length && receipts[index] < day) index++;
    if (index >= receipts.length || receipts[index] - day > 7 * 86_400_000) return true;
    index++;
  }
  return false;
}

/**
 * Whether any coupon period contributing to a bond's value up to `asOf` lacked
 * the macro reading it needed (CPI or NBP reference rate), so its rate fell back
 * to margin-only. Mirrors the period walk in {@link dirtyTreasuryBondPrice} but
 * only inspects coverage — it does not touch the interest math, so the
 * parity-verified pricing path is unchanged. Returns `false` when every period
 * had its data (or the bond is fixed-coupon / not yet started).
 */
export function treasuryBondMacroGaps(
  params: BondParamsInput,
  purchaseDate: Date,
  asOf: Date,
  cpi?: CpiSeries,
  referenceRates?: ReferenceRateSeries,
): boolean {
  const purchaseDay = warsawCalendarDay(purchaseDate);
  const { startDay, maturityDay } = lotSchedule(params, purchaseDay);
  const valuationDay = warsawCalendarDay(asOf);
  const effectiveAsOf =
    valuationDay.getTime() < maturityDay.getTime() ? valuationDay : maturityDay;
  if (effectiveAsOf.getTime() <= purchaseDay.getTime()) {
    return false;
  }

  let periodStart = startDay;
  let periodIndex = 0;
  const periodMonths = params.interestPayment === "co miesiąc" ? 1 : 12;

  while (periodStart.getTime() < effectiveAsOf.getTime()) {
    if (!bondPeriodHasMacroData(params, periodIndex, periodStart, cpi, referenceRates)) {
      return true;
    }
    periodIndex += 1;
    periodStart = addMonths(startDay, periodMonths * periodIndex);
  }

  return false;
}

function roundToGrosz(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Share of the annual rate due for a whole interest period, as PKO pays it
 * (same rule as native `TreasuryBondValuation.periodYearFraction`):
 * - monthly period (ROR/DOR): 1/12 regardless of the day count — real ROR0623
 *   payouts are 0.44 / 0.50 / 0.54 / 0.54 / 0.56 / 0.56 zł at 5.25–6.75%;
 * - a full annual period: 1;
 * - a period shorter than a year ending at maturity (OTS): days / 365 —
 *   OTS0124 (3%, 92 days) officially pays 0.76 zł, not 0.75 zł.
 */
function bondPeriodYearFraction(periodMonths: number, periodDays: number, endsEarly: boolean) {
  if (periodMonths === 1) return 1 / 12;
  return endsEarly ? periodDays / 365 : 1;
}

function addMonths(date: Date, months: number) {
  const copy = new Date(date);
  const day = copy.getUTCDate();
  copy.setUTCDate(1);
  copy.setUTCMonth(copy.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(copy.getUTCFullYear(), copy.getUTCMonth() + 1, 0),
  ).getUTCDate();
  copy.setUTCDate(Math.min(day, lastDay));
  return copy;
}

function daysBetween(start: Date, end: Date) {
  return (end.getTime() - start.getTime()) / 86_400_000;
}
