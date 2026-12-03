import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { AI_GENERATE_ENABLED } from "../src/components/room/featureSwitches";
import { harness, openConfigurator, richArrangement, seedWorkspace } from "./fixtures";
import { PHP_URL } from "./playwright.config";

/**
 * The quotation workflow in the running configurator (production build, real WordPress plugin on the
 * test stub, local mocked AI provider — no paid request): "Oferta" / "Zamówienie" buttons and titles, AI
 * photographs as the only customer-facing visualizations (no local rendering offered), one gallery entry
 * per photograph with its comparison reference kept internal, a quotation with and without photographs
 * (confirmation), the same quotation for download and e-mail, one inquiry in "Zapytania z
 * konfiguratora", and the ordering flow afterwards.
 *
 * Production state (commit 6dd9cdc): "Wygeneruj wizualizację 3D" (featureSwitches.AI_GENERATE_ENABLED) and
 * the footer "Zamówienie" (ORDER_ENABLED in RoomConfigurator.tsx) are switched off. Both are build-time
 * constants, so this build cannot turn them on. The first test covers what customers can reach in that
 * state. The tests of the switched-off flows keep all their assertions: they read the switches of the
 * build under test, are reported as skipped with SWITCHED_OFF while a switch is off, and run as they are
 * once it is on. The AI generation itself is also covered with the switch on in quoteUi.test.tsx.
 */

const SWITCHED_OFF = "switched off in production (commit 6dd9cdc): runs once the feature switch is on again";

/** Whether the footer "Zamówienie" is switched on in this build (read once the seeded furniture is shown). */
async function orderEnabled(page: Page): Promise<boolean> {
  await expect(page.locator("[data-module-card]").first()).toBeVisible();
  return page.getByRole("button", { name: "Zamówienie", exact: true }).isEnabled();
}

type Inquiry = { id: number; title: string; content: string; status: string; quote_id: string; delivery: string; visualizations: string };

const dialogTitle = (page: Page) => page.getByRole("dialog").getByRole("heading", { level: 2 });
const thumbs = (page: Page) => page.getByRole("button", { name: /^Pokaż wizualizację \d$/ });

/** Number of image XObjects in a PDF (one per gallery image). */
const pdfImages = (pdf: string) => pdf.match(/\/Subtype \/Image/g)?.length ?? 0;

/** "Wygeneruj wizualizację 3D" for one camera (mocked provider), then "Akceptuj do oferty". */
async function generateAndAccept(page: Page, camera: string, expected: number) {
  await page.getByLabel("Ujęcie zdjęcia AI").selectOption(camera);
  await page.getByRole("button", { name: "Wygeneruj wizualizację 3D" }).click();
  await expect(thumbs(page)).toHaveCount(expected, { timeout: 300_000 });
  await expect(page.locator("[data-gallery-progress]")).toHaveCount(0, { timeout: 300_000 });
  await page.getByRole("button", { name: "Akceptuj do oferty" }).click();
}

test("current production state: AI generation and the footer Zamówienie are off; quotation without photographs, e-mail, inquiry and ordering still work", async ({ browser }) => {
  test.setTimeout(600_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const generationRequests: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/visualizations/generate") generationRequests.push(r.url());
  });
  await seedWorkspace(page, richArrangement(5400));
  await openConfigurator(page);
  await expect(page.locator("[data-module-card]")).toHaveCount(2);

  // The footer "Zamówienie" is switched off although furniture is placed; "Oferta" works.
  await expect(page.getByRole("button", { name: "Zamówienie", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Oferta", exact: true }).click();
  await expect(dialogTitle(page)).toHaveText("Oferta");
  await expect(page.getByRole("tab", { name: "Oferta" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-quote-gallery]")).toBeVisible();
  await expect(page.locator("[data-ai-status]")).toHaveAttribute("data-ai-status", "mock");

  // "Wygeneruj wizualizację 3D" is shown with its plan but switched off: no request, nothing in the ledger.
  const ledgerBefore = (await harness<LedgerRow[]>("ai-ledger")).length;
  const generate = page.getByRole("button", { name: "Wygeneruj wizualizację 3D" });
  await expect(generate).toBeVisible();
  expect(Number(await generate.getAttribute("data-count"))).toBeGreaterThanOrEqual(1);
  await expect(generate).toBeDisabled();
  await generate.click({ force: true }); // a disabled button ignores the click
  await expect(page.locator("[data-gallery-progress]")).toHaveCount(0);
  await expect(thumbs(page)).toHaveCount(0);
  await expect(page.getByText("Galeria jest pusta. Wybierz opcje i kliknij „Wygeneruj wizualizację 3D”.")).toBeVisible();
  expect(await harness<LedgerRow[]>("ai-ledger")).toHaveLength(ledgerBefore);

  // Ordering stays reachable from the dialog: "Cały układ" shows the order tab with both pieces.
  await page.getByRole("tab", { name: /Cały układ/ }).click();
  await expect(dialogTitle(page)).toHaveText("Zamówienie");
  await expect(page.getByRole("article")).toHaveCount(2);
  await page.getByRole("tab", { name: "Oferta" }).click();
  await expect(dialogTitle(page)).toHaveText("Oferta");

  // A quotation without photographs: asked first; going back stores nothing.
  const panel = page.locator("[data-quote-panel]");
  const quotesBefore = (await harness<{ id: string }[]>("quotes")).length;
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Oferta bez wizualizacji" });
  await expect(confirm).toContainText("Czy na pewno chcesz zapisać ofertę bez wizualizacji mebli?");
  await confirm.getByRole("button", { name: "Wróć do wizualizacji" }).click();
  await expect(confirm).toHaveCount(0);
  expect(await harness<unknown[]>("quotes")).toHaveLength(quotesBefore);

  // Continuing: a clean one-page PDF without any image, registered as an inquiry that says so.
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  await confirm.getByRole("button", { name: "Zapisz bez wizualizacji" }).click();
  const pdf = readFileSync((await (await download).path())!);
  await expect(panel.locator("[role=status]").last()).toContainText(/Oferta OF-\d{8}-[A-Z2-9]{6} została zapisana jako PDF\./, { timeout: 120_000 });
  expect(pdfImages(pdf.toString("latin1"))).toBe(0);
  expect(pdf.toString("latin1").match(/\/Type \/Page\b/g)).toHaveLength(1);
  const quotes = await harness<{ id: string; number: string }[]>("quotes");
  expect(quotes).toHaveLength(quotesBefore + 1);
  const quote = quotes.find((q) => pdf.toString("latin1").includes(q.number))!;
  expect(quote).toBeTruthy();

  // E-mail (concept), also confirmed: the same quotation, no new reservation, the stored PDF byte-identical.
  await panel.getByRole("button", { name: "Wyślij ofertę e-mailem" }).click();
  await panel.getByLabel("Adres e-mail odbiorcy").fill("klient@example.pl");
  await panel.getByRole("button", { name: "Wyślij", exact: true }).click();
  await confirm.getByRole("button", { name: "Zapisz bez wizualizacji" }).click();
  await expect(panel).toContainText(`Oferta ${quote.number} została zarejestrowana do wysyłki na adres klient@example.pl`);
  expect(await harness<unknown[]>("quotes")).toHaveLength(quotesBefore + 1);
  const stored = await page.request.get(`/api/quotes/${quote.id}/pdf`);
  expect(Buffer.compare(await stored.body(), pdf)).toBe(0);

  // One inquiry in "Zapytania z konfiguratora", without visualizations.
  const inquiries = (await harness<Inquiry[]>("inquiries")).filter((i) => i.quote_id === quote.id);
  expect(inquiries).toHaveLength(1);
  expect(inquiries[0].status).toBe("private");
  expect(inquiries[0].content).toContain("Wizualizacje: brak (oferta bez wizualizacji)");

  // Ordering from the dialog's order tab: cart hand-off linked to this quotation.
  await page.getByRole("tab", { name: /Cały układ/ }).click();
  await expect(dialogTitle(page)).toHaveText("Zamówienie");
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Przejdź do koszyka" }).click();
  await page.waitForURL(`${PHP_URL}/?harness=cart`);
  const cart = JSON.parse((await page.locator("body").textContent())!) as { lines: Record<string, { product_id: number }>; quote_id: string; has_arrangement: boolean };
  expect(Object.values(cart.lines).map((l) => l.product_id)).toEqual(expect.arrayContaining([401, 402, 403, 134, 166]));
  expect(cart.has_arrangement).toBe(true);
  expect(cart.quote_id).toBe(quote.id);
  expect(generationRequests).toEqual([]);
  await context.close();
});

test("quotation: Oferta button, titles, optional AI photographs, PDF with and without them, download and e-mail, one inquiry, ordering", async ({ browser }) => {
  test.setTimeout(900_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  await seedWorkspace(page, richArrangement(5400));
  await openConfigurator(page);
  test.skip(!AI_GENERATE_ENABLED || !(await orderEnabled(page)), SWITCHED_OFF);

  // No local photographic rendering for customers.
  await expect(page.getByRole("button", { name: "Renderuj obraz" })).toHaveCount(0);

  // "Oferta" opens the dialog on the quotation tab, titled "Oferta"; the title follows the tab.
  await page.getByRole("button", { name: "Oferta", exact: true }).click();
  await expect(dialogTitle(page)).toHaveText("Oferta");
  await expect(page.getByRole("tab", { name: "Oferta" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-quote-gallery]")).toBeVisible();
  await expect(page.getByText("Liczba wizualizacji 3D")).toHaveCount(0);
  await expect(page.locator("[data-ai-status]")).toHaveAttribute("data-ai-status", "mock");
  await expect(page.getByRole("button", { name: "Dodaj wizualizację" })).toHaveCount(0);
  await expect(page.getByText("Galeria jest pusta. Wybierz opcje i kliknij „Wygeneruj wizualizację 3D”.")).toBeVisible();
  await page.getByRole("tab", { name: /Cały układ/ }).click();
  await expect(dialogTitle(page)).toHaveText("Zamówienie");
  await page.getByRole("dialog").getByRole("button", { name: "Zamknij" }).click();

  // "Zamówienie" opens the same dialog on the ordering tab.
  await page.getByRole("button", { name: "Zamówienie", exact: true }).click();
  await expect(dialogTitle(page)).toHaveText("Zamówienie");
  await expect(page.getByRole("tab", { name: /Cały układ/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("article")).toHaveCount(2);
  await page.getByRole("tab", { name: "Oferta" }).click();
  await expect(dialogTitle(page)).toHaveText("Oferta");

  // A quotation without photographs: asked first; going back stores nothing and shows the visualizations.
  const panel = page.locator("[data-quote-panel]");
  const quotesBefore = (await harness<{ id: string }[]>("quotes")).length;
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Oferta bez wizualizacji" });
  await expect(confirm).toContainText("Czy na pewno chcesz zapisać ofertę bez wizualizacji mebli?");
  await confirm.getByRole("button", { name: "Wróć do wizualizacji" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.locator("[data-generate-ai]")).toBeFocused();
  expect(await harness<unknown[]>("quotes")).toHaveLength(quotesBefore);
  // Continuing: a clean PDF without any image, registered as an inquiry that says so.
  const plainDownload = page.waitForEvent("download", { timeout: 120_000 });
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  await confirm.getByRole("button", { name: "Zapisz bez wizualizacji" }).click();
  const plainPdf = readFileSync((await (await plainDownload).path())!);
  await expect(panel.locator("[role=status]").last()).toContainText(/Oferta OF-\d{8}-[A-Z2-9]{6} została zapisana jako PDF\./, { timeout: 120_000 });
  expect(pdfImages(plainPdf.toString("latin1"))).toBe(0);
  expect(plainPdf.toString("latin1").match(/\/Type \/Page\b/g)).toHaveLength(1); // no blank page
  const plainQuote = (await harness<{ id: string; number: string }[]>("quotes")).find((q) => plainPdf.toString("latin1").includes(q.number))!;
  const plainInquiry = (await harness<Inquiry[]>("inquiries")).find((i) => i.quote_id === plainQuote.id)!;
  expect(plainInquiry.content).toContain("Wizualizacje: brak (oferta bez wizualizacji)");
  expect(await page.getByRole("alertdialog").count()).toBe(0);

  // Context options for the AI; the price of the arrangement does not move.
  await page.getByLabel("Pora dnia").selectOption("evening");
  await page.getByLabel("Dodatkowe instrukcje").fill("rośliny przy oknie");

  // Two AI photographs, one at a time, none replacing another; each is exactly one gallery entry.
  await generateAndAccept(page, "front", 1);
  await generateAndAccept(page, "front-left", 2);
  const preview = page.locator("[data-gallery-preview] [data-gallery-compare] > button img");
  const sources = await page.locator("[data-gallery-thumbnails] img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).src));
  expect(new Set(sources).size).toBe(2);
  await expect(preview).toHaveAttribute("src", sources[1]); // the newest is shown
  // Its reference is in the comparison only.
  await page.locator("[data-gallery-compare]").getByRole("button", { name: "Konfiguracja (wzorzec)" }).click();
  await expect(preview).not.toHaveAttribute("src", sources[1]);
  expect(sources).not.toContain(await preview.getAttribute("src"));
  await page.locator("[data-gallery-compare]").getByRole("button", { name: "Zdjęcie AI" }).click();
  await thumbs(page).first().click();
  await expect(preview).toHaveAttribute("src", sources[0]);
  await expect(page.locator("[data-quote-gallery]")).toContainText("Wizualizacja 1 z 2");

  // The gallery stays when switching tabs and when the dialog is closed and reopened.
  await page.getByRole("tab", { name: /Cały układ/ }).click();
  await page.getByRole("tab", { name: "Oferta" }).click();
  await expect(thumbs(page)).toHaveCount(2);
  await page.getByRole("dialog").getByRole("button", { name: "Zamknij" }).click();
  await page.getByRole("button", { name: "Oferta", exact: true }).click();
  await expect(thumbs(page)).toHaveCount(2);
  expect(await page.locator("[data-gallery-thumbnails] img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).src))).toEqual(sources);

  // Download: the PDF holds exactly the two accepted photographs (no reference, no confirmation asked).
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  const pdfFile = await (await download).path();
  await expect(panel.locator("[role=status]").last()).toContainText(/Oferta OF-\d{8}-[A-Z2-9]{6} została zapisana jako PDF\./, { timeout: 120_000 });
  expect(await page.getByRole("alertdialog").count()).toBe(0);
  const pdf = readFileSync(pdfFile!);
  // The local mock provider returns the same placeholder bytes for every photograph, which jsPDF embeds
  // once; that both are placed and stored is checked on the inquiry's gallery references below.
  expect(pdfImages(pdf.toString("latin1"))).toBe(1);
  const quotes = await harness<{ id: string; number: string }[]>("quotes");
  expect(quotes).toHaveLength(quotesBefore + 2);
  const quote = quotes.find((q) => pdf.toString("latin1").includes(q.number))!;

  // E-mail (concept): the same quotation — no new reservation, the stored PDF is byte-identical.
  await panel.getByRole("button", { name: "Wyślij ofertę e-mailem" }).click();
  await panel.getByLabel("Adres e-mail odbiorcy").fill("klient@example.pl");
  await panel.getByRole("button", { name: "Wyślij", exact: true }).click();
  await expect(panel).toContainText(`Oferta ${quote.number} została zarejestrowana do wysyłki na adres klient@example.pl`);
  expect(await harness<unknown[]>("quotes")).toHaveLength(quotesBefore + 2);
  const stored = await page.request.get(`/api/quotes/${quote.id}/pdf`);
  expect(Buffer.compare(await stored.body(), pdf)).toBe(0);
  expect((await harness<{ recipient: string }[]>("mail")).some((m) => m.recipient === "klient@example.pl")).toBe(false);

  // One record in "Zapytania z konfiguratora", delivery "both", with the two AI photographs.
  const inquiries = (await harness<Inquiry[]>("inquiries")).filter((i) => i.quote_id === quote.id);
  expect(inquiries).toHaveLength(1);
  const [inquiry] = inquiries;
  expect(inquiry.status).toBe("private");
  expect(inquiry.delivery).toBe("both");
  const vis = JSON.parse(inquiry.visualizations) as { pdf: string; gallery: { file: string; source: string; gallery_id: string }[] };
  expect(vis.pdf).toBe("quote.pdf");
  expect(vis.gallery.map((g) => [g.file, g.source])).toEqual([
    ["render-1.png", "ai"],
    ["render-2.png", "ai"],
  ]);
  expect(vis.gallery.every((g) => /^[0-9a-f-]{36}$/.test(g.gallery_id))).toBe(true);
  expect(inquiry.content).toContain(`Wizualizacja 2 (wygenerowana przez AI – mock-local): uploads/multi3d-quotes/${quote.id}/render-2.png`);
  expect(inquiry.content).not.toContain("rendering z konfiguratora");

  // Ordering still works: live price in the order tab, cart hand-off linked to this quotation.
  await page.getByRole("tab", { name: /Cały układ/ }).click();
  await expect(dialogTitle(page)).toHaveText("Zamówienie");
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Przejdź do koszyka" }).click();
  await page.waitForURL(`${PHP_URL}/?harness=cart`);
  const cart = JSON.parse((await page.locator("body").textContent())!) as { lines: Record<string, { product_id: number }>; quote_id: string; has_arrangement: boolean };
  // WooCommerce cart lines are keyed by line id: the cabinet's components and the bed with its mattress.
  expect(Object.values(cart.lines).map((l) => l.product_id)).toEqual(expect.arrayContaining([401, 402, 403, 134, 166]));
  expect(cart.has_arrangement).toBe(true);
  expect(cart.quote_id).toBe(quote.id);
  await context.close();
});

type LedgerRow = { id: string; status: string; model: string; preset: string; quality: string; size: string; prompt_version: string; reserved_micro: number; cost_micro: number | null; cost_basis: string | null; result_hash: string | null };

test("AI photograph from the configuration data with the mocked provider: estimate, animation, review, acceptance, PDF and ledger", async ({ browser }) => {
  test.skip(!AI_GENERATE_ENABLED, SWITCHED_OFF);
  test.setTimeout(900_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  await seedWorkspace(page, richArrangement(5600));
  await openConfigurator(page);
  await page.getByRole("button", { name: "Oferta", exact: true }).click();
  await expect(page.locator("[data-ai-status]")).toHaveAttribute("data-ai-status", "mock");
  await expect(page.getByText(/Ekonomiczna|Standardowa|Szczegółowa/)).toHaveCount(0); // no quality choice
  const ledgerBefore = (await harness<LedgerRow[]>("ai-ledger")).length;

  // The estimate of the planned photographs (server side, from the assembled prompt): nothing generated yet.
  const generate = page.getByRole("button", { name: "Wygeneruj wizualizację 3D" });
  await expect(generate).toBeEnabled();
  const count = Number(await generate.getAttribute("data-count"));
  expect(count).toBeGreaterThanOrEqual(1);
  await expect(page.locator("[data-estimate-cost]")).toHaveText(/^\$0\.\d{5}$/);
  expect(await harness<LedgerRow[]>("ai-ledger")).toHaveLength(ledgerBefore);

  // Generation from the data (nothing uploaded): the animation with real stages, then one entry per photograph.
  const started = Date.now();
  await generate.click();
  const progress = page.locator("[data-gallery-progress]");
  await expect(progress).toHaveAttribute("data-phase", /preparing|generating|validating/);
  await expect(progress.getByRole("status")).toHaveText(/^(Przygotowywanie konfiguracji|Generowanie wizualizacji|Sprawdzanie wizualizacji)…( \(\d\/\d\))? · \d+ s$/);
  await expect(generate).toBeDisabled(); // no duplicate request while running
  await expect(thumbs(page)).toHaveCount(count, { timeout: 300_000 });
  await expect(progress).toHaveCount(0, { timeout: 300_000 });
  await expect(page.locator("[data-gallery-skeleton]")).toHaveCount(0);
  const compare = page.locator("[data-gallery-compare]");
  await compare.getByRole("button", { name: "Konfiguracja (wzorzec)" }).click();
  await expect(compare.getByRole("img", { name: "Konfiguracja (wzorzec)" })).toBeVisible();
  await compare.getByRole("button", { name: "Zdjęcie AI" }).click();
  const elapsedMs = Date.now() - started;
  const ledger = (await harness<LedgerRow[]>("ai-ledger")).slice(ledgerBefore);
  expect(ledger).toHaveLength(count);
  for (const row of ledger) {
    expect(row).toMatchObject({ status: "completed", model: "mock-local", preset: "detail", quality: "high", size: "2048x1152", cost_basis: "detailed" });
    expect(row.prompt_version).toMatch(/^p1-[0-9a-f]{16}$/);
    expect(row.result_hash).toMatch(/^[0-9a-f]{64}$/);
  }
  console.log(`[measured, mocked provider] ${count} AI generation(s) round trip in the running configurator: ${elapsedMs} ms`);

  // Generating again with the same configuration reuses the recorded result (no new ledger entry).
  await generate.click();
  await expect(progress).toHaveCount(0, { timeout: 300_000 });
  expect(await harness<LedgerRow[]>("ai-ledger")).toHaveLength(ledgerBefore + count);

  // Review: zoom, acceptance; a pending photograph cannot be quoted.
  await expect(page.locator("[data-review]")).toBeVisible();
  await page.locator("[data-gallery-compare]").getByRole("button", { name: "Powiększ" }).first().click();
  await expect(page.locator("[data-gallery-zoom]")).toBeVisible();
  await page.locator("[data-gallery-zoom]").getByRole("button", { name: "Zamknij" }).click();
  await page.getByRole("button", { name: "Akceptuj do oferty" }).click();
  const included = await page.locator("[data-gallery-thumbnails]").getByText("W ofercie").count();
  expect(included).toBe(1);

  // PDF: exactly the accepted photograph; the inquiry names it as AI-generated, with its receipt verified.
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.getByRole("button", { name: "Zapisz PDF na komputerze" }).click();
  const pdf = readFileSync((await (await download).path())!).toString("latin1");
  expect(pdfImages(pdf)).toBe(1);
  const quotes = await harness<{ id: string; number: string }[]>("quotes");
  const quote = quotes.find((q) => pdf.includes(q.number))!;
  const inquiry = (await harness<Inquiry[]>("inquiries")).find((i) => i.quote_id === quote.id)!;
  expect(inquiry.content).toContain("(wygenerowana przez AI – mock-local)");
  expect((await harness<LedgerRow[]>("ai-ledger")).slice(ledgerBefore)).toHaveLength(count); // no generation while quoting
  await context.close();
});

/** Holds the (mocked) generation response until `release()`, so the running state can be inspected. */
async function holdGeneration(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/visualizations/generate", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  return () => release();
}

/** The shimmer of a skeleton element: its ::after animation as the browser computes it. */
const shimmer = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const after = getComputedStyle(el, "::after");
    return { name: after.animationName, display: after.display, duration: after.animationDuration };
  });

test("generation animation in a real browser: stages, elapsed time, shimmer, existing images; reduced motion", async ({ browser }) => {
  test.skip(!AI_GENERATE_ENABLED, SWITCHED_OFF);
  test.setTimeout(600_000);
  const shots = process.env.MULTI3D_E2E_SHOTS;
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    const context = await browser.newContext({ reducedMotion });
    const page = await context.newPage();
    await seedWorkspace(page, richArrangement(5400));
    await openConfigurator(page);
    await page.getByRole("button", { name: "Oferta", exact: true }).click();
    await page.getByLabel("Ujęcie zdjęcia AI").selectOption("front");
    const release = await holdGeneration(page);
    const generate = page.getByRole("button", { name: "Wygeneruj wizualizację 3D" });
    await generate.click();

    // Empty gallery: the skeleton takes the preview's place; the real stage and the elapsed time count up.
    const progress = page.locator("[data-gallery-progress]");
    await expect(progress).toHaveAttribute("data-phase", "generating");
    await expect(page.locator("[data-gallery-preview] [data-gallery-skeleton]")).toBeVisible();
    await expect(page.getByText("Galeria jest pusta.", { exact: false })).toHaveCount(0);
    await expect(progress.getByRole("status")).toHaveText(/^Generowanie wizualizacji… · [2-9] s$/, { timeout: 15_000 });
    await expect(progress).not.toContainText("%");
    await expect(generate).toBeDisabled();
    const animation = await shimmer(page, "[data-gallery-preview] [data-gallery-skeleton]");
    if (reducedMotion === "reduce") expect(animation).toMatchObject({ name: "none", display: "none" });
    else expect(animation).toMatchObject({ name: "m3d-shimmer", duration: "1.6s" });
    if (shots) await page.locator("[data-quote-gallery]").screenshot({ path: `${shots}/animation-empty-${reducedMotion}.png` });

    release();
    await expect(progress).toHaveCount(0, { timeout: 300_000 });
    await expect(page.locator("[data-gallery-skeleton]")).toHaveCount(0);
    await expect(thumbs(page)).toHaveCount(1);

    // With a photograph in the gallery it stays visible and selectable; the skeleton is an extra tile.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const releaseSecond = await holdGeneration(page);
    await page.getByLabel("Ujęcie zdjęcia AI").selectOption("front-left");
    await generate.click();
    await expect(progress).toHaveAttribute("data-phase", "generating");
    await expect(page.locator("[data-gallery-preview] [data-gallery-compare] img").first()).toBeVisible();
    await expect(page.locator("[data-gallery-thumbnails] [data-gallery-skeleton]")).toBeVisible();
    await thumbs(page).first().click();
    await expect(thumbs(page).first()).toHaveAttribute("aria-pressed", "true");
    const tile = await shimmer(page, "[data-gallery-thumbnails] [data-gallery-skeleton]");
    expect(tile.name).toBe(reducedMotion === "reduce" ? "none" : "m3d-shimmer");
    if (shots) await page.locator("[data-quote-gallery]").screenshot({ path: `${shots}/animation-with-images-${reducedMotion}.png` });
    releaseSecond();
    await expect(progress).toHaveCount(0, { timeout: 300_000 });
    await expect(thumbs(page)).toHaveCount(2);
    await context.close();
  }
});
