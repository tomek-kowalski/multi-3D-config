import "server-only";
import { randomUUID } from "node:crypto";
import type { ArrangementEvaluation } from "@/domain/commerce/availability";
import { ORDER_FORMAT, type OrderPayload } from "@/domain/commerce/order";
import { toArrangementDocument } from "@/domain/serialization/arrangementJson";
import type { Arrangement } from "@/domain/arrangement/types";
import { hmacHex } from "../crypto";

/**
 * The cart hand-off (wordpress/multi3d-configurator, ?multi3d-cart=1). The browser posts this form as a
 * top-level navigation, so the lines land in the customer's own WooCommerce session (guest checkout,
 * existing cart contents kept). The payload is built and signed here, from the order this server rebuilt
 * and priced; the plugin rejects unsigned, altered, expired or replayed payloads, adds all lines or none,
 * and lets WooCommerce validate stock and price again. The browser cannot change SKUs, quantities or the
 * configuration metadata without breaking the signature.
 *
 * Signature: hex HMAC-SHA256(MULTI3D_BFF_SECRET, "multi3d-cart-v2\n" + payload JSON), over the exact
 * JSON text that is posted.
 */
export const CART_SIGNATURE_VERSION = "multi3d-cart-v2";
export const CART_SCHEMA_VERSION = 2;
export const CART_TRANSFER_TTL_SECONDS = 15 * 60;

export interface CartForm {
  readonly action: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly transferId: string;
}

export function signCartPayload(secret: string, json: string): string {
  return hmacHex(secret, `${CART_SIGNATURE_VERSION}\n${json}`);
}

export function buildCartForm(input: {
  secret: string;
  publicShopUrl: string;
  arrangement: Arrangement;
  order: OrderPayload;
  evaluation: ArrangementEvaluation;
  acceptedConfirmations: readonly string[];
  quoteClaim?: string | null;
  now?: Date;
}): CartForm {
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const transferId = randomUUID();
  const payload = {
    format: ORDER_FORMAT,
    schemaVersion: CART_SCHEMA_VERSION,
    transferId,
    issuedAt,
    expiresAt: issuedAt + CART_TRANSFER_TTL_SECONDS,
    currency: input.evaluation.currency,
    /** Informational: WooCommerce prices the cart itself. */
    expectedTotalMinor: input.evaluation.totalMinor,
    modules: input.order.modules.map((m) => ({
      moduleId: m.moduleId,
      typeId: m.typeId,
      ...(m.productSku ? { productSku: m.productSku } : {}),
      summary: m.summary,
      items: m.items.map((i) => ({ sku: i.sku, quantity: i.quantity, ...(i.note ? { note: i.note } : {}) })),
    })),
    acceptedConfirmations: [...input.acceptedConfirmations].sort(),
    arrangement: toArrangementDocument(input.arrangement),
    ...(input.quoteClaim ? { quoteClaim: input.quoteClaim } : {}),
  };
  const json = JSON.stringify(payload);
  return {
    action: `${input.publicShopUrl}/?multi3d-cart=1`,
    fields: { multi3d_order: json, multi3d_signature: signCartPayload(input.secret, json) },
    transferId,
  };
}

/** Confirmation keys "moduleId:confirmationId" the order requires. */
export function requiredConfirmations(order: OrderPayload): string[] {
  return order.modules.flatMap((m) => m.confirmations.map((c) => `${m.moduleId}:${c.id}`));
}
