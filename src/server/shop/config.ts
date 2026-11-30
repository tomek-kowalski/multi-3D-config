import "server-only";

/**
 * Connection to the WooCommerce installation, from server environment variables only (never
 * NEXT_PUBLIC_*), so switching between local, test and production needs configuration changes only —
 * no rebuild:
 *
 * - WOOCOMMERCE_URL           WordPress base URL reachable from this server; domain root or subdirectory
 *                             (http://localhost/woonext, https://shop.example.pl). Falls back to MULTI3D_WP_URL.
 * - WOOCOMMERCE_PUBLIC_URL    WordPress URL as customers' browsers reach it (cart hand-off); default WOOCOMMERCE_URL.
 * - WOOCOMMERCE_GRAPHQL_PATH  WPGraphQL endpoint relative to WOOCOMMERCE_URL: "/graphql" (pretty permalinks)
 *                             or "/?graphql" (works without them; default). An absolute URL is also accepted.
 * - WOOCOMMERCE_API_USERNAME / WOOCOMMERCE_API_PASSWORD
 *                             optional: a read-only WordPress account and its application password, for
 *                             catalog data that is not public. Sent only from this server.
 * - MULTI3D_CATALOG_TTL_SECONDS  cache of the furniture product catalog (default 300).
 * - MULTI3D_PRICE_TTL_SECONDS    cache of SKU prices and stock for display (default 60). Cart transfer and
 *                             sales enquiries always read fresh data.
 * - MULTI3D_COMPONENT_TAG     product tag of internal pricing components, never offered as configurable
 *                             furniture (default "konfigurator-komponent").
 */
export interface ShopConfig {
  readonly baseUrl: string;
  readonly publicUrl: string;
  readonly graphqlUrl: string;
  readonly auth: string | null;
  readonly catalogTtlMs: number;
  readonly priceTtlMs: number;
  readonly componentTag: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Trims, drops trailing slashes, accepts only http(s) URLs without credentials, query or fragment. */
export function normalizeBaseUrl(value: string | undefined): string | null {
  const raw = (value ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The GraphQL endpoint: an absolute URL, a path ("/graphql") or a query ("/?graphql", "?graphql"). */
export function graphqlEndpoint(baseUrl: string, path: string | undefined): string | null {
  const p = (path ?? "").trim() || "/?graphql";
  if (/^https?:\/\//i.test(p)) {
    try {
      const url = new URL(p);
      return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
    } catch {
      return null;
    }
  }
  if (p.startsWith("?")) return `${baseUrl}/${p}`;
  if (!p.startsWith("/")) return `${baseUrl}/${p}`;
  return `${baseUrl}${p}`;
}

function seconds(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return (Number.isFinite(n) && n >= 0 && n <= 86_400 ? n : fallback) * 1000;
}

export function readShopConfig(env: Env = process.env): ShopConfig | null {
  const baseUrl = normalizeBaseUrl(env.WOOCOMMERCE_URL) ?? normalizeBaseUrl(env.MULTI3D_WP_URL);
  if (!baseUrl) return null;
  const graphqlUrl = graphqlEndpoint(baseUrl, env.WOOCOMMERCE_GRAPHQL_PATH);
  if (!graphqlUrl) return null;
  const user = (env.WOOCOMMERCE_API_USERNAME ?? "").trim();
  // Application passwords are shown with spaces; WordPress accepts them with or without.
  const password = (env.WOOCOMMERCE_API_PASSWORD ?? "").replace(/\s+/g, "");
  return {
    baseUrl,
    publicUrl: normalizeBaseUrl(env.WOOCOMMERCE_PUBLIC_URL) ?? normalizeBaseUrl(env.NEXT_PUBLIC_WOOCOMMERCE_URL) ?? baseUrl,
    graphqlUrl,
    auth: user && password ? `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` : null,
    catalogTtlMs: seconds(env.MULTI3D_CATALOG_TTL_SECONDS, 300),
    priceTtlMs: seconds(env.MULTI3D_PRICE_TTL_SECONDS, 60),
    componentTag: (env.MULTI3D_COMPONENT_TAG ?? "").trim() || "konfigurator-komponent",
  };
}
