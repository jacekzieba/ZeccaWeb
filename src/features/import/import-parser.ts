import { z } from "@/lib/zod";
import { AMOUNT_MAGNITUDE_CAP } from "@/lib/parse-amount";
import { utcDateOrNull } from "@/lib/calendar-date";
import type { OversellInput } from "@/domain/ledger/oversell";
import { toOversellInput, type TransactionLike } from "@/sync/records/oversell-check";
import { annotateOversellWarnings } from "./oversell-warnings";
import { nowSwiftReferenceSeconds } from "@/sync/records/macos-payloads";
import type { DecryptedRecord } from "@/sync/records/encrypted-records";
import type { WriteRecordPayload } from "@/sync/records/record-writer";
import { validateTransactionPayload } from "@/sync/records/transaction-validator";

const APPLE_REFERENCE_DATE_UNIX_MS = Date.UTC(2001, 0, 1);

const TRANSACTION_TYPES = new Set([
  "buy",
  "sell",
  "cashDeposit",
  "cashWithdrawal",
  "dividend",
  "interest",
  "bondCoupon",
  "bondRedemption",
  "depositOpen",
  "depositClose",
  "fee",
  "tax",
  "fxConversion",
  "transferIn",
  "transferOut",
  "accountTransferIn",
  "correction",
]);

const TYPES_REQUIRING_INSTRUMENT = new Set([
  "buy",
  "sell",
  "dividend",
  "bondCoupon",
  "bondRedemption",
  "depositOpen",
  "depositClose",
]);

const TYPES_USING_QUANTITY = new Set(["buy", "sell", "bondRedemption"]);

// Jak natywny TransactionValidator: instrumentu i ilości wymaga tylko przeniesienie
// aktywów (ilość mogą zastąpić partie). Wpłata `transferIn` to zawsze gotówka.
const ASSET_TRANSFER_TYPES = new Set(["transferOut", "accountTransferIn"]);

const headerAliases: Record<string, string> = {
  account: "portfolio",
  accountid: "portfolio",
  amount: "grossamount",
  brutto: "grossamount",
  currencycode: "currency",
  data: "date",
  fee: "fees",
  gross: "grossamount",
  grossamount: "grossamount",
  id: "id",
  instrument: "instrument",
  instrumentid: "instrument",
  isin: "instrument",
  kwota: "grossamount",
  oplaty: "fees",
  portfolio: "portfolio",
  portfolioid: "portfolio",
  portfel: "portfolio",
  price: "price",
  prowizja: "fees",
  notatka: "note",
  note: "note",
  quantity: "quantity",
  qty: "quantity",
  symbol: "instrument",
  tax: "taxes",
  taxes: "taxes",
  ticker: "instrument",
  total: "totalvalue",
  totalvalue: "totalvalue",
  transactiontype: "transactiontype",
  type: "transactiontype",
  typ: "transactiontype",
  waluta: "currency",
  wartosc: "value",
  wartoscaktualna: "totalvalue",
  wartoscrynkowa: "totalvalue",
  wycena: "value",
  value: "value",
};

export type ImportReferenceData = {
  portfolios: { id: string; name: string }[];
  instruments: { id: string; symbol: string; name: string; currency: string }[];
  existingTransactionIds: Set<string>;
  existingManualValuationIds: Set<string>;
  existingExternalImportIds?: Set<string>;
  /** Istniejące transakcje — do ostrzeżenia o sprzedaży ponad stan w podglądzie importu. */
  existingTransactions?: OversellInput[];
};

export type TransactionImportRow = {
  rowNumber: number;
  values: Record<string, string>;
  payload: WriteRecordPayload | null;
  errors: string[];
  warnings: string[];
};

export type TransactionImportPreview = {
  kind: "transaction";
  rows: TransactionImportRow[];
  validRows: TransactionImportRow[];
  errorRows: TransactionImportRow[];
};

export type ManualValuationImportRow = {
  rowNumber: number;
  values: Record<string, string>;
  payload: WriteRecordPayload | null;
  errors: string[];
  warnings: string[];
};

export type ManualValuationImportPreview = {
  kind: "manualValuation";
  rows: ManualValuationImportRow[];
  validRows: ManualValuationImportRow[];
  errorRows: ManualValuationImportRow[];
};

export type CsvImportPreview = TransactionImportPreview | ManualValuationImportPreview;

const transactionPayloadSchema = z.object({
  id: z.string().uuid(),
  recordType: z.literal("transaction"),
  date: z.number(),
  portfolioID: z.string().uuid(),
  instrumentID: z.string().uuid().optional(),
  transactionType: z.string(),
  quantity: z.number().optional(),
  price: z.number().optional(),
  grossAmount: z.number(),
  currency: z.string().min(1),
  fees: z.number(),
  taxes: z.number(),
  // Pola wspólnego formatu wymiany z aplikacją (eksport transakcji).
  bookingDate: z.number().optional(),
  fxRateToBase: z.number().optional(),
  targetCurrency: z.string().min(1).optional(),
  targetGrossAmount: z.number().optional(),
  externalImportID: z.string().min(1).optional(),
  sourcePortfolioID: z.string().uuid().optional(),
  transferKind: z.string().min(1).optional(),
  transferSourceKind: z.string().min(1).optional(),
  contributionTreatment: z.string().min(1).optional(),
  transferCostBasisMode: z.string().min(1).optional(),
  transferLots: z
    .array(
      z.object({
        acquisitionDate: z.number(),
        quantity: z.number(),
        unitCost: z.number(),
        currency: z.string().min(1),
        fxRateToBase: z.number().optional(),
      }),
    )
    .optional(),
  // Pola wymagane przez natywny TransactionPayload (iOS/macOS): ich brak
  // wywala tam dekodowanie całego pulla. Zawsze zapisujemy komplet.
  notes: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export function buildImportReferenceData(
  records: DecryptedRecord[] | null,
): ImportReferenceData {
  const portfolios = new Map<string, { id: string; name: string }>();
  const instruments = new Map<string, { id: string; symbol: string; name: string; currency: string }>();
  const existingTransactionIds = new Set<string>();
  const existingManualValuationIds = new Set<string>();
  const existingExternalImportIds = new Set<string>();
  const existingTransactions: OversellInput[] = [];

  for (const record of records ?? []) {
    if (record.deletedAt) continue;

    if (record.envelope.type === "account") {
      const payload = record.envelope.payload as { id?: string; name?: string };
      if (payload.id && payload.name) {
        portfolios.set(payload.id, { id: payload.id, name: payload.name });
      }
    }

    if (record.envelope.type === "asset") {
      const payload = record.envelope.payload as {
        id?: string;
        symbol?: string;
        name?: string;
        currency?: string;
      };
      if (payload.id && payload.symbol && payload.name) {
        instruments.set(payload.id, {
          id: payload.id,
          symbol: payload.symbol,
          name: payload.name,
          currency: payload.currency ?? "PLN",
        });
      }
    }

    if (record.envelope.type === "transaction") {
      existingTransactionIds.add(record.id);
      const existing = toOversellInput(record.envelope.payload as TransactionLike, record.id);
      if (existing) existingTransactions.push(existing);
      const txPayload = record.envelope.payload as { externalImportID?: string | null };
      if (txPayload.externalImportID) existingExternalImportIds.add(txPayload.externalImportID);
    }

    if (record.envelope.type === "manualValuation") {
      existingManualValuationIds.add(record.id);
    }
  }

  return {
    portfolios: [...portfolios.values()].sort((a, b) =>
      a.name.localeCompare(b.name, "pl"),
    ),
    instruments: [...instruments.values()].sort((a, b) =>
      a.symbol.localeCompare(b.symbol, "pl"),
    ),
    existingTransactionIds,
    existingManualValuationIds,
    existingExternalImportIds,
    existingTransactions,
  };
}

export function parseCsvImport(
  text: string,
  references: ImportReferenceData,
): CsvImportPreview {
  return parseImportTable(parseCsvTable(text), references);
}

export function parseImportTable(
  table: unknown[][],
  references: ImportReferenceData,
): CsvImportPreview {
  const headers = table[0]?.map((header) => normalizeHeader(String(header ?? ""))) ?? [];
  if (
    (headers.includes("value") || headers.includes("totalvalue")) &&
    !headers.includes("transactiontype")
  ) {
    return parseManualValuationTable(table, references);
  }

  return parseTransactionTable(table, references);
}

export function parseTransactionCsvImport(
  text: string,
  references: ImportReferenceData,
): TransactionImportPreview {
  return parseTransactionTable(parseCsvTable(text), references);
}

export function parseTransactionTable(
  table: unknown[][],
  references: ImportReferenceData,
): TransactionImportPreview {
  if (table.length === 0) {
    return { kind: "transaction", rows: [], validRows: [], errorRows: [] };
  }

  const headers = table[0].map((header) => normalizeHeader(String(header ?? "")));
  const seenImportedIds = new Set<string>();
  const seenExternalImportIds = new Set<string>();
  const rows = table
    .slice(1)
    .map((cells, index) =>
      parseTransactionRow(
        cells.map((cell) => String(cell ?? "")),
        headers,
        index + 2,
        references,
        seenImportedIds,
        seenExternalImportIds,
      ),
    )
    .filter((row) => Object.values(row.values).some(Boolean));

  return annotateOversellWarnings(
    {
      kind: "transaction",
      rows,
      validRows: rows.filter((row) => row.payload && row.errors.length === 0),
      errorRows: rows.filter((row) => row.errors.length > 0),
    },
    references,
  );
}

export function parseManualValuationTable(
  table: unknown[][],
  references: ImportReferenceData,
): ManualValuationImportPreview {
  if (table.length === 0) {
    return { kind: "manualValuation", rows: [], validRows: [], errorRows: [] };
  }

  const headers = table[0].map((header) => normalizeHeader(String(header ?? "")));
  const seenImportedIds = new Set<string>();
  const rows = table
    .slice(1)
    .map((cells, index) =>
      parseManualValuationRow(
        cells.map((cell) => String(cell ?? "")),
        headers,
        index + 2,
        references,
        seenImportedIds,
      ),
    )
    .filter((row) => Object.values(row.values).some(Boolean));

  return {
    kind: "manualValuation",
    rows,
    validRows: rows.filter((row) => row.payload && row.errors.length === 0),
    errorRows: rows.filter((row) => row.errors.length > 0),
  };
}

export function transactionCsvTemplate() {
  return [
    "date,portfolio,instrument,transactionType,quantity,price,grossAmount,currency,fees,taxes",
    "2026-05-17,Portfel główny,AAPL,buy,2,190.50,381,USD,0,0",
    "2026-05-18,Portfel główny,,cashDeposit,,,1000,PLN,0,0",
  ].join("\n");
}

export function valuationCsvTemplate() {
  return [
    "date,instrument,quantity,totalValue,currency,note",
    "2026-06-05,ROS1228,15,1887.15,PLN,PKO stan rachunku",
    "2026-06-05,ROS0229,100,12390.00,PLN,PKO stan rachunku",
    "2026-06-05,ROS1129,20,2335.60,PLN,PKO stan rachunku",
    "2026-06-05,ROD0338,50,5056.00,PLN,PKO stan rachunku",
    "2026-06-05,ICOM.UK,146.4252,5286.91,PLN,XTB IKE",
    "2026-06-05,VWRL.NL,38.2636,25578.72,PLN,XTB IKE",
  ].join("\n");
}

function parseTransactionRow(
  cells: string[],
  headers: string[],
  rowNumber: number,
  references: ImportReferenceData,
  seenImportedIds: Set<string>,
  seenExternalImportIds: Set<string>,
): TransactionImportRow {
  const values = Object.fromEntries(
    headers.map((header, index) => [header, cells[index]?.trim() ?? ""]),
  );
  const errors: string[] = [];
  const warnings: string[] = [];
  // Wspólny format wymiany z aplikacją (`transaction_id`, `type`, `portfolio_name`,
  // `instrument_symbol`, …) albo szablon importu weba. ID portfela i instrumentu
  // spoza bazy nie przekreśla wiersza: wtedy liczy się nazwa portfela i symbol.
  const importedId = values.id || values.transactionid || "";
  const id = importedId || crypto.randomUUID();
  const transactionType = values.transactiontype || values.type || "";
  const date = parseDateToSwiftSeconds(values.date ?? "");
  const portfolioText = values.portfolio || values.portfolioname || "";
  const portfolioID =
    resolvePortfolio(values.portfolio ?? "", references) ??
    resolvePortfolio(values.portfolioname ?? "", references);
  const instrumentText = values.instrument || values.instrumentsymbol || "";
  const instrumentID =
    resolveInstrument(values.instrument ?? "", references) ??
    resolveInstrument(values.instrumentsymbol ?? "", references);
  const bookingDate = values.bookingdate ? parseDateToSwiftSeconds(values.bookingdate) : null;
  const fxRateToBase = parseOptionalNumber(values.fxratetobase ?? "");
  const targetGrossAmount = parseOptionalNumber(values.targetgrossamount ?? "");
  const targetCurrency = (values.targetcurrency ?? "").toUpperCase();
  const notes = values.notes || values.note || "";
  const externalImportID = values.externalimportid || "";
  // Preserve the exchange format's ordering keys: otherwise a same-day sale
  // exported before its buy can consume the wrong FIFO lots after reimport.
  const timestamp = (value: string | undefined) => {
    if (!value) return nowSwiftReferenceSeconds();
    const millis = /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
    return Number.isFinite(millis) ? (millis - APPLE_REFERENCE_DATE_UNIX_MS) / 1000 : null;
  };
  const createdAt = timestamp(values.createdat);
  const updatedAt = timestamp(values.updatedat);
  if (createdAt == null) errors.push("Nieprawidłowa data utworzenia.");
  if (updatedAt == null) errors.push("Nieprawidłowa data modyfikacji.");
  if (externalImportID && references.existingExternalImportIds?.has(externalImportID)) {
    errors.push("Transakcja o tym identyfikatorze importu już istnieje.");
  }
  if (externalImportID && seenExternalImportIds.has(externalImportID)) {
    errors.push("Duplikat identyfikatora importu w pliku.");
  }
  if (externalImportID) seenExternalImportIds.add(externalImportID);
  // Przeniesienie (rodzaj, źródło, sposób liczenia wpłaty i kosztu, partie), jak w
  // natywnym TransactionCSVImporter. Bez rodzaju w wierszu (stary eksport, szablon
  // albo puste pole) przeniesienie wróciłoby z innym znaczeniem.
  const hasTransferKind = Boolean(values.transferkind);
  const transfer = parseTransferFields(values);
  const quantity = parseOptionalNumber(values.quantity ?? "");
  const price = parseOptionalNumber(values.price ?? "");
  const grossAmount = parseRequiredNumber(values.grossamount ?? "");
  const parsedFees = parseOptionalNumber(values.fees ?? "");
  const parsedTaxes = parseOptionalNumber(values.taxes ?? "");
  const fees = parsedFees ?? 0;
  const taxes = parsedTaxes ?? 0;
  const currency = (values.currency ?? "").toUpperCase();

  if (!values.date || date == null) errors.push("Nieprawidłowa data.");
  if (!portfolioText || !portfolioID) errors.push("Nie znaleziono portfela.");
  if (!TRANSACTION_TYPES.has(transactionType)) errors.push("Nieznany typ transakcji.");
  // Jak w natywnym TransactionCSVImporter: plik nie niesie rodzaju przeniesienia,
  // sposobu liczenia wpłaty ani partii, więc transakcja wróciłaby z innym znaczeniem.
  if (!hasTransferKind && transactionType === "accountTransferIn") {
    errors.push("Przeniesienia między portfelami nie da się zaimportować z CSV (brak rodzaju przeniesienia i partii).");
  }
  // Transfer z instrumentem to w eksporcie przeniesienie aktywów (zdejmuje partie).
  // Bez `transferKind` wróciłby jako transfer gotówki: pozycja by została.
  if (!hasTransferKind && transactionType === "transferOut" && instrumentText) {
    errors.push("Przeniesienia aktywów nie da się zaimportować z CSV (brak rodzaju przeniesienia i partii).");
  }
  if (grossAmount == null) errors.push("Brak poprawnej kwoty brutto.");
  if (!currency) errors.push("Brak waluty.");
  // Bez tej walidacji nie-UUID w kolumnie `id` przechodzi do schema.parse
  // poniżej i wyjątek zrywa import całego pliku zamiast oznaczyć wiersz.
  if (importedId && !isUuid(importedId)) {
    errors.push("Nieprawidłowe ID — wymagany format UUID.");
  }
  if (importedId && references.existingTransactionIds.has(importedId)) {
    errors.push("Transakcja o tym ID już istnieje.");
  }
  if (importedId && seenImportedIds.has(importedId)) {
    errors.push("Duplikat ID w importowanym pliku.");
  }
  if (importedId) {
    seenImportedIds.add(importedId);
  }
  if (instrumentText && !instrumentID) {
    errors.push("Nie znaleziono instrumentu.");
  }
  if (values.bookingdate && bookingDate == null) errors.push("Nieprawidłowa data księgowania.");
  if (values.fxratetobase && fxRateToBase == null) errors.push("Nieprawidłowy kurs.");
  if (values.targetgrossamount && targetGrossAmount == null) errors.push("Nieprawidłowa kwota docelowa.");
  errors.push(...transfer.errors);
  const isAssetTransfer = ASSET_TRANSFER_TYPES.has(transactionType) && transfer.fields.transferKind === "asset";
  const hasTransferLots = Array.isArray(transfer.fields.transferLots) && transfer.fields.transferLots.length > 0;
  const usesQuantity = TYPES_USING_QUANTITY.has(transactionType) || (isAssetTransfer && !hasTransferLots);
  if ((TYPES_REQUIRING_INSTRUMENT.has(transactionType) || isAssetTransfer) && !instrumentID) {
    errors.push("Ten typ transakcji wymaga instrumentu.");
  }
  if (usesQuantity && quantity == null) {
    errors.push("Ten typ transakcji wymaga ilości.");
  }
  if (values.quantity && quantity == null) errors.push("Nieprawidłowa ilość.");
  if (values.price && price == null) errors.push("Nieprawidłowa cena.");
  // Reguły znaków jak w natywnym TransactionValidator: prowizja i podatek nie są
  // ujemne, ilość i cena zakupu/sprzedaży są dodatnie; dywidenda może być korektą.
  if (values.fees && parsedFees == null) errors.push("Nieprawidłowe opłaty.");
  else if (fees < 0) errors.push("Prowizja nie może być ujemna.");
  if (values.taxes && parsedTaxes == null) errors.push("Nieprawidłowy podatek.");
  else if (taxes < 0) errors.push("Podatek nie może być ujemny.");
  if (quantity != null && quantity <= 0) errors.push("Ilość musi być dodatnia.");
  if ((transactionType === "buy" || transactionType === "sell") && price != null && price <= 0) {
    errors.push("Cena musi być dodatnia.");
  }
  if (grossAmount != null) {
    if (transactionType === "correction") {
      if (grossAmount === 0) errors.push("Korekta musi mieć niezerową kwotę.");
    } else if (transactionType === "dividend") {
      if (grossAmount === 0) errors.push("Kwota dywidendy musi być niezerowa.");
    } else if (grossAmount <= 0) {
      errors.push("Kwota brutto musi być dodatnia.");
    }
  }
  // Zakup i sprzedaż bez ceny odrzuca walidator niżej (natywny TransactionValidator).
  if (price == null && usesQuantity && transactionType !== "buy" && transactionType !== "sell") {
    // Both engines skip an instrument transaction with no unit price, so it is
    // stored but contributes nothing until the price is filled in. The snapshot
    // raises a matching `transaction-incomplete` diagnostic.
    warnings.push(
      "Brak ceny. Transakcja zostanie zapisana, ale nie wliczy się do wyników, dopóki nie uzupełnisz ceny jednostkowej.",
    );
  }

  const candidate = {
    id,
    recordType: "transaction",
    date,
    portfolioID,
    ...(instrumentID ? { instrumentID } : {}),
    transactionType,
    ...(quantity != null ? { quantity } : {}),
    ...(price != null ? { price } : {}),
    grossAmount,
    currency,
    fees,
    taxes,
    ...(bookingDate != null ? { bookingDate } : {}),
    ...(fxRateToBase != null ? { fxRateToBase } : {}),
    ...(targetCurrency ? { targetCurrency } : {}),
    ...(targetGrossAmount != null ? { targetGrossAmount } : {}),
    ...(externalImportID ? { externalImportID } : {}),
    ...transfer.fields,
    notes,
    createdAt,
    updatedAt,
  };
  // Na koniec reguły natywnego TransactionValidator: wiersza, którego aplikacja
  // nie przyjmie z synchronizacji (np. zakup bez ceny), nie zapisujemy.
  if (errors.length === 0) {
    errors.push(...validateTransactionPayload(candidate).map((issue) => issue.message));
  }
  if ((transactionType === "buy" || transactionType === "sell") && currency !== "PLN" &&
      (fxRateToBase == null || fxRateToBase <= 0)) {
    errors.push(`Brakuje kursu FX dla ${currency} z dnia transakcji.`);
  }
  const payload = errors.length === 0 ? transactionPayloadSchema.parse(candidate) : null;

  return { rowNumber, values, payload, errors, warnings };
}

const TRANSFER_KINDS = new Set(["cash", "asset"]);
const TRANSFER_SOURCE_KINDS = new Set(["internalPortfolio", "externalEmployer", "externalPPE", "externalBroker", "otherExternal"]);
const CONTRIBUTION_TREATMENTS = new Set(["countAsContribution", "ignoreForContributions"]);
const COST_BASIS_MODES = new Set(["carryHistoricalCost", "resetCostBasis"]);

/** Pola przeniesienia ze wspólnego formatu wymiany; partie to JSON
 * `[{"acquisitionDate":"RRRR-MM-DD","quantity":…,"unitCost":…,"currency":…}]`. */
function parseTransferFields(values: Record<string, string>) {
  const errors: string[] = [];
  const fields: Record<string, unknown> = {};
  const pick = (key: string, allowed: Set<string>, field: string, message: string) => {
    const value = values[key];
    if (!value) return;
    if (allowed.has(value)) fields[field] = value;
    else errors.push(message);
  };
  if (values.sourceportfolioid) {
    if (isUuid(values.sourceportfolioid)) fields.sourcePortfolioID = values.sourceportfolioid;
    else errors.push("Nieprawidłowe ID portfela źródłowego.");
  }
  pick("transferkind", TRANSFER_KINDS, "transferKind", "Nieznany rodzaj przeniesienia.");
  pick("transfersourcekind", TRANSFER_SOURCE_KINDS, "transferSourceKind", "Nieznane źródło przeniesienia.");
  pick("contributiontreatment", CONTRIBUTION_TREATMENTS, "contributionTreatment", "Nieznany sposób liczenia wpłaty.");
  pick("transfercostbasismode", COST_BASIS_MODES, "transferCostBasisMode", "Nieznany sposób liczenia kosztu.");
  if (values.transferlots) {
    const lots = parseTransferLots(values.transferlots);
    if (lots) fields.transferLots = lots;
    else errors.push("Nieprawidłowe partie przeniesienia.");
  }
  return { errors, fields };
}

function parseTransferLots(text: string) {
  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(items)) return null;
  const lots = [];
  for (const item of items as Record<string, unknown>[]) {
    const acquisitionDate =
      typeof item?.acquisitionDate === "string" ? parseDateToSwiftSeconds(item.acquisitionDate) : null;
    const { quantity, unitCost, currency, fxRateToBase } = item ?? {};
    if (
      acquisitionDate == null ||
      typeof quantity !== "number" ||
      typeof unitCost !== "number" ||
      typeof currency !== "string"
    ) {
      return null;
    }
    lots.push({
      acquisitionDate,
      quantity,
      unitCost,
      currency,
      ...(typeof fxRateToBase === "number" ? { fxRateToBase } : {}),
    });
  }
  return lots;
}

function parseManualValuationRow(
  cells: string[],
  headers: string[],
  rowNumber: number,
  references: ImportReferenceData,
  seenImportedIds: Set<string>,
): ManualValuationImportRow {
  const values = Object.fromEntries(
    headers.map((header, index) => [header, cells[index]?.trim() ?? ""]),
  );
  const errors: string[] = [];
  const warnings: string[] = [];
  const id = values.id || crypto.randomUUID();
  const date = parseDateToSwiftSeconds(values.date ?? "");
  const instrumentID = resolveInstrument(values.instrument ?? "", references);
  const quantity = parseOptionalNumber(values.quantity ?? "");
  const unitValue = parseOptionalNumber(values.value ?? "");
  const totalValue = parseOptionalNumber(values.totalvalue ?? "");
  const currency = (values.currency ?? "PLN").toUpperCase();
  const value =
    unitValue ??
    (totalValue != null && quantity != null && quantity > 0
      ? totalValue / quantity
      : null);

  if (!values.date || date == null) errors.push("Nieprawidłowa data.");
  if (!values.instrument || !instrumentID) errors.push("Nie znaleziono instrumentu.");
  if (value == null || value <= 0) {
    errors.push("Podaj value albo totalValue z dodatnią quantity.");
  }
  if (!currency) errors.push("Brak waluty.");
  if (values.id && !isUuid(values.id)) {
    errors.push("Nieprawidłowe ID — wymagany format UUID.");
  }
  if (values.id && references.existingManualValuationIds.has(values.id)) {
    errors.push("Wycena o tym ID już istnieje.");
  }
  if (values.id && seenImportedIds.has(values.id)) {
    errors.push("Duplikat ID w importowanym pliku.");
  }
  if (values.id) {
    seenImportedIds.add(values.id);
  }
  if (unitValue == null && totalValue != null && quantity == null) {
    errors.push("totalValue wymaga quantity.");
  }

  const payload =
    errors.length === 0
      ? {
          id,
          recordType: "manualValuation",
          instrumentID: instrumentID!,
          date: date!,
          value: value!,
          currency,
          note: values.note ?? "",
          // Jak wyżej: natywny ManualValuationPayload wymaga tych pól.
          createdAt: nowSwiftReferenceSeconds(),
          updatedAt: nowSwiftReferenceSeconds(),
        }
      : null;

  return { rowNumber, values, payload, errors, warnings };
}

export function parseCsvTable(text: string): string[][] {
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === "\"") {
      if (quoted && next === "\"") {
        value += "\"";
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }

    if (!quoted && char === delimiter) {
      row.push(value);
      value = "";
      continue;
    }

    if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(value);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      value = "";
      continue;
    }

    value += char;
  }

  row.push(value);
  if (row.some((cell) => cell.trim())) rows.push(row);

  return rows;
}

function detectDelimiter(text: string) {
  const headerLine = text.split(/\r?\n/, 1)[0] ?? "";
  const candidates = [",", ";", "\t"] as const;
  return candidates
    .map((delimiter) => ({
      delimiter,
      count: headerLine.split(delimiter).length - 1,
    }))
    .sort((left, right) => right.count - left.count)[0].delimiter;
}

export function normalizeHeader(header: string) {
  const compact = header
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");

  return headerAliases[compact] ?? compact;
}

// Pełna data z godziną (eksport Excela: „2026-05-17 10:00:00”, ISO z „T” i strefą).
// Goły `new Date("2026")` czy `new Date("May 17")` zależy od silnika JS i daje np.
// 1 stycznia zamiast błędu, więc nic poza tym wzorcem nie jest zgadywane.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function parseDateToSwiftSeconds(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  const dotted = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(trimmed);
  const date = iso
    ? utcDateOrNull(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    : dotted
      ? utcDateOrNull(Number(dotted[3]), Number(dotted[2]), Number(dotted[1]))
      : DATE_TIME.test(trimmed)
        ? new Date(trimmed)
        : null;

  if (!date || Number.isNaN(date.getTime())) return null;
  return (date.getTime() - APPLE_REFERENCE_DATE_UNIX_MS) / 1000;
}

function parseRequiredNumber(value: string) {
  return parseOptionalNumber(value);
}

function parseOptionalNumber(value: string) {
  const normalized = value
    .trim()
    .replace(/\s/g, "")
    .replace(/,(?=\d{1,6}$)/, ".");

  if (!normalized) return null;
  // `Number()` przyjmuje też „0x1A”, „0b11” i „Infinity” — w kolumnie kwoty to śmieci,
  // które nie mogą wejść jako liczba. Zostaje zwykły zapis dziesiętny (z wykładnikiem,
  // bo tak Excel eksportuje duże liczby).
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  if (Math.abs(parsed) > AMOUNT_MAGNITUDE_CAP) return null;
  return parsed;
}

function resolvePortfolio(value: string, references: ImportReferenceData) {
  const key = normalizeLookup(value);
  if (!key) return null;

  return (
    references.portfolios.find(
      (portfolio) =>
        normalizeLookup(portfolio.id) === key ||
        normalizeLookup(portfolio.name) === key,
    )?.id ?? null
  );
}

function resolveInstrument(value: string, references: ImportReferenceData) {
  const key = normalizeLookup(value);
  if (!key) return null;

  return (
    references.instruments.find(
      (instrument) =>
        normalizeLookup(instrument.id) === key ||
        normalizeLookup(instrument.symbol) === key ||
        normalizeLookup(instrument.name) === key,
    )?.id ?? null
  );
}

function normalizeLookup(value: string) {
  return value.trim().toLowerCase();
}

function isUuid(value: string) {
  return z.string().uuid().safeParse(value).success;
}
