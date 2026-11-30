import type { NextRequest } from "next/server";
import { pageCatalog } from "@/domain/commerce/catalog";
import { getCatalog } from "@/server/shop/catalog";
import { shopJson, shopRoute } from "@/server/shop/route";

/**
 * GET /api/catalog/products?search=&category=&page=&pageSize= — the configurable furniture products
 * discovered in WooCommerce (published, catalog-visible, with a valid configuration template). Public
 * product data only; internal pricing components and configuration mappings are never listed.
 */
export async function GET(request: NextRequest) {
  return shopRoute(request, { bucket: "catalog", limitPerMinute: 240 }, async (config) => {
    const q = request.nextUrl.searchParams;
    const catalog = await getCatalog(config);
    const page = pageCatalog(catalog.products, {
      search: (q.get("search") ?? "").slice(0, 100),
      category: (q.get("category") ?? "").slice(0, 100),
      page: Number.parseInt(q.get("page") ?? "1", 10) || 1,
      pageSize: Number.parseInt(q.get("pageSize") ?? "24", 10) || 24,
    });
    return shopJson({ ...page, currency: catalog.currency }, 200, {
      "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
      "X-Content-Type-Options": "nosniff",
    });
  });
}
