import type { NextRequest } from "next/server";
import { readBffConfig } from "@/server/config";
import { isToken } from "@/server/crypto";
import { readJson } from "@/server/http";
import { buildCartForm, requiredConfirmations } from "@/server/shop/cartTransfer";
import { evaluateArrangement } from "@/server/shop/evaluate";
import { shopJson, shopRoute } from "@/server/shop/route";

/**
 * POST /api/cart/prepare {arrangement, accepted: ["moduleId:confirmationId"], quoteClaim?} — immediately
 * before the cart transfer: rebuilds the order from the arrangement, re-reads current prices and stock
 * from WooCommerce (no cache) and, only when the whole arrangement can be bought, returns the signed
 * form the browser posts to WooCommerce. Otherwise 409 with the evaluation (the customer is offered the
 * sales enquiry; nothing is added to any cart).
 */
export async function POST(request: NextRequest) {
  return shopRoute(request, { bucket: "cart", limitPerMinute: 20 }, async (config) => {
    const bff = readBffConfig();
    if (!bff) return shopJson({ code: "backend_not_configured" }, 503);
    const body = await readJson(request, 600_000);
    if (!body) return shopJson({ code: "invalid_request" }, 400);
    const result = await evaluateArrangement(config, body.arrangement, { fresh: true });
    if (!result.ok) return shopJson({ code: result.code, issues: result.issues }, result.status);
    const { evaluation } = result;
    if (evaluation.decision !== "cart") return shopJson({ code: evaluation.decision === "unknown" ? "shop_unavailable" : "not_purchasable", evaluation }, 409);
    const accepted = Array.isArray(body.accepted) ? body.accepted.filter((a): a is string => typeof a === "string" && a.length < 200) : [];
    const missing = requiredConfirmations(result.order).filter((key) => !accepted.includes(key));
    if (missing.length > 0) return shopJson({ code: "confirmations_required", missing, evaluation }, 422);
    const quoteClaim = isToken(body.quoteClaim) ? body.quoteClaim : null;
    const form = buildCartForm({
      secret: bff.secret,
      publicShopUrl: config.publicUrl,
      arrangement: result.arrangement,
      order: result.order,
      evaluation,
      acceptedConfirmations: requiredConfirmations(result.order),
      quoteClaim,
    });
    return shopJson({ form: { action: form.action, fields: form.fields }, transferId: form.transferId, evaluation });
  });
}
