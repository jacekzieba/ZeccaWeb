import { warsawCalendarDay } from "@/lib/calendar-date";

export type ListedBondParamsInput = {
  issueDate: Date;
  maturityDate: Date;
  nominalValue: number;
  rateType: "fixed" | "floating";
  couponRate: number;
  currentReferenceRate: number;
  marginOverBase: number;
  couponFrequency: "zero" | "annual" | "semiAnnual" | "quarterly" | "monthly";
  couponDates: Date[];
  dayCount: "actual365" | "actualActual" | "thirty360";
  priceQuoteMode: "percentOfNominal" | "unitPrice";
};

const DAY = 86_400_000;
const civil = (date: Date) => warsawCalendarDay(date);
const days = (from: Date, to: Date) => (civil(to).getTime() - civil(from).getTime()) / DAY;

export function listedBondYearFraction(from: Date, to: Date, convention: ListedBondParamsInput["dayCount"]): number {
  if (to <= from) return 0;
  if (convention === "actual365") return days(from, to) / 365;
  if (convention === "thirty360") {
    const a = civil(from), b = civil(to);
    const d1 = Math.min(a.getUTCDate(), 30);
    const d2 = Math.min(b.getUTCDate(), 30);
    return ((b.getUTCFullYear() - a.getUTCFullYear()) * 360 +
      (b.getUTCMonth() - a.getUTCMonth()) * 30 + d2 - d1) / 360;
  }
  let start = civil(from), total = 0;
  const end = civil(to);
  while (start < end) {
    const nextYear = new Date(Date.UTC(start.getUTCFullYear() + 1, 0, 1));
    const stop = end < nextYear ? end : nextYear;
    const yearStart = new Date(Date.UTC(start.getUTCFullYear(), 0, 1));
    total += (stop.getTime() - start.getTime()) / (nextYear.getTime() - yearStart.getTime());
    start = stop;
  }
  return total;
}

export function listedBondCouponSchedule(params: ListedBondParamsInput): Date[] {
  if (params.couponDates.length) return params.couponDates.filter((d) => d > params.issueDate && d <= params.maturityDate).sort((a, b) => +a - +b);
  const months = { zero: 0, annual: 12, semiAnnual: 6, quarterly: 3, monthly: 1 }[params.couponFrequency];
  if (!months) return [civil(params.maturityDate)];
  const dates: Date[] = [];
  let cursor = civil(params.maturityDate);
  while (cursor > civil(params.issueDate)) {
    dates.push(cursor);
    const first = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() - months, 1));
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    cursor = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(cursor.getUTCDate(), last)));
  }
  return dates.reverse();
}

/** Synced native prices are already dirty unit prices. Only an explicitly
 * marked clean quote crosses this conversion; manual/unit valuations stay intact. */
export function dirtyListedBondPrice(params: ListedBondParamsInput, cleanQuote: number, asOf: Date): number {
  const clean = params.priceQuoteMode === "percentOfNominal" ? params.nominalValue * cleanQuote / 100 : cleanQuote;
  if (params.couponFrequency === "zero") return clean;
  const date = civil(new Date(Math.min(Math.max(+asOf, +params.issueDate), +params.maturityDate)));
  const schedule = listedBondCouponSchedule(params);
  const next = schedule.find((d) => d > date) ?? schedule.at(-1);
  if (!next) return clean;
  const previous = schedule.filter((d) => d <= date).at(-1) ?? civil(params.issueDate);
  const annualRate = params.rateType === "fixed" ? params.couponRate : params.currentReferenceRate + params.marginOverBase;
  const fraction = Math.min(listedBondYearFraction(previous, date, params.dayCount), listedBondYearFraction(previous, next, params.dayCount));
  return clean + params.nominalValue * annualRate / 100 * Math.max(0, fraction);
}
