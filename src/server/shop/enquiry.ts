import "server-only";
import type { ArrangementEvaluation, EvaluatedLine } from "@/domain/commerce/availability";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import type { OrderPayload } from "@/domain/commerce/order";
import type { QuoteDocument } from "@/domain/commerce/quote";
import { isValidEmail } from "@/domain/shared/email";
import { getFurnitureType } from "@/domain/modules/registry";
import { pl } from "@/i18n/messages/pl";

/**
 * The sales enquiry ("Przekaż do działu sprzedaży"): the complete arrangement that could not be bought
 * now, with every module's product identity, selected options, required component quantities, current
 * prices and the exact availability problems, for the sales department to confirm and follow up.
 * Stored by the WordPress plugin as an inquiry record (no e-mail is sent); this module validates the contact
 * data and writes the message text (Polish: the shop's working language).
 */
export interface EnquiryContact {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly message: string;
}

const clean = (v: unknown, max: number) =>
  typeof v === "string"
    ? v
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
        .trim()
        .slice(0, max)
    : "";

export function parseContact(data: unknown): EnquiryContact | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  const contact = {
    name: clean(d.name, 120).replace(/\s+/g, " "),
    email: clean(d.email, 200),
    phone: clean(d.phone, 40),
    message: clean(d.message, 2000),
  };
  if (contact.name.length < 2 || !isValidEmail(contact.email)) return null;
  if (contact.phone && !/^[0-9 +()./-]{5,40}$/.test(contact.phone)) return null;
  return contact;
}

const money = (minor: number | null, currency: string) =>
  minor === null ? "brak ceny" : new Intl.NumberFormat("pl-PL", { style: "currency", currency }).format(minor / 100);

function lineStatus(line: EvaluatedLine): string {
  switch (line.issue) {
    case "not_found":
      return "BRAK W SKLEPIE (SKU nie istnieje)";
    case "not_for_sale":
      return "NIEDOSTĘPNY (produkt nieopublikowany)";
    case "no_price":
      return "BRAK CENY";
    case "not_purchasable":
      return "NIE MOŻNA KUPIĆ";
    case "out_of_stock":
      return "BRAK NA MAGAZYNIE";
    case "insufficient_stock":
      return `NIEWYSTARCZAJĄCY STAN: potrzeba łącznie ${line.requiredTotal}, dostępne ${line.stockQuantity}`;
    case "lookup_failed":
      return "NIE MOŻNA POTWIERDZIĆ DOSTĘPNOŚCI";
  }
  if (line.availability === "backorder") return line.stockQuantity !== undefined ? `NA ZAMÓWIENIE (dostępne ${line.stockQuantity}, potrzeba ${line.requiredTotal})` : "NA ZAMÓWIENIE";
  return "dostępny";
}

export const plText = (key: string) => (pl as Readonly<Record<string, string>>)[key] ?? key;
export const summaryValue = (row: { labelKey: string; value: string }) =>
  row.labelKey === "summary.bodyMaterial" ? plText(`material.${row.value}`).replace(/^material\..*/, row.value) : row.value;

/**
 * The readable part of a quotation's inquiry record ("Zapytania z konfiguratora"): every module with its
 * selected options, products, quantities and prices, and the total, as quoted to the customer. The
 * WordPress plugin adds the deliveries, customer and file references around it.
 */
export function quoteInquiryText(quote: QuoteDocument): string {
  const currency = quote.currency ?? "PLN";
  const price = (v: number | null) => (v === null ? "brak ceny" : money(Math.round(v * 100), currency));
  const out: string[] = [`Oferta ${quote.number} z dnia ${quote.createdAt}`, ""];
  quote.modules.forEach((m, index) => {
    const d = m.dimensions;
    out.push(`MEBEL ${index + 1}: ${m.productName ?? plText(m.nameKey)} (moduł ${m.moduleId})`);
    out.push(`Szablon: ${m.typeId} · obrys (szer. × gł. × wys.): ${d.width} × ${d.depth} × ${d.height} mm`);
    for (const row of m.summary) out.push(`  ${plText(row.labelKey)}: ${summaryValue(row)}`);
    out.push("  Produkty:");
    for (const line of m.lines) {
      out.push(`   - ${line.quantity} × ${line.reference}${line.name ? ` (${line.name})` : ""}${line.note ? ` [${line.note}]` : ""}: ${price(line.unitPrice)}/szt.`);
    }
    out.push(`  Cena mebla (brutto): ${price(m.price)}`);
    out.push("");
  });
  out.push(`SUMA (brutto): ${quote.total === null ? "niepełna – brak ceny co najmniej jednej pozycji" : price(quote.total)}`);
  return out.join("\n");
}

export function enquiryText(input: {
  contact: EnquiryContact;
  order: OrderPayload;
  evaluation: ArrangementEvaluation;
  products: ReadonlyMap<string, CatalogProduct>;
  configurationUrl: string | null;
  quoteNumber: string | null;
}): string {
  const { contact, order, evaluation, products } = input;
  // The i18n module is a client module; on the server the Polish catalogue is read directly.
  const t = plText;
  const value = summaryValue;
  const out: string[] = [
    "Zapytanie z konfiguratora mebli – układ zawiera produkty, których nie można teraz kupić w sklepie.",
    "",
    "KLIENT",
    `Imię i nazwisko: ${contact.name}`,
    `E-mail: ${contact.email}`,
    `Telefon: ${contact.phone || "—"}`,
    contact.message ? `Wiadomość:\n${contact.message}` : "Wiadomość: —",
    "",
    "REFERENCJE",
    `Konfiguracja (link): ${input.configurationUrl ?? "—"}`,
    `Oferta: ${input.quoteNumber ?? "—"}`,
    `Ceny i dostępność sprawdzone: ${evaluation.checkedAt}`,
    "",
  ];
  order.modules.forEach((m, index) => {
    const evaluated = evaluation.modules.find((e) => e.moduleId === m.moduleId);
    const product = m.productSku ? products.get(m.productSku) : undefined;
    const name = product?.name ?? t(getFurnitureType(m.typeId).nameKey);
    out.push(`MEBEL ${index + 1}: ${name} (moduł ${m.moduleId})`);
    out.push(`Produkt: ${m.productSku ?? "—"} · szablon: ${m.typeId}`);
    for (const row of m.summary) out.push(`  ${t(row.labelKey)}: ${value(row)}`);
    out.push(`  Cena modułu (brutto): ${money(evaluated?.totalMinor ?? null, evaluation.currency)}`);
    out.push("  Komponenty:");
    for (const line of evaluated?.lines ?? []) {
      out.push(
        `   - ${line.quantity} × ${line.sku}${line.name ? ` (${line.name})` : ""}${line.note ? ` [${line.note}]` : ""}: ${money(line.unitMinor, evaluation.currency)}/szt. – ${lineStatus(line)}${line.backordersAllowed ? " · zamówienia oczekujące dozwolone" : ""}`,
      );
    }
    out.push("");
  });
  out.push(`SUMA (brutto, ceny bieżące): ${evaluation.totalMinor === null ? "niepełna – brak ceny co najmniej jednej pozycji" : money(evaluation.totalMinor, evaluation.currency)}`);
  return out.join("\n");
}
