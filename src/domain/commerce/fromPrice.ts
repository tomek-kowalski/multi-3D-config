import { getFurnitureType } from "../modules/registry";
import { parseMoney, type ShopProduct } from "./availability";
import type { CatalogProduct } from "./catalog";
import type { WooLineItem } from "./types";

/** The configuration a product starts with: its own defaults from WooCommerce, else the template default. */
export function productConfiguration(product: Pick<CatalogProduct, "templateId" | "defaults">): unknown {
  const type = getFurnitureType(product.templateId);
  if (product.defaults !== null) {
    const parsed = type.parse(product.defaults);
    if (parsed.ok) return parsed.value;
  }
  return type.createDefault();
}

/**
 * The order lines of every configuration that may set the product's "from" price (see
 * FurnitureTypeDefinition.priceCandidates), mapped by the same rules as an order. Invalid or unmappable
 * candidates are left out.
 */
export function priceCandidateItems(product: Pick<CatalogProduct, "templateId" | "defaults">): WooLineItem[][] {
  const type = getFurnitureType(product.templateId);
  const base = productConfiguration(product);
  const candidates = type.priceCandidates?.(base) ?? [base];
  const result: WooLineItem[][] = [];
  for (const candidate of candidates) {
    if (type.validate(candidate).length > 0) continue;
    const items = type.orderItems(candidate);
    if (items.ok && items.value.length > 0) result.push([...items.value]);
  }
  return result;
}

/**
 * The lowest total (minor units) among the candidates whose every line can be priced and bought
 * (published, purchasable, with a price); null when none can. Never a partial total.
 */
export function cheapestTotalMinor(candidates: readonly (readonly WooLineItem[])[], products: ReadonlyMap<string, ShopProduct>): number | null {
  let best: number | null = null;
  for (const items of candidates) {
    let total = 0;
    for (const item of items) {
      const p = products.get(item.sku);
      const unit = p && p.status === "publish" && p.purchasable ? parseMoney(p.price) : null;
      if (unit === null) {
        total = Number.NaN;
        break;
      }
      total += unit * item.quantity;
    }
    if (Number.isFinite(total) && (best === null || total < best)) best = total;
  }
  return best;
}
