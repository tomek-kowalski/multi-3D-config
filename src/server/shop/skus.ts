import "server-only";
import type { BackorderSetting, ShopProduct, StockStatus } from "@/domain/commerce/availability";
import type { ShopConfig } from "./config";
import { graphql, TtlCache, type Fetcher } from "./graphql";

/**
 * SKU → WooCommerce product or variation, through WPGraphQL (GraphQL for WooCommerce). SKU is the
 * permanent integration identifier; database ids are read per installation and never stored.
 *
 * Batched: one request resolves up to BATCH SKUs as simple/variable products (`product(idType: SKU)`),
 * a second request resolves the remaining ones as variations (`productsWithVariations` filtered by SKU,
 * exact match kept). Results are cached per SKU for MULTI3D_PRICE_TTL_SECONDS; `fresh` bypasses the
 * cache (cart transfer, sales enquiry).
 */
const BATCH = 40;

const INVENTORY = "manageStock stockQuantity stockStatus backorders";
const PRODUCT_FIELDS = `__typename databaseId sku name type status purchasable
  ... on ProductWithPricing { price(format: RAW) regularPrice(format: RAW) }
  ... on InventoriedProduct { ${INVENTORY} }`;
const VARIATION_FIELDS = `__typename databaseId sku name status purchasable price(format: RAW) regularPrice(format: RAW) ${INVENTORY}
  parent { node { databaseId status ... on InventoriedProduct { ${INVENTORY} } } }`;

interface Inventory {
  manageStock?: "TRUE" | "FALSE" | "PARENT" | boolean | null;
  stockQuantity?: number | null;
  stockStatus?: string | null;
  backorders?: string | null;
}
interface GqlProduct extends Inventory {
  __typename: string;
  databaseId: number;
  sku: string | null;
  name: string | null;
  type?: string | null;
  status?: string | null;
  purchasable?: boolean | null;
  price?: string | null;
  regularPrice?: string | null;
  parent?: { node: (Inventory & { databaseId: number; status?: string | null }) | null } | null;
}

const STOCK: Readonly<Record<string, StockStatus>> = { IN_STOCK: "instock", OUT_OF_STOCK: "outofstock", ON_BACKORDER: "onbackorder" };
const BACKORDERS: Readonly<Record<string, BackorderSetting>> = { NO: "no", NOTIFY: "notify", YES: "yes" };

const managed = (v: Inventory["manageStock"]) => v === true || v === "TRUE";

/** WooGraphQL reports 0 as null (empty()): with managed stock, null means 0 units. */
function toProduct(node: GqlProduct, sku: string): ShopProduct {
  const parent = node.parent?.node ?? null;
  const parentManaged = (node.manageStock === "PARENT" || (!managed(node.manageStock) && parent && managed(parent.manageStock))) && parent;
  const source: Inventory = parentManaged ? parent : node;
  const isManaged = managed(source.manageStock);
  return {
    sku,
    id: node.databaseId,
    parentId: parent?.databaseId ?? null,
    type: node.__typename.endsWith("Variation") ? "variation" : String(node.type ?? node.__typename).toLowerCase(),
    // A variation can only be bought while its parent is published as well.
    status: parent && parent.status && parent.status !== "publish" ? parent.status : String(node.status ?? ""),
    name: node.name ?? sku,
    price: node.price ?? null,
    regularPrice: node.regularPrice ?? null,
    purchasable: node.purchasable === true,
    stock: {
      ownerId: parentManaged ? parent.databaseId : node.databaseId,
      managed: isManaged,
      quantity: isManaged ? (source.stockQuantity ?? 0) : null,
      status: STOCK[String(source.stockStatus ?? node.stockStatus)] ?? "outofstock",
      backorders: BACKORDERS[String(source.backorders ?? node.backorders)] ?? "no",
    },
  };
}

/** One batch: products first, the misses as variations. Missing SKUs are absent from the map. */
async function resolveBatch(config: ShopConfig, skus: readonly string[], fetcher?: Fetcher): Promise<Map<string, ShopProduct>> {
  const found = new Map<string, ShopProduct>();
  const vars = Object.fromEntries(skus.map((s, i) => [`s${i}`, s]));
  const first = await graphql<Record<string, GqlProduct | null>>(
    config,
    `query (${skus.map((_, i) => `$s${i}: ID!`).join(", ")}) { ${skus.map((_, i) => `p${i}: product(id: $s${i}, idType: SKU) { ${PRODUCT_FIELDS} }`).join("\n")} }`,
    vars,
    fetcher,
  );
  const missing: string[] = [];
  skus.forEach((sku, i) => {
    const node = first.data?.[`p${i}`];
    if (node && node.sku === sku) found.set(sku, toProduct(node, sku));
    else missing.push(sku);
  });
  if (missing.length === 0) return found;
  const second = await graphql<Record<string, { nodes: GqlProduct[] } | null>>(
    config,
    `query (${missing.map((_, i) => `$s${i}: String`).join(", ")}) { ${missing
      .map((_, i) => `v${i}: productsWithVariations(first: 10, where: { includeVariations: true, sku: $s${i} }) { nodes { ... on ProductVariation { ${VARIATION_FIELDS} } } }`)
      .join("\n")} }`,
    Object.fromEntries(missing.map((s, i) => [`s${i}`, s])),
    fetcher,
  );
  missing.forEach((sku, i) => {
    // The SKU filter is a LIKE match: keep only the exact SKU.
    const node = second.data?.[`v${i}`]?.nodes.find((n) => n && n.sku === sku);
    if (node) found.set(sku, toProduct(node, sku));
  });
  return found;
}

type Entry = ShopProduct | "missing";
const cache = new TtlCache<Entry>();

/**
 * Resolves the given SKUs (deduplicated). Throws ShopUnavailableError when WooCommerce cannot be asked.
 * The result contains every SKU that exists; a SKU absent from the map does not exist in WooCommerce.
 */
export async function resolveSkus(
  config: ShopConfig,
  skus: readonly string[],
  options: { fresh?: boolean; fetcher?: Fetcher } = {},
): Promise<Map<string, ShopProduct>> {
  const unique = [...new Set(skus)].sort();
  const result = new Map<string, ShopProduct>();
  const toLoad: string[] = [];
  for (const sku of unique) {
    const hit = options.fresh ? undefined : cache.get(`${config.baseUrl}|${sku}`);
    if (hit === undefined) toLoad.push(sku);
    else if (hit !== "missing") result.set(sku, hit);
  }
  for (let i = 0; i < toLoad.length; i += BATCH) {
    const batch = toLoad.slice(i, i + BATCH);
    const found = await resolveBatch(config, batch, options.fetcher);
    for (const sku of batch) {
      const product = found.get(sku);
      // Missing SKUs are cached briefly too, so a broken configuration does not hammer the shop.
      cache.set(`${config.baseUrl}|${sku}`, product ?? "missing", product ? config.priceTtlMs : Math.min(config.priceTtlMs, 15_000));
      if (product) result.set(sku, product);
    }
  }
  return result;
}

export function clearSkuCache(): void {
  cache.clear();
}
