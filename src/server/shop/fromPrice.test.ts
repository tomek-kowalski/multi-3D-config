import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import { withFromPrices } from "./catalog";
import { readShopConfig } from "./config";
import { clearSkuCache } from "./skus";

const config = readShopConfig({ WOOCOMMERCE_URL: "http://shop.test", MULTI3D_PRICE_TTL_SECONDS: "0" })!;

const entry = (sku: string, templateId: string): CatalogProduct => ({
  sku,
  productId: 1,
  name: sku,
  slug: sku.toLowerCase(),
  description: "",
  image: null,
  categories: [],
  templateId,
  category: templateId === "cabinet" ? "cabinet" : "bed",
  defaults: null,
  stockStatus: "instock",
});

/** A WooCommerce GraphQL fake pricing every SKU by `priceOf` (null: the SKU does not exist). */
function shopFake(priceOf: (sku: string) => string | null) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, string> };
    const data: Record<string, unknown> = {};
    for (const [k, sku] of Object.entries(variables)) {
      const price = priceOf(sku);
      const node = { __typename: "SimpleProduct", databaseId: 1, sku, name: sku, type: "SIMPLE", status: "publish", purchasable: true, price, regularPrice: price, manageStock: "FALSE", stockQuantity: null, stockStatus: "IN_STOCK", backorders: "NO" };
      if (query.includes("product(id:")) data[`p${k.slice(1)}`] = price === null ? null : node;
      else data[`v${k.slice(1)}`] = { nodes: [] };
    }
    return Response.json({ data });
  });
}

beforeEach(() => clearSkuCache());

describe("catalog from-prices", () => {
  it("a bed gets its cheapest size and decor group; extras never count", async () => {
    // 90x200 Standard is the cheapest bed; a mattress would be cheaper still, but it is an extra.
    const fetcher = shopFake((sku) =>
      sku === "CB-BED-O-90X200-STANDARD" ? "2999.00" : sku.startsWith("CB-BED-") ? "4500.00" : sku.startsWith("CB-MAT-") ? "1.00" : null,
    );
    const [bed] = await withFromPrices(config, [entry("CFG-CLICKBED-O", "clickbed-o")], fetcher);
    expect(bed.fromPriceMinor).toBe(299900);
  });

  it("a cabinet gets the price of its starting configuration", async () => {
    const [cabinet] = await withFromPrices(config, [entry("CFG-CABINET", "cabinet")], shopFake(() => "10.00"));
    expect(cabinet.fromPriceMinor).toBeGreaterThan(0);
    expect(cabinet.fromPriceMinor! % 1000).toBe(0); // whole 10.00 lines
  });

  it("a product whose parts are not all priced has no price (never a partial one)", async () => {
    const [bed] = await withFromPrices(config, [entry("CFG-CLICKBED-O", "clickbed-o")], shopFake(() => null));
    expect(bed.fromPriceMinor).toBeNull();
  });

  it("an unreachable shop leaves the products without a price instead of failing the catalog", async () => {
    const fetcher = vi.fn(async () => new Response("down", { status: 503 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const products = await withFromPrices(config, [entry("CFG-CLICKBED-O", "clickbed-o"), entry("CFG-CABINET", "cabinet")], fetcher);
    expect(products.map((p) => [p.sku, p.fromPriceMinor])).toEqual([
      ["CFG-CLICKBED-O", null],
      ["CFG-CABINET", null],
    ]);
    warn.mockRestore();
  });
});
