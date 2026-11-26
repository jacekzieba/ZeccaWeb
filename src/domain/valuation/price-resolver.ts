export type PriceSource = "manual" | "market" | "transaction" | "missing";

export type FxRateSource = "pln" | "history" | "transaction" | "fxConversion" | "missing";

export type DatedValue = {
  date: Date;
};

export type ManualValuationInput = DatedValue & {
  instrumentID: string;
  value: number;
  currency: string;
};

export type MarketQuoteInput = DatedValue & {
  priceType?: "clean" | "dirty";
  quality?: "fresh" | "stale" | "estimated" | "partial" | "unavailable";
  instrumentID: string;
  price: number;
  currency: string;
};

export type PriceTransactionInput = DatedValue & {
  instrumentID?: string | null;
  price?: number | null;
  currency: string;
};

export type FxTransactionInput = DatedValue & {
  /** Do rozstrzygania remisu dat (kolejność księgowa jak natywny
   * `Transaction.ledgerOrder`: data, zapis, id). */
  id?: string | null;
  createdAt?: Date | null;
  transactionType: string;
  currency: string;
  grossAmount: number;
  fxRateToBase?: number | null;
  targetCurrency?: string | null;
  targetGrossAmount?: number | null;
};

export type FxRateInput = DatedValue & {
  currency: string;
  rate: number;
};

export type InstrumentPrice = {
  priceType?: "clean" | "dirty";
  value: number;
  currency: string;
  date: Date | null;
  source: PriceSource;
};

export type FxRateResolution = {
  rate: number;
  date: Date | null;
  source: FxRateSource;
};

const EPSILON = 0.000001;

export function resolveInstrumentPrice(
  instrumentID: string,
  input: {
    assetCurrency?: string | null;
    manualValuations: ManualValuationInput[];
    marketQuotes: MarketQuoteInput[];
    transactions: PriceTransactionInput[];
  },
  valuationDate: Date,
): InstrumentPrice {
  const manualValuation = latestBeforeOrOn(
    input.manualValuations.filter(
      (valuation) =>
        valuation.instrumentID === instrumentID &&
        valuation.value > EPSILON &&
        valuation.date.getTime() <= valuationDate.getTime(),
    ),
  );

  if (manualValuation) {
    return {
      value: manualValuation.value,
      currency: manualValuation.currency,
      date: manualValuation.date,
      source: "manual",
    };
  }

  const marketQuote = latestBeforeOrOn(
    input.marketQuotes.filter(
      (quote) =>
        quote.instrumentID === instrumentID &&
        quote.price > EPSILON &&
        quote.date.getTime() <= valuationDate.getTime(),
    ),
  );

  if (marketQuote) {
    return {
      value: marketQuote.price,
      currency: marketQuote.currency,
      date: marketQuote.date,
      source: "market",
      ...(marketQuote.priceType ? { priceType: marketQuote.priceType } : {}),
    };
  }

  const pricedTransaction = latestBeforeOrOn(
    input.transactions.filter(
      (transaction) =>
        transaction.instrumentID === instrumentID &&
        (transaction.price ?? 0) > EPSILON &&
        transaction.date.getTime() <= valuationDate.getTime(),
    ),
  );

  if (pricedTransaction?.price) {
    return {
      value: pricedTransaction.price,
      currency: pricedTransaction.currency,
      date: pricedTransaction.date,
      source: "transaction",
    };
  }

  return {
    value: 0,
    currency: input.assetCurrency ?? "PLN",
    date: null,
    source: "missing",
  };
}

export function resolveFxRate(
  currency: string,
  transactions: FxTransactionInput[],
  valuationDate: Date,
  history: FxRateInput[] = [],
  options: { latestTransactionRate?: boolean } = {},
): FxRateResolution {
  if (currency === "PLN") {
    return { rate: 1, date: valuationDate, source: "pln" };
  }

  const historicalRate = latestBeforeOrOn(
    history.filter(
      (rate) =>
        rate.currency === currency &&
        rate.rate > EPSILON &&
        rate.date.getTime() <= valuationDate.getTime(),
    ),
  );

  if (historicalRate) {
    return {
      rate: historicalRate.rate,
      date: historicalRate.date,
      source: "history",
    };
  }

  const directRate = latestTransaction(
    transactions.filter((transaction) => {
      if (
        transaction.currency !== currency ||
        (transaction.fxRateToBase ?? 0) <= EPSILON ||
        isCrossCurrencyConversion(transaction)
      ) {
        return false;
      }

      return options.latestTransactionRate
        ? true
        : transaction.date.getTime() <= valuationDate.getTime();
    }),
  );

  if (directRate?.fxRateToBase) {
    return {
      rate: directRate.fxRateToBase,
      date: directRate.date,
      source: "transaction",
    };
  }

  const conversionRate = latestTransaction(
    transactions.filter((transaction) => {
      if (
        transaction.transactionType !== "fxConversion" ||
        transaction.currency !== currency ||
        transaction.targetCurrency !== "PLN" ||
        transaction.grossAmount <= EPSILON ||
        (transaction.targetGrossAmount ?? 0) <= EPSILON
      ) {
        return false;
      }

      return options.latestTransactionRate
        ? true
        : transaction.date.getTime() <= valuationDate.getTime();
    }),
  );

  if (conversionRate?.targetGrossAmount) {
    return {
      rate: conversionRate.targetGrossAmount / conversionRate.grossAmount,
      date: conversionRate.date,
      source: "fxConversion",
    };
  }

  const inverseConversionRate = latestTransaction(
    transactions.filter((transaction) => {
      if (
        transaction.transactionType !== "fxConversion" ||
        transaction.currency !== "PLN" ||
        transaction.targetCurrency !== currency ||
        transaction.grossAmount <= EPSILON ||
        (transaction.targetGrossAmount ?? 0) <= EPSILON
      ) {
        return false;
      }

      return options.latestTransactionRate
        ? true
        : transaction.date.getTime() <= valuationDate.getTime();
    }),
  );

  if (inverseConversionRate?.targetGrossAmount) {
    return {
      rate: inverseConversionRate.grossAmount / inverseConversionRate.targetGrossAmount,
      date: inverseConversionRate.date,
      source: "fxConversion",
    };
  }

  return { rate: 0, date: null, source: "missing" };
}

/** Wymiana na walutę inną niż PLN: `fxRateToBase` z iOS to tam stosunek kwot
 * (np. 0,92 EUR za USD), a nie kurs do PLN — jak `fallbackFXRateToBase`
 * w aplikacji natywnej. */
function isCrossCurrencyConversion(transaction: FxTransactionInput) {
  return (
    transaction.transactionType === "fxConversion" &&
    !!transaction.targetCurrency &&
    transaction.targetCurrency.toUpperCase() !== "PLN"
  );
}

/** Ostatnia w kolejności księgowej: data, potem czas zapisu (bez niego data,
 * jak przy dekodowaniu w aplikacji natywnej), potem id — przy remisie dat
 * wynik nie zależy od kolejności wierszy z serwera. */
function latestTransaction(values: FxTransactionInput[]) {
  const savedAt = (value: FxTransactionInput) => (value.createdAt ?? value.date).getTime();
  const isLater = (value: FxTransactionInput, latest: FxTransactionInput) =>
    value.date.getTime() !== latest.date.getTime()
      ? value.date.getTime() > latest.date.getTime()
      : savedAt(value) !== savedAt(latest)
        ? savedAt(value) > savedAt(latest)
        : (value.id ?? "").toLowerCase() > (latest.id ?? "").toLowerCase();
  return values.reduce<FxTransactionInput | null>(
    (latest, value) => (!latest || isLater(value, latest) ? value : latest),
    null,
  );
}

function latestBeforeOrOn<TValue extends DatedValue>(values: TValue[]) {
  return values.reduce<TValue | null>(
    (latest, value) =>
      !latest || value.date.getTime() >= latest.date.getTime() ? value : latest,
    null,
  );
}
