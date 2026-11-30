import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { checkSameOrigin, CSRF_HEADER, PRIVATE_HEADERS } from "../http";
import { readShopConfig, type ShopConfig } from "./config";
import { ShopUnavailableError } from "./graphql";

/**
 * Guard of the catalog and pricing routes (they need the shop connection, not a customer session):
 * configuration, same-origin check for POST, a per-address rate limit (every request may reach
 * WooCommerce), and failures as JSON codes without backend details.
 */
const WINDOW_MS = 60_000;
const hits = new Map<string, { count: number; reset: number }>();

function rateLimited(key: string, limit: number): boolean {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.reset <= now) {
    if (hits.size > 10_000) hits.clear();
    hits.set(key, { count: 1, reset: now + WINDOW_MS });
    return false;
  }
  entry.count++;
  return entry.count > limit;
}

function address(request: NextRequest): string {
  const hops = Number.parseInt(process.env.MULTI3D_TRUSTED_PROXY_HOPS ?? "0", 10) || 0;
  const chain = (request.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return chain[chain.length - 1 - hops] ?? chain[0] ?? "local";
}

export function shopJson(body: unknown, status = 200, headers: Record<string, string> = PRIVATE_HEADERS): NextResponse {
  return NextResponse.json(body, { status, headers });
}

export async function shopRoute(
  request: NextRequest,
  options: { readonly bucket: string; readonly limitPerMinute: number },
  handler: (config: ShopConfig) => Promise<NextResponse>,
): Promise<NextResponse> {
  const config = readShopConfig();
  if (!config) return shopJson({ code: "shop_not_configured" }, 503);
  if (request.method !== "GET") {
    const publicUrl = (process.env.MULTI3D_PUBLIC_URL ?? "").trim().replace(/\/+$/, "") || null;
    if (request.headers.get(CSRF_HEADER) !== "1" || !checkSameOrigin(request, { publicUrl } as Parameters<typeof checkSameOrigin>[1])) {
      return shopJson({ code: "forbidden_origin" }, 403);
    }
  }
  if (rateLimited(`${options.bucket}|${address(request)}`, options.limitPerMinute)) return shopJson({ code: "rate_limited" }, 429);
  try {
    return await handler(config);
  } catch (error) {
    if (error instanceof ShopUnavailableError) return shopJson({ code: "shop_unavailable" }, 502);
    console.error("[shop] request failed", error instanceof Error ? error.message : "unknown");
    return shopJson({ code: "internal_error" }, 500);
  }
}
