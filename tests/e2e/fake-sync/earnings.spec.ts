import { expect, test } from "@playwright/test";
import { chooseOption } from "../support/select";

test("shows macOS-style income records and supports fake-sync CRUD", async ({ page }) => {
  await page.goto("/earnings");

  const main = page.getByRole("main");
  await expect(page).toHaveURL(/\/earnings$/);
  await expect(main.getByText("UoP, B2B i obciążenia miesięczne zsynchronizowane z macOS")).toBeVisible();
  await expect(main.getByText("Wynagrodzenie · fake sync")).toBeVisible();
  await expect(main.getByText("Faktura miesięczna · fake sync")).toBeVisible();
  await expect(main.getByText("ZUS · fake sync")).toBeVisible();

  await main.getByRole("button", { name: "Obciążenia" }).click();
  await expect(main.getByText("ZUS · fake sync")).toBeVisible();
  await expect(main.getByText("Wynagrodzenie · fake sync")).toBeHidden();
  await main.getByRole("button", { name: "Wszystko" }).click();

  await main.getByRole("button", { name: "Dodaj wynagrodzenie" }).click();
  // Scope to the modal dialog — the month-pagination buttons in the chart
  // behind it ("Pokaż nowsze/starsze miesiące") also match "Miesiąc".
  const addDialog = page.getByRole("dialog", { name: "Nowy wpis zarobku" });
  await expect(addDialog).toBeVisible();
  await addDialog.getByLabel("Rok").fill("2026");
  await chooseOption(addDialog.getByRole("combobox", { name: "Miesiąc" }), /czerwiec/i);
  await addDialog.getByLabel("Dochód").fill("12345");
  await addDialog.getByPlaceholder("np. Wynagrodzenie, Faktura miesięczna").fill("E2E Salary");
  await addDialog.getByRole("button", { name: "Zapisz" }).click();

  await expect(main.getByText("Zarobek zapisany lokalnie w fake sync.")).toBeVisible();
  await expect(main.getByText("E2E Salary")).toBeVisible();

  await main.getByLabel("Edytuj").first().click();
  const editDialog = page.getByRole("dialog", { name: "Edycja zarobku" });
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByLabel("Kwota w PLN", { exact: true })).toHaveCount(0);
  const amount = editDialog.getByRole("textbox", { name: "Dochód (PLN)", exact: true });
  await expect(amount).toHaveValue("12345");
  await amount.fill("13579,25");
  await editDialog.getByPlaceholder("np. Wynagrodzenie, Faktura miesięczna").fill("E2E Salary edited");
  await editDialog.getByRole("button", { name: "Zapisz" }).click();

  await expect(main.getByText("E2E Salary edited")).toBeVisible();
  await expect(main.getByText("E2E Salary", { exact: true })).toBeHidden();
  await expect(main.getByText(/\+13\s?579 zł/)).toBeVisible();
  await main.getByLabel("Edytuj").first().click();
  await expect(amount).toHaveValue("13579.25");
  await editDialog.getByRole("button", { name: "Anuluj" }).click();

  await main.getByLabel("Usuń").first().click();
  await expect(main.getByText("Wpis usunięty lokalnie w fake sync.")).toBeVisible();
  await expect(main.getByText("E2E Salary edited")).toBeHidden();

  const csv = [
    "period,kind,type,amount,currency,fx_rate_to_pln,amount_pln,source",
    "2025-01,earning,employment,9100,PLN,1,9100,E2E Import Salary",
    "2025-01,burden,zus,1200,PLN,1,1200,E2E Import ZUS",
  ].join("\n");
  await main.getByRole("button", { name: "Importuj CSV/XLSX" }).click();
  let importDialog = page.getByRole("dialog", { name: "Import zarobków" });
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: "earnings.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await expect(importDialog.getByLabel("Nowe: 2")).toBeVisible();
  await expect(importDialog.getByLabel("Błędy: 0")).toBeVisible();
  await importDialog.getByRole("button", { name: "Importuj 2 wpisów" }).click();

  await expect(main.getByText("Zaimportowano 2 wpisów lokalnie w fake sync.")).toBeVisible();
  await expect(main.getByText("E2E Import Salary")).toBeVisible();
  await expect(main.getByText("E2E Import ZUS")).toBeVisible();

  await main.getByRole("button", { name: "Importuj CSV/XLSX" }).click();
  importDialog = page.getByRole("dialog", { name: "Import zarobków" });
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: "earnings.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await expect(importDialog.getByLabel("Bez zmian: 2")).toBeVisible();
  await expect(importDialog.getByRole("button", { name: "Importuj 0 wpisów" })).toBeDisabled();
});

test("keeps separate earnings with the same month, type and source", async ({ page }) => {
  await page.goto("/earnings");

  const main = page.getByRole("main");
  await expect(page).toHaveURL(/\/earnings$/);

  for (const amount of ["11111", "22222"]) {
    await main.getByRole("button", { name: "Dodaj wynagrodzenie" }).click();
    const dialog = page.getByRole("dialog", { name: "Nowy wpis zarobku" });
    await chooseOption(dialog.getByRole("combobox", { name: "Typ" }), /działalno|business|firm/i);
    await dialog.getByLabel("Rok").fill("2026");
    await chooseOption(dialog.getByRole("combobox", { name: "Miesiąc" }), /marzec/i);
    await dialog.getByLabel("Przychód").fill(amount);
    await dialog
      .getByPlaceholder("np. Wynagrodzenie, Faktura miesięczna")
      .fill("Elektryka");
    await dialog.getByRole("button", { name: "Zapisz" }).click();
    await expect(dialog).toBeHidden();
  }

  await main
    .getByPlaceholder("Szukaj po źródle, notatce, kategorii...")
    .fill("Elektryka");
  await expect(main.getByText("2 rekordów")).toBeVisible();
  await expect(main.getByText("Elektryka", { exact: true })).toHaveCount(2);
});
