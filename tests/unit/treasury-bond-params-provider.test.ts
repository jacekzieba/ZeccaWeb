import { describe, expect, it, vi } from "vitest";
import {
  bondCatalogueUrl,
  fetchTreasuryBondParams,
  decomposeBondCode,
  parseBondEmissionLetter,
} from "@/market-data/providers/treasury-bond-params";

// Representative emission-letter prose, copied from the live pages (verified
// 2026-07). Wrapped in tags so the HTML stripper is exercised too.
function letter(body: string): string {
  const code = /Seria:\s*([A-Z]{3}\d{4})/.exec(body)?.[1] ?? "";
  const rate = /Oprocentowanie:\s*([\s\S]*?)(?:Kapitalizacja|$)/.exec(body)?.[1] ?? body;
  return `<ul class="product-details__list"><li>Seria: ${code}</li><li>Oprocentowanie: ${rate}</li></ul>
    <div id="wczesniejsze-zakonczenie-oszczedzania"><div class="accordions__content-inner"><p>Opłata wynosi 2,00 zł od każdej obligacji.</p></div></div>`;
}

const EDO0736 = letter(
  "Seria: EDO0736 Oprocentowanie: 5,35% w pierwszym rocznym okresie odsetkowym, " +
    "w kolejnych rocznych okresach odsetkowych: marża 2,00% + inflacja " +
    "Kapitalizacja odsetek: roczna Wypłata odsetek: przy wykupie obligacji",
);

const TOS0729 = letter(
  "Seria: TOS0729 Oprocentowanie: 4,40%, stałe przez cały 3-letni okres oszczędzania " +
    "Kapitalizacja odsetek: roczna Wypłata odsetek: przy wykupie obligacji",
);

const ROR0727 = letter(
  "Seria: ROR0727 Oprocentowanie: 4,00% w skali roku, w pierwszym miesięcznym okresie " +
    "odsetkowym. W kolejnych miesięcznych okresach odsetkowych: stopa referencyjna NBP " +
    "Kapitalizacja odsetek: brak Wypłata odsetek: co miesiąc",
);

const COI0730 = letter(
  "Seria: COI0730 Oprocentowanie: 4,75%, w skali roku, w pierwszym rocznym okresie " +
    "odsetkowym. W kolejnych rocznych okresach odsetkowych: marża 1,50% + inflacja " +
    "Kapitalizacja odsetek: brak Wypłata odsetek: co roku",
);

describe("decomposeBondCode", () => {
  it("splits family and maturity", () => {
    expect(decomposeBondCode("ROD0338")).toEqual({ family: "ROD", maturityMonth: 3, maturityYear: 2038 });
  });
  it("rejects malformed or unknown families", () => {
    expect(decomposeBondCode("AAPL")).toBeNull();
    expect(decomposeBondCode("XXX0338")).toBeNull();
    expect(decomposeBondCode("EDO1338")).toBeNull();
  });
});

describe("bondCatalogueUrl", () => {
  it("builds the per-series emission letter link", () => {
    expect(bondCatalogueUrl("EDO0736")).toBe(
      "https://www.obligacjeskarbowe.pl/listy-emisyjne?id=edo0736",
    );
  });
  it("returns null for a non-retail code", () => {
    expect(bondCatalogueUrl("AAPL")).toBeNull();
  });
});

describe("parseBondEmissionLetter", () => {
  it("parses a CPI-indexed EDO (margin + inflation, annual cap, at maturity)", () => {
    const params = parseBondEmissionLetter(EDO0736, "EDO0736")!;
    expect(params).toMatchObject({
      firstPeriodRate: 5.35,
      subsequentBase: "inflacja",
      marginOverBase: 2,
      capitalization: "roczna",
      interestPayment: "przy wykupie",
      nominalValue: 100,
    });
    expect(params.issueDate!.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(params.maturityDate.toISOString()).toBe("2036-07-01T00:00:00.000Z");
  });

  it("parses a fixed-coupon TOS (whole rate carried as the subsequent margin)", () => {
    const params = parseBondEmissionLetter(TOS0729, "TOS0729")!;
    expect(params).toMatchObject({
      firstPeriodRate: 4.4,
      subsequentBase: "stałe",
      marginOverBase: 4.4,
      interestPayment: "przy wykupie",
    });
    expect(params.issueDate!.toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("parses a reference-rate ROR (monthly, no capitalisation)", () => {
    const params = parseBondEmissionLetter(ROR0727, "ROR0727")!;
    expect(params).toMatchObject({
      firstPeriodRate: 4,
      subsequentBase: "stopa referencyjna NBP",
      marginOverBase: 0,
      capitalization: "brak",
      interestPayment: "co miesiąc",
    });
  });

  it("parses a COI with annual payout and no capitalisation", () => {
    const params = parseBondEmissionLetter(COI0730, "COI0730")!;
    expect(params).toMatchObject({
      firstPeriodRate: 4.75,
      subsequentBase: "inflacja",
      marginOverBase: 1.5,
      capitalization: "brak",
      interestPayment: "co rok",
    });
  });

  it("returns null when the headline rate is absent", () => {
    expect(parseBondEmissionLetter(letter("Brak danych"), "EDO0736")).toBeNull();
  });
});

// Layout of the live offer pages since the 2026-12 site rebuild: a Next.js
// payload with an offer table and a fee accordion.
function offerPage(series: string, rate: string, fee: string): string {
  const table = `<table><tbody><tr><td colspan="2"><p><strong>&nbsp;Co warto wiedzieć?</strong></p></td></tr>
    <tr><td><p>&nbsp;Seria</p></td><td>&nbsp;${series}<br>&nbsp;<a href="/listy-emisyjne?id=${series.toLowerCase()}">Zobacz list emisyjny</a></td></tr>
    <tr><td><p>&nbsp;Oprocentowanie</p></td><td>&nbsp;${rate}</td></tr>
    <tr><td><p>&nbsp;Kapitalizacja odsetek:</p></td><td>&nbsp;roczna</td></tr></tbody></table>`;
  const structure_rendered = [
    { type: "layout100", children: [{ type: "wysiwyg", content: table }] },
    { type: "layout100", children: [{ type: "accordion", positions: [
      { type: "accordion_position", title: "Charakterystyka", content: "<p>Oprocentowanie wynosi 9,99%.</p>" },
      { type: "accordion_position", title: "Wcześniejsze zakończenie oszczędzania", content: fee },
    ] }] },
  ];
  const data = { props: { pageProps: { data: { page_structure: { structure_rendered } } } } };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
}

describe("parseBondEmissionLetter on the 2026-12 offer page", () => {
  const ROD1238 = offerPage(
    "ROD1238",
    "5,60% w pierwszym rocznym okresie odsetkowym, w kolejnych rocznych okresach odsetkowych: marża 2,50% + inflacja, z roczną kapitalizacją odsetek.",
    "<p>Dla emisji zakupionych do 31 sierpnia 2024 r. opłata wynosi 2,00 zł od każdej obligacji dwunastoletniej. Dla emisji zakupionych od 1 września 2024 r. opłata wynosi 3,00 zł od każdej obligacji dwunastoletniej.</p>",
  );

  it("parses ROD1238 with the fee that applies to its issue date", () => {
    const params = parseBondEmissionLetter(ROD1238, "ROD1238")!;
    expect(params).toMatchObject({
      firstPeriodRate: 5.6,
      subsequentBase: "inflacja",
      marginOverBase: 2.5,
      earlyRedemptionFee: 3,
    });
    expect(params.issueDate!.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(params.maturityDate.toISOString()).toBe("2038-12-01T00:00:00.000Z");
  });

  it("never takes the current offer's rates for another series of the family", () => {
    expect(parseBondEmissionLetter(ROD1238, "ROD1138")).toBeNull();
  });

  it("returns null when the page has no offer data", () => {
    expect(parseBondEmissionLetter("<html><body>404</body></html>", "ROD1238")).toBeNull();
  });
});

it("reads the exact archived MF row and rejects a different issue or duplicate", async () => {
  const coi = "<tr><td>COI0129<br>4-letnie</td><td>100 zł</td><td>Zmienne (stopa inflacji + 1,50%);<br>6,30% w pierwszym okresie odsetkowym</td></tr>";
  let html = coi + "<tr><td>TOS0825</td><td>100 zł</td><td>Stałe: 6,50% w skali roku</td></tr>";
  vi.stubGlobal("fetch", async (url: string) => new Response(url.startsWith("https://www.gov.pl/") ? html : "archiwum"));
  try {
    expect(await fetchTreasuryBondParams("COI0129")).toMatchObject({
      firstPeriodRate: 6.3, marginOverBase: 1.5, earlyRedemptionFee: 2,
      sourceURL: expect.stringContaining("w-styczniu-2025-roku"),
    });
    expect(await fetchTreasuryBondParams("TOS0825")).toMatchObject({ firstPeriodRate: 6.5, earlyRedemptionFee: 0.7 });
    expect(await fetchTreasuryBondParams("COI0229")).toBeNull();
    html = html.replace("6,50%", "105,99%");
    expect(await fetchTreasuryBondParams("TOS0825")).toBeNull();
    html += coi;
    expect(await fetchTreasuryBondParams("COI0129")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([404, 200])("reads the short July archive URL after a %i page without a table", async (status) => {
  const html = "<tr><td>ROR0727 roczne</td><td>100 zł</td><td>Zmienne (stopa referencyjna NBP + 0,00%); 4,00% w pierwszym okresie odsetkowym</td></tr>";
  vi.stubGlobal("fetch", async (url: string) => url.endsWith("-w-lipcu-2026") ? new Response(html) : new Response("<title>Portal Gov.pl</title>", { status }));
  try {
    expect(await fetchTreasuryBondParams("ROR0727")).toMatchObject({ firstPeriodRate: 4, marginOverBase: 0, earlyRedemptionFee: 0.5 });
  } finally {
    vi.unstubAllGlobals();
  }
});
