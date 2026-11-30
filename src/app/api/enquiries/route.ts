import type { NextRequest } from "next/server";
import { UUID_V4_PATTERN } from "@/server/crypto";
import { errorJson, guarded, privateJson, publicBase, readJson, relayJson } from "@/server/http";
import { canonicalSnapshot, newShareToken, shareUrl } from "@/server/snapshots";
import { getCatalog } from "@/server/shop/catalog";
import { readShopConfig } from "@/server/shop/config";
import { enquiryText, parseContact } from "@/server/shop/enquiry";
import { evaluateArrangement } from "@/server/shop/evaluate";
import { toSnapshotDocument } from "@/domain/sharing/snapshot";

/**
 * POST /api/enquiries {arrangement, contact, idempotencyKey, quoteId?} — "Przekaż do działu sprzedaży".
 * Re-reads prices and availability (no cache), stores an immutable configuration snapshot (the link the
 * sales department opens) and hands the enquiry to WordPress, which stores it as a record in
 * "Zapytania z konfiguratora" (no e-mail is sent). `idempotencyKey` (UUID v4, one per submitted form): a
 * retry or a double click returns the first enquiry instead of storing a second one. The customer sees a
 * confirmation only after WordPress has stored it.
 */
export async function POST(request: NextRequest) {
  return guarded(request, { session: "create" }, async (ctx) => {
    const shop = readShopConfig();
    if (!shop) return errorJson("shop_not_configured", 503);
    const body = await readJson(request, 600_000);
    if (!body) return errorJson("invalid_request", 400);
    const contact = parseContact(body.contact);
    if (!contact) return errorJson("invalid_contact", 422);
    const key = typeof body.idempotencyKey === "string" && UUID_V4_PATTERN.test(body.idempotencyKey) ? body.idempotencyKey : null;
    if (!key) return errorJson("invalid_request", 400);
    const quoteId = typeof body.quoteId === "string" && UUID_V4_PATTERN.test(body.quoteId) ? body.quoteId : null;

    const result = await evaluateArrangement(shop, body.arrangement, { fresh: true });
    if (!result.ok) return privateJson({ code: result.code, issues: result.issues }, result.status);
    const snapshot = canonicalSnapshot(toSnapshotDocument({ arrangement: result.arrangement, presentation: {} }));
    if (!snapshot) return errorJson("snapshot_invalid", 422);
    const { token, tokenHash } = newShareToken();
    const configurationUrl = shareUrl(publicBase(ctx), token);
    const catalog = await getCatalog(shop).catch(() => null);
    const products = new Map((catalog?.products ?? []).map((p) => [p.sku, p]));

    const response = await ctx.wp({
      method: "POST",
      route: "/multi3d/v1/enquiries",
      json: {
        idempotency_key: key,
        quote_id: quoteId,
        contact,
        share: { token_hash: tokenHash, snapshot: snapshot.json, schema_version: snapshot.schemaVersion },
        configuration_url: configurationUrl,
        decision: result.evaluation.decision,
        total_minor: result.evaluation.totalMinor,
        currency: result.evaluation.currency,
        // The plugin inserts the quotation number (owned quotation only) where the text says {{quote}}.
        text: enquiryText({ contact, order: result.order, evaluation: result.evaluation, products, configurationUrl, quoteNumber: "{{quote}}" }),
        evaluation: result.evaluation,
        modules: result.order.modules.map((m) => ({ moduleId: m.moduleId, typeId: m.typeId, productSku: m.productSku ?? null, items: m.items })),
      },
    });
    if (!response.ok) return relayJson(response);
    const stored = (await response.json()) as { number?: string; duplicate?: boolean };
    return privateJson({ number: stored.number ?? null, duplicate: stored.duplicate === true, evaluation: result.evaluation }, stored.duplicate ? 200 : 201);
  });
}
