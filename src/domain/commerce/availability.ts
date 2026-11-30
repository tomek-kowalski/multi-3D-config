import type { Issue } from "../shared/issues";
import type { OrderPayload } from "./order";

/**
 * Pricing and availability of a complete arrangement, from the WooCommerce data of every required SKU.
 * Pure: the server resolves the products (src/server/shop) and calls this; the browser only renders the
 * result. Nothing here invents a price or a stock level:
 *
 * - money is integer minor units (grosze), parsed from WooCommerce's decimal strings (never floats);
 * - a SKU that is missing, unpublished, unpriced or not purchasable is unavailable, never priced as 0;
 * - stock is checked against the total quantity of the whole arrangement per stock owner (a variation
 *   with parent-managed stock shares its parent's quantity);
 * - disabled stock management is not "out of stock": the stock status decides;
 * - a failed lookup is "unknown", never "available".
 */

export type StockStatus = "instock" | "outofstock" | "onbackorder";
export type BackorderSetting = "no" | "notify" | "yes";

/** WooCommerce data of one SKU, as resolved by the server. */
export interface ShopProduct {
  readonly sku: string;
  readonly id: number;
  readonly parentId: number | null;
  readonly type: string;
  /** post_status: only "publish" can be bought by a guest customer. */
  readonly status: string;
  readonly name: string;
  /** Effective selling price (sale price when active), decimal string as stored, gross; null when empty. */
  readonly price: string | null;
  readonly regularPrice: string | null;
  readonly purchasable: boolean;
  /** The stock this SKU draws from: its own, or its parent's when the variation's stock is parent-managed. */
  readonly stock: {
    readonly ownerId: number;
    readonly managed: boolean;
    /** Units in stock when managed (may be ≤ 0); null when not managed. */
    readonly quantity: number | null;
    readonly status: StockStatus;
    readonly backorders: BackorderSetting;
  };
}

export type LineAvailability = "available" | "backorder" | "insufficient" | "unavailable" | "unknown";

export type LineIssue = "not_found" | "not_for_sale" | "no_price" | "not_purchasable" | "out_of_stock" | "insufficient_stock" | "lookup_failed";

export interface EvaluatedLine {
  readonly sku: string;
  /** Configuration element the line prices (WooLineItem.group). */
  readonly group?: string;
  readonly name: string | null;
  readonly quantity: number;
  readonly note?: string;
  readonly unitMinor: number | null;
  readonly totalMinor: number | null;
  readonly availability: LineAvailability;
  readonly issue?: LineIssue;
  /** Units WooCommerce reports in stock (managed stock only). */
  readonly stockQuantity?: number;
  /** Total units of this stock owner required by the whole arrangement. */
  readonly requiredTotal?: number;
  readonly backordersAllowed: boolean;
}

export interface EvaluatedModule {
  readonly moduleId: string;
  readonly typeId: string;
  readonly productSku?: string;
  /** WooCommerce name of the main configurable product (from the server's catalog). */
  readonly productName?: string;
  /** Stock status of the main configurable product itself (its WooCommerce identity record). */
  readonly productStock?: StockStatus;
  readonly lines: readonly EvaluatedLine[];
  /** null: not every line has a price (never a partial total). */
  readonly totalMinor: number | null;
  readonly availability: LineAvailability;
}

/**
 * - `cart`: every line can be bought now (in stock, or legitimately on backorder);
 * - `sales`: something cannot be bought: the arrangement goes to the sales department;
 * - `unknown`: WooCommerce could not be asked: no cart transfer, the configuration is kept.
 */
export type ArrangementDecision = "cart" | "sales" | "unknown";

export interface ArrangementEvaluation {
  readonly currency: string;
  readonly modules: readonly EvaluatedModule[];
  readonly totalMinor: number | null;
  readonly decision: ArrangementDecision;
  readonly issues: readonly Issue[];
  /** ISO time of the WooCommerce data. */
  readonly checkedAt: string;
}

/**
 * Applies the stock status of each module's main product (the configurable furniture itself): out of stock
 * makes the furniture unavailable (sales department), on backorder at most "backorder". The configuration
 * and its prices are kept.
 */
export function applyProductStock(evaluation: ArrangementEvaluation, stockOf: (productSku: string) => StockStatus | undefined): ArrangementEvaluation {
  const issues: Issue[] = [...evaluation.issues];
  const modules = evaluation.modules.map((m) => {
    const stock = m.productSku ? stockOf(m.productSku) : undefined;
    if (!stock) return m;
    if (stock === "outofstock") {
      issues.push({ code: "shop_product_unavailable", params: { sku: m.productSku!, moduleId: m.moduleId } });
      return { ...m, productStock: stock, availability: worst([m.availability, "unavailable"]) };
    }
    return { ...m, productStock: stock, availability: stock === "onbackorder" ? worst([m.availability, "backorder"]) : m.availability };
  });
  const overall = worst(modules.map((m) => m.availability));
  const decision: ArrangementDecision = overall === "unknown" ? "unknown" : overall === "available" || overall === "backorder" ? "cart" : "sales";
  return { ...evaluation, modules, issues, decision };
}

/** "6240", "6240.5", "6 240,50" → minor units; null for empty or invalid text. Exact (string arithmetic). */
export function parseMoney(value: string | null | undefined, minorUnits = 2): number | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().replace(/\s/g, "").replace(",", ".");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return null;
  const fraction = (m[2] ?? "").padEnd(minorUnits, "0");
  // Prices with more decimals than the currency are not rounded silently.
  if (fraction.length > minorUnits && /[1-9]/.test(fraction.slice(minorUnits))) return null;
  const minor = Number(m[1]) * 10 ** minorUnits + Number(fraction.slice(0, minorUnits) || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}

const RANK: Readonly<Record<LineAvailability, number>> = { available: 0, backorder: 1, insufficient: 2, unavailable: 3, unknown: 4 };
const worst = (values: readonly LineAvailability[]): LineAvailability =>
  values.reduce<LineAvailability>((w, v) => (RANK[v] > RANK[w] ? v : w), "available");

/**
 * Evaluates the order (built from the arrangement on the server) against the resolved products.
 * `products === null`: WooCommerce could not be reached. `skuFailed`: SKUs whose lookup failed.
 */
export function evaluateOrder(
  order: Pick<OrderPayload, "modules">,
  products: ReadonlyMap<string, ShopProduct> | null,
  options: { currency: string; checkedAt: Date; skuFailed?: ReadonlySet<string> },
): ArrangementEvaluation {
  // Total demand per stock owner across the whole arrangement.
  const demand = new Map<number, number>();
  if (products) {
    for (const m of order.modules)
      for (const item of m.items) {
        const p = products.get(item.sku);
        if (p) demand.set(p.stock.ownerId, (demand.get(p.stock.ownerId) ?? 0) + item.quantity);
      }
  }

  const issues: Issue[] = [];
  const modules: EvaluatedModule[] = order.modules.map((m) => {
    const lines: EvaluatedLine[] = m.items.map((item) => {
      const base = { sku: item.sku, quantity: item.quantity, ...(item.note ? { note: item.note } : {}), ...(item.group ? { group: item.group } : {}) };
      if (!products || options.skuFailed?.has(item.sku)) {
        return { ...base, name: null, unitMinor: null, totalMinor: null, availability: "unknown", issue: "lookup_failed", backordersAllowed: false };
      }
      const p = products.get(item.sku);
      if (!p) {
        issues.push({ code: "shop_sku_not_found", params: { sku: item.sku, moduleId: m.moduleId } });
        return { ...base, name: null, unitMinor: null, totalMinor: null, availability: "unavailable", issue: "not_found", backordersAllowed: false };
      }
      const unit = parseMoney(p.price);
      const priced = { ...base, name: p.name, unitMinor: unit, totalMinor: unit === null ? null : unit * item.quantity };
      const backordersAllowed = p.stock.backorders !== "no";
      const unavailable = (issue: LineIssue): EvaluatedLine => ({ ...priced, availability: "unavailable", issue, backordersAllowed });
      if (p.status !== "publish") return unavailable("not_for_sale");
      if (unit === null) {
        issues.push({ code: "shop_price_missing", params: { sku: item.sku, moduleId: m.moduleId } });
        return unavailable("no_price");
      }
      if (!p.purchasable) return unavailable("not_purchasable");
      const required = demand.get(p.stock.ownerId) ?? item.quantity;
      if (p.stock.managed) {
        const inStock = Math.max(0, p.stock.quantity ?? 0);
        const stockInfo = { stockQuantity: inStock, requiredTotal: required, backordersAllowed };
        if (required <= inStock) return { ...priced, ...stockInfo, availability: "available" };
        if (backordersAllowed) return { ...priced, ...stockInfo, availability: "backorder" };
        return { ...priced, ...stockInfo, availability: inStock > 0 ? "insufficient" : "unavailable", issue: inStock > 0 ? "insufficient_stock" : "out_of_stock" };
      }
      if (p.stock.status === "outofstock") return unavailable("out_of_stock");
      if (p.stock.status === "onbackorder") return { ...priced, availability: "backorder", backordersAllowed: true };
      return { ...priced, availability: "available", backordersAllowed };
    });
    const totalMinor = lines.every((l) => l.totalMinor !== null) ? lines.reduce((s, l) => s + (l.totalMinor ?? 0), 0) : null;
    return {
      moduleId: m.moduleId,
      typeId: m.typeId,
      ...(m.productSku ? { productSku: m.productSku } : {}),
      lines,
      totalMinor,
      availability: worst(lines.map((l) => l.availability)),
    };
  });

  const overall = worst(modules.map((m) => m.availability));
  const decision: ArrangementDecision = overall === "unknown" ? "unknown" : overall === "available" || overall === "backorder" ? "cart" : "sales";
  const totalMinor = modules.every((m) => m.totalMinor !== null) ? modules.reduce((s, m) => s + (m.totalMinor ?? 0), 0) : null;
  return { currency: options.currency, modules, totalMinor, decision, issues, checkedAt: options.checkedAt.toISOString() };
}
