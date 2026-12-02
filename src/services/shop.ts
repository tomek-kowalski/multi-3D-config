import type { Arrangement } from "@/domain/arrangement/types";
import type { ArrangementEvaluation } from "@/domain/commerce/availability";
import type { CatalogPage } from "@/domain/commerce/catalog";
import type { PriceLookup } from "@/domain/commerce/quote";
import { toArrangementDocument } from "@/domain/serialization/arrangementJson";
import type { Issue } from "@/domain/shared/issues";
import { answerCode, bffRequest, browserBff, type BffClient } from "./bff";

/**
 * The browser's connection to the shop, always through the configurator's own server (src/app/api):
 * the browser never talks to WordPress for catalog, prices or availability, never sees credentials or the
 * SKU mapping rules' results before the server validated them, and sends only the arrangement document
 * (the server rebuilds every order line from it).
 */
export type ShopAnswer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string; readonly status: number; readonly issues?: readonly Issue[]; readonly evaluation?: ArrangementEvaluation };

function failure<T>(answer: Awaited<ReturnType<typeof bffRequest>>): ShopAnswer<T> {
  const data = answer.data ?? {};
  return {
    ok: false,
    code: answerCode(answer),
    status: answer.status,
    ...(Array.isArray(data.issues) ? { issues: data.issues as Issue[] } : {}),
    ...(data.evaluation ? { evaluation: data.evaluation as ArrangementEvaluation } : {}),
  };
}

export async function fetchCatalogPage(
  query: { search?: string; category?: string; page?: number; pageSize?: number },
  signal?: AbortSignal,
  client: BffClient = browserBff,
): Promise<ShopAnswer<CatalogPage & { currency: string }>> {
  const params = new URLSearchParams();
  if (query.search) params.set("search", query.search);
  if (query.category) params.set("category", query.category);
  params.set("page", String(query.page ?? 1));
  params.set("pageSize", String(query.pageSize ?? 24));
  const answer = await bffRequest(client, `/api/catalog/products?${params}`, { method: "GET", signal });
  return answer.status === 200 ? { ok: true, value: answer.data as unknown as CatalogPage & { currency: string } } : failure(answer);
}

export async function evaluateArrangement(
  arrangement: Arrangement,
  options: { fresh?: boolean; signal?: AbortSignal } = {},
  client: BffClient = browserBff,
): Promise<ShopAnswer<ArrangementEvaluation>> {
  const answer = await bffRequest(client, "/api/pricing", {
    method: "POST",
    json: { arrangement: toArrangementDocument(arrangement), fresh: options.fresh === true },
    signal: options.signal,
  });
  return answer.status === 200 && answer.data?.evaluation ? { ok: true, value: answer.data.evaluation as ArrangementEvaluation } : failure(answer);
}

export interface CartForm {
  readonly action: string;
  readonly fields: Readonly<Record<string, string>>;
}

export async function prepareCart(
  arrangement: Arrangement,
  accepted: readonly string[],
  quoteClaim: string | null,
  client: BffClient = browserBff,
): Promise<ShopAnswer<{ form: CartForm; evaluation: ArrangementEvaluation }>> {
  const answer = await bffRequest(client, "/api/cart/prepare", {
    method: "POST",
    json: { arrangement: toArrangementDocument(arrangement), accepted, ...(quoteClaim ? { quoteClaim } : {}) },
  });
  const form = answer.data?.form as CartForm | undefined;
  return answer.status === 200 && form && typeof form.action === "string"
    ? { ok: true, value: { form, evaluation: answer.data!.evaluation as ArrangementEvaluation } }
    : failure(answer);
}

/** Posts the signed form as a top-level navigation: the cart is the customer's own WooCommerce session. */
export function submitCartForm(form: CartForm): void {
  const element = document.createElement("form");
  element.method = "POST";
  element.action = form.action;
  element.style.display = "none";
  for (const [name, value] of Object.entries(form.fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    element.appendChild(input);
  }
  document.body.appendChild(element);
  element.submit();
}

export interface EnquiryContactInput {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly message: string;
}

export async function submitEnquiry(
  arrangement: Arrangement,
  contact: EnquiryContactInput,
  idempotencyKey: string,
  quoteId: string | null,
  client: BffClient = browserBff,
): Promise<ShopAnswer<{ number: string | null; evaluation: ArrangementEvaluation }>> {
  const answer = await bffRequest(client, "/api/enquiries", {
    method: "POST",
    json: { arrangement: toArrangementDocument(arrangement), contact, idempotencyKey, ...(quoteId ? { quoteId } : {}) },
  });
  return answer.status === 200 || answer.status === 201
    ? { ok: true, value: { number: typeof answer.data?.number === "string" ? answer.data.number : null, evaluation: answer.data?.evaluation as ArrangementEvaluation } }
    : failure(answer);
}

/** Prices of an evaluation as the quotation and sharing code use them (major units, per SKU). */
export function priceLookupFromEvaluation(evaluation: ArrangementEvaluation): PriceLookup & { readonly unavailable: ReadonlySet<string> } {
  const bySku = new Map<string, { amount: number; currency: string; name?: string }>();
  const unavailable = new Set<string>();
  const productNames = new Map<string, string>();
  for (const m of evaluation.modules) {
    if (m.productName) productNames.set(m.moduleId, m.productName);
    for (const line of m.lines) {
      if (line.unitMinor !== null) bySku.set(line.sku, { amount: line.unitMinor / 100, currency: evaluation.currency, ...(line.name ? { name: line.name } : {}) });
      if (line.availability !== "available" && line.availability !== "backorder") unavailable.add(line.sku);
    }
  }
  return { bySku, unavailable, productNames };
}

export function formatMinor(minor: number, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale === "pl" ? "pl-PL" : "en-GB", { style: "currency", currency }).format(minor / 100);
}
