import "server-only";
import { getFurnitureType, isFurnitureTypeId } from "@/domain/modules/registry";
import { PRODUCT_SKU_PATTERN } from "@/domain/serialization/arrangementJson";
import type { CatalogProduct, CatalogProblem } from "@/domain/commerce/catalog";
import { cheapestTotalMinor, priceCandidateItems } from "@/domain/commerce/fromPrice";
import type { ShopConfig } from "./config";
import { graphql, ShopUnavailableError, TtlCache, type Fetcher } from "./graphql";
import { resolveSkus } from "./skus";

/**
 * Runtime discovery of the configurable furniture products. WooCommerce is the source of the product
 * list; nothing is hardcoded and nothing needs a rebuild: a product appears (after at most
 * MULTI3D_CATALOG_TTL_SECONDS) when it is
 *
 * - published and visible in the shop catalog (draft, private, trashed and hidden products never are),
 * - not tagged as an internal pricing component (MULTI3D_COMPONENT_TAG),
 * - and has the custom field `configurator_template` naming a registered configuration template.
 *
 * Optional custom field `configurator_defaults`: product-specific default configuration, a JSON fragment
 * of the template's configuration document (e.g. {"bed":{"size":"160x200"}}), merged onto the template
 * default and validated by the template. Products with an unknown template or invalid defaults are
 * excluded and reported (server log and `problems`).
 */
export const TEMPLATE_META_KEY = "configurator_template";
export const DEFAULTS_META_KEY = "configurator_defaults";

const PAGE = 100;
const MAX_PAGES = 50;

const QUERY = `query ($after: String, $tag: [String]) {
  products(first: ${PAGE}, after: $after, where: { status: "publish", visibility: CATALOG, tagNotIn: $tag, orderby: [{ field: MENU_ORDER, order: ASC }, { field: NAME, order: ASC }] }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      databaseId sku name slug status
      shortDescription(format: RENDERED)
      ... on InventoriedProduct { stockStatus }
      image { sourceUrl(size: WOOCOMMERCE_THUMBNAIL) altText }
      productCategories(first: 20) { nodes { slug name } }
      metaData(keysIn: ["${TEMPLATE_META_KEY}", "${DEFAULTS_META_KEY}"]) { key value }
    }
  }
}`;

interface Node {
  databaseId: number;
  sku: string | null;
  name: string | null;
  slug: string | null;
  status: string | null;
  shortDescription: string | null;
  stockStatus?: string | null;
  image: { sourceUrl: string | null; altText: string | null } | null;
  productCategories: { nodes: { slug: string; name: string }[] } | null;
  metaData: { key: string; value: string | null }[] | null;
}

export interface Catalog {
  readonly products: readonly CatalogProduct[];
  readonly problems: readonly CatalogProblem[];
  readonly currency: string;
  readonly loadedAt: string;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) return patch;
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = merge(base[k], v);
  return out;
}

const plainText = (html: string | null) =>
  (html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#8211;/g, "–")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);

const STOCK: Readonly<Record<string, CatalogProduct["stockStatus"]>> = { IN_STOCK: "instock", OUT_OF_STOCK: "outofstock", ON_BACKORDER: "onbackorder" };

/** Turns one WooCommerce product into a catalog entry, or a problem. Exported for tests. */
export function toCatalogEntry(node: Node): CatalogProduct | CatalogProblem | null {
  const meta = new Map((node.metaData ?? []).map((m) => [m.key, m.value ?? ""]));
  const templateId = (meta.get(TEMPLATE_META_KEY) ?? "").trim();
  if (!templateId) return null; // Not configurable furniture.
  const sku = node.sku ?? "";
  const ref = { sku, name: node.name ?? "", productId: node.databaseId };
  if (!PRODUCT_SKU_PATTERN.test(sku)) return { ...ref, code: "invalid_sku", templateId };
  if (!isFurnitureTypeId(templateId)) return { ...ref, code: "unknown_template", templateId };
  const type = getFurnitureType(templateId);
  let defaults: unknown = null;
  const rawDefaults = (meta.get(DEFAULTS_META_KEY) ?? "").trim();
  if (rawDefaults) {
    let patch: unknown;
    try {
      patch = JSON.parse(rawDefaults);
    } catch {
      return { ...ref, code: "invalid_defaults", templateId };
    }
    const parsed = type.parse(merge(type.serialize(type.createDefault()), patch));
    if (!parsed.ok) return { ...ref, code: "invalid_defaults", templateId };
    defaults = type.serialize(parsed.value);
  }
  return {
    sku,
    productId: node.databaseId,
    name: node.name ?? sku,
    slug: node.slug ?? "",
    description: plainText(node.shortDescription),
    image: node.image?.sourceUrl ? { url: node.image.sourceUrl, alt: node.image.altText ?? "" } : null,
    categories: (node.productCategories?.nodes ?? []).map((c) => ({ slug: c.slug, name: c.name })),
    templateId,
    category: type.category,
    defaults,
    stockStatus: STOCK[String(node.stockStatus)] ?? "instock",
  };
}

async function detectCurrency(config: ShopConfig, fetcher: Fetcher): Promise<string> {
  try {
    const r = await fetcher(`${config.baseUrl}/?rest_route=${encodeURIComponent("/wc/store/v1/products")}&per_page=1`, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { prices?: { currency_code?: string } }[];
    const code = body?.[0]?.prices?.currency_code;
    if (typeof code === "string" && /^[A-Z]{3}$/.test(code)) return code;
  } catch {
    // Fall through.
  }
  throw new ShopUnavailableError("currency_unknown");
}

/**
 * Adds each product's "from" price, priced by WooCommerce exactly like an order (same SKU mapping, same
 * prices). Pricing never blocks the catalog: if the prices cannot be read, the products have none.
 */
export async function withFromPrices(config: ShopConfig, products: readonly CatalogProduct[], fetcher?: Fetcher): Promise<CatalogProduct[]> {
  const candidates = products.map((p) => priceCandidateItems(p));
  let prices;
  try {
    prices = await resolveSkus(config, candidates.flat(2).map((i) => i.sku), { fetcher });
  } catch (error) {
    console.warn(`[catalog] "from" prices unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return products.map((p) => ({ ...p, fromPriceMinor: null }));
  }
  return products.map((p, i) => ({ ...p, fromPriceMinor: cheapestTotalMinor(candidates[i], prices) }));
}

async function loadCatalog(config: ShopConfig, fetcher: Fetcher): Promise<Catalog> {
  const products: CatalogProduct[] = [];
  const problems: CatalogProblem[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result: Awaited<ReturnType<typeof graphql<{ products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } }>>> =
      await graphql(config, QUERY, { after, tag: [config.componentTag] }, fetcher);
    const connection = result.data?.products;
    if (!connection) throw new ShopUnavailableError("catalog_query_failed");
    for (const node of connection.nodes) {
      if (!node || node.status !== "publish") continue;
      const entry = toCatalogEntry(node);
      if (!entry) continue;
      if ("code" in entry) problems.push(entry);
      else if (seen.has(entry.sku)) problems.push({ sku: entry.sku, name: entry.name, productId: entry.productId, code: "duplicate_sku", templateId: entry.templateId });
      else {
        seen.add(entry.sku);
        products.push(entry);
      }
    }
    if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
    after = connection.pageInfo.endCursor;
  }
  for (const p of problems) console.warn(`[catalog] excluded product #${p.productId} ${p.sku}: ${p.code} (template "${p.templateId}")`);
  const priced = await withFromPrices(config, products, fetcher);
  return { products: priced, problems, currency: await detectCurrency(config, fetcher), loadedAt: new Date().toISOString() };
}

const cache = new TtlCache<Catalog>(10);

export function getCatalog(config: ShopConfig, options: { fresh?: boolean; fetcher?: Fetcher } = {}): Promise<Catalog> {
  return cache.load(config.baseUrl, config.catalogTtlMs, () => loadCatalog(config, options.fetcher ?? fetch), options.fresh);
}

export function clearCatalogCache(): void {
  cache.clear();
}
