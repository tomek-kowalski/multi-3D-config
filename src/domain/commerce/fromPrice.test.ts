import { describe, expect, it } from "vitest";
import type { ShopProduct } from "./availability";
import { cheapestTotalMinor, priceCandidateItems } from "./fromPrice";
import type { WooLineItem } from "./types";

const product = (sku: string, price: string | null, over: Partial<ShopProduct> = {}): ShopProduct => ({
  sku,
  id: 1,
  parentId: null,
  type: "simple",
  status: "publish",
  name: sku,
  price,
  regularPrice: price,
  purchasable: true,
  stock: { ownerId: 1, managed: false, quantity: null, status: "instock", backorders: "no" },
  ...over,
});
const line = (sku: string, quantity = 1): WooLineItem => ({ kind: "sku", sku, quantity });
const shop = (...products: ShopProduct[]) => new Map(products.map((p) => [p.sku, p]));

describe("from-price candidates", () => {
  it("a bed: every size and decor group, the bed alone (no mattress, no add-ons)", () => {
    const candidates = priceCandidateItems({ templateId: "clickbed-o", defaults: null });
    expect(candidates).toHaveLength(5 * 6);
    expect(candidates.every((items) => items.length === 1 && items[0].sku.startsWith("CB-BED-O-"))).toBe(true);
    expect(new Set(candidates.map((items) => items[0].sku)).size).toBe(30);
  });

  it("a product's defaults with extras do not add the extras to the from price", () => {
    const defaults = { schemaVersion: 1, bed: { size: "180x200", decorCategory: "standard", frontDecor: "x", bodyDecor: "x", mattress: true, firmness: "H3", addons: { shelf: true, led: true } } };
    const candidates = priceCandidateItems({ templateId: "clickbed-o", defaults });
    expect(candidates).toHaveLength(30);
    expect(candidates.flat().some((i) => !i.sku.startsWith("CB-BED-"))).toBe(false);
  });

  it("a cabinet: its starting configuration", () => {
    const candidates = priceCandidateItems({ templateId: "cabinet", defaults: null });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].length).toBeGreaterThan(0);
  });
});

describe("cheapest total", () => {
  it("is the lowest fully priced candidate, in minor units with quantities", () => {
    const prices = shop(product("A", "1000"), product("B", "899.99"), product("C", "50"));
    expect(cheapestTotalMinor([[line("A")], [line("B")], [line("C", 2), line("B")]], prices)).toBe(89999);
  });

  it("skips candidates with a missing, unpriced, unpublished or unpurchasable line (never a partial total)", () => {
    const prices = shop(product("NO-PRICE", null), product("DRAFT", "1", { status: "draft" }), product("LOCKED", "1", { purchasable: false }), product("OK", "2000"));
    const candidates = [[line("NO-PRICE")], [line("DRAFT")], [line("LOCKED")], [line("GONE")], [line("OK"), line("GONE")], [line("OK")]];
    expect(cheapestTotalMinor(candidates, prices)).toBe(200000);
  });

  it("is null when nothing can be priced", () => {
    expect(cheapestTotalMinor([[line("GONE")]], shop())).toBeNull();
    expect(cheapestTotalMinor([], shop())).toBeNull();
  });
});
