/**
 * A configurable furniture product as discovered in WooCommerce (src/server/shop/catalog.ts). It joins
 * the commercial identity (SKU, name, images, categories — owned by WooCommerce) with a configuration
 * template (geometry, options, rules, SKU mapping — owned by the configurator). Several products may use
 * the same template; `defaults` holds the product's own default configuration, if it has one.
 */
export interface CatalogProduct {
  readonly sku: string;
  /** Database id in the current installation (display/links only; never stored in configurations). */
  readonly productId: number;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly image: { readonly url: string; readonly alt: string } | null;
  readonly categories: readonly { readonly slug: string; readonly name: string }[];
  /** Configuration template = registered furniture type id. */
  readonly templateId: string;
  /** The template's furniture category (cabinet, bed, …). */
  readonly category: string;
  /** Serialized default configuration of this product, or null for the template default. */
  readonly defaults: unknown;
  readonly stockStatus: "instock" | "outofstock" | "onbackorder";
  /**
   * Lowest price (minor units, gross, catalog currency) of the product: the cheapest of its price
   * candidates (see FurnitureTypeDefinition.priceCandidates). null/absent: no price could be computed.
   */
  readonly fromPriceMinor?: number | null;
}

export interface CatalogProblem {
  readonly sku: string;
  readonly name: string;
  readonly productId: number;
  readonly code: "unknown_template" | "invalid_defaults" | "invalid_sku" | "duplicate_sku";
  readonly templateId: string;
}

export interface CatalogPage {
  readonly products: readonly CatalogProduct[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly categories: readonly { readonly slug: string; readonly name: string; readonly count: number }[];
}

/** Filters and pages a catalog (server side; the list of ~130 configurable products stays small). */
export function pageCatalog(
  products: readonly CatalogProduct[],
  { search = "", category = "", page = 1, pageSize = 24 }: { search?: string; category?: string; page?: number; pageSize?: number },
): CatalogPage {
  const words = search.toLocaleLowerCase("pl").split(/\s+/).filter(Boolean);
  const counts = new Map<string, { slug: string; name: string; count: number }>();
  for (const p of products)
    for (const c of p.categories) {
      const entry = counts.get(c.slug) ?? { ...c, count: 0 };
      entry.count++;
      counts.set(c.slug, entry);
    }
  const filtered = products.filter((p) => {
    if (category && !p.categories.some((c) => c.slug === category)) return false;
    const text = `${p.name} ${p.sku} ${p.description} ${p.categories.map((c) => c.name).join(" ")}`.toLocaleLowerCase("pl");
    return words.every((w) => text.includes(w));
  });
  const size = Math.min(Math.max(1, pageSize), 100);
  const current = Math.max(1, page);
  return {
    products: filtered.slice((current - 1) * size, current * size),
    total: filtered.length,
    page: current,
    pageSize: size,
    categories: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name, "pl")),
  };
}
