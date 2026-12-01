import { create } from "zustand";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import type { ModuleInstance } from "@/domain/modules/types";

/**
 * The configurable products this tab has seen in the shop catalog (by SKU), so placed modules can be
 * named and re-added by their commercial identity. Filled by the product picker; not persisted (the
 * module itself stores only its SKU, WooCommerce stays the source of names and images).
 */
interface ShopCatalogState {
  readonly bySku: ReadonlyMap<string, CatalogProduct>;
  /** "unknown" until the first answer; "none": no shop configured (development: templates only). */
  readonly mode: "unknown" | "shop" | "none";
  remember: (products: readonly CatalogProduct[]) => void;
  setMode: (mode: "shop" | "none") => void;
}

export const useShopCatalogStore = create<ShopCatalogState>()((set) => ({
  bySku: new Map(),
  mode: "unknown",
  remember: (products) =>
    set((s) => {
      if (products.every((p) => s.bySku.get(p.sku) === p)) return s;
      const next = new Map(s.bySku);
      for (const p of products) next.set(p.sku, p);
      return { bySku: next };
    }),
  setMode: (mode) => set({ mode }),
}));

/** The module's initial configuration for a product: its own defaults, else the template default. */
/** The configuration a product starts with (re-exported: also used by the server's "from" prices). */
export { productConfiguration } from "@/domain/commerce/fromPrice";

/** Display name of a placed module: its WooCommerce product name when known. */
export function productNameOf(module: Pick<ModuleInstance, "productSku">, bySku: ReadonlyMap<string, CatalogProduct>): string | null {
  return module.productSku ? (bySku.get(module.productSku)?.name ?? null) : null;
}
