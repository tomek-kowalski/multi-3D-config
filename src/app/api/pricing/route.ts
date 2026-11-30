import type { NextRequest } from "next/server";
import { readJson } from "@/server/http";
import { evaluateArrangement } from "@/server/shop/evaluate";
import { shopJson, shopRoute } from "@/server/shop/route";

/**
 * POST /api/pricing {arrangement, fresh?} — current WooCommerce gross prices and availability of the
 * complete arrangement. The order lines are rebuilt on the server from the arrangement document. Display
 * data may come from a short cache; `fresh: true` (opening the order summary) reads WooCommerce directly.
 */
export async function POST(request: NextRequest) {
  return shopRoute(request, { bucket: "pricing", limitPerMinute: 60 }, async (config) => {
    const body = await readJson(request, 600_000);
    if (!body) return shopJson({ code: "invalid_request" }, 400);
    const result = await evaluateArrangement(config, body.arrangement, { fresh: body.fresh === true });
    if (!result.ok) return shopJson({ code: result.code, issues: result.issues }, result.status);
    return shopJson({ evaluation: result.evaluation });
  });
}
