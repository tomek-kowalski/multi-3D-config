import "server-only";
import type { Arrangement } from "@/domain/arrangement/types";
import { applyProductStock, evaluateOrder, type ArrangementEvaluation } from "@/domain/commerce/availability";
import { buildOrder, type OrderPayload } from "@/domain/commerce/order";
import { parseArrangementDocument } from "@/domain/serialization/arrangementJson";
import type { Issue } from "@/domain/shared/issues";
import { getCatalog } from "./catalog";
import type { ShopConfig } from "./config";
import { ShopUnavailableError } from "./graphql";
import { resolveSkus } from "./skus";

/**
 * Server-side price and availability check of a complete arrangement. The browser sends only the
 * arrangement document; the order lines (SKUs, quantities) are rebuilt here from the configuration with
 * the same domain rules, so a browser can never change quantities or prices. Every module's product
 * identity must be a discovered configurable product of the same template.
 */
export type EvaluationResult =
  | { readonly ok: true; readonly arrangement: Arrangement; readonly order: OrderPayload; readonly evaluation: ArrangementEvaluation }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly issues: readonly Issue[] };

export async function evaluateArrangement(config: ShopConfig, document: unknown, options: { fresh?: boolean } = {}): Promise<EvaluationResult> {
  const parsed = parseArrangementDocument(document);
  if (!parsed.ok) return { ok: false, status: 422, code: "arrangement_invalid", issues: parsed.issues };
  const order = buildOrder(parsed.value);
  if (!order.ok) return { ok: false, status: 422, code: "arrangement_not_orderable", issues: order.issues };

  let catalog;
  try {
    // Fresh checks (order summary opened, cart transfer, enquiry) also re-read the main products' stock status.
    catalog = await getCatalog(config, { fresh: options.fresh });
  } catch (error) {
    if (error instanceof ShopUnavailableError) return unknown(parsed.value, order.value, "PLN");
    throw error;
  }
  const bySku = new Map(catalog.products.map((p) => [p.sku, p]));
  const identityIssues: Issue[] = [];
  for (const m of order.value.modules) {
    if (!m.productSku) continue;
    const product = bySku.get(m.productSku);
    if (!product || product.templateId !== m.typeId) identityIssues.push({ code: "shop_product_not_offered", params: { sku: m.productSku, moduleId: m.moduleId } });
  }

  try {
    const skus = order.value.modules.flatMap((m) => m.items.map((i) => i.sku));
    const products = await resolveSkus(config, skus, { fresh: options.fresh });
    const priced = applyProductStock(evaluateOrder(order.value, products, { currency: catalog.currency, checkedAt: new Date() }), (sku) => bySku.get(sku)?.stockStatus);
    // Each furniture's WooCommerce product name, from the catalog this calculation already loaded.
    const evaluation = {
      ...priced,
      modules: priced.modules.map((m) => {
        const name = m.productSku ? bySku.get(m.productSku)?.name : undefined;
        return name ? { ...m, productName: name } : m;
      }),
    };
    if (identityIssues.length === 0) return { ok: true, arrangement: parsed.value, order: order.value, evaluation };
    // A module of a product that is no longer offered can still be discussed with sales, not bought.
    return {
      ok: true,
      arrangement: parsed.value,
      order: order.value,
      evaluation: { ...evaluation, issues: [...evaluation.issues, ...identityIssues], decision: evaluation.decision === "cart" ? "sales" : evaluation.decision },
    };
  } catch (error) {
    if (error instanceof ShopUnavailableError) return unknown(parsed.value, order.value, catalog.currency);
    throw error;
  }
}

function unknown(arrangement: Arrangement, order: OrderPayload, currency: string): EvaluationResult {
  const evaluation = evaluateOrder(order, null, { currency, checkedAt: new Date() });
  return { ok: true, arrangement, order, evaluation: { ...evaluation, issues: [{ code: "shop_unavailable" }] } };
}
