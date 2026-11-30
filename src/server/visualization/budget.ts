import "server-only";
import type { HandlerContext } from "@/server/http";
import type { ReportedUsage } from "./pricing";

/**
 * Persistent record of paid AI generations: a client of the WordPress plugin's ledger
 * (includes/ai-budget.php, table multi3d_ai_ledger). No spending or rate limits (removed for this
 * short-lived test project); the ledger only prevents paying twice for the same request, records usage
 * and cost, and issues the receipts an accepted AI image is verified against.
 *
 * Any failure to reach or understand the ledger is a refusal: no provider call without a ledger record.
 */

export interface ReservationInput {
  readonly dedupKey: string;
  readonly model: string;
  readonly preset: string;
  readonly quality: string;
  readonly size: string;
  readonly promptVersion: string;
  readonly contextHash: string;
  readonly sourceHash: string;
  readonly arrangementSha256: string;
  readonly reservationMicro: number;
  readonly estimateMicro: number;
  readonly rateVersion: string;
}

export type Reservation =
  | { readonly kind: "reserved"; readonly id: string }
  /** An identical generation of this session already completed: its stored result is reused. */
  | { readonly kind: "completed"; readonly id: string; readonly receipt: Receipt }
  /** An identical generation of this session is in flight. */
  | { readonly kind: "in_flight"; readonly id: string }
  | { readonly kind: "refused"; readonly code: string; readonly status: number };

export interface Receipt {
  readonly id: string;
  readonly status: string;
  readonly model: string;
  readonly preset: string;
  readonly promptVersion: string;
  readonly sourceHash: string;
  readonly arrangementSha256: string;
  readonly resultHash: string | null;
  readonly costMicro: number | null;
  readonly usage: unknown;
  readonly width: number | null;
  readonly height: number | null;
}

export interface Settlement {
  /** completed: the provider answered with an image; unresolved: outcome/usage unknown (reservation kept); released: nothing was sent. */
  readonly status: "completed" | "unresolved" | "released";
  readonly usage: ReportedUsage | null;
  readonly costMicro: number | null;
  readonly costBasis: string;
  readonly requestId: string | null;
  readonly durationMs: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly resultHash: string | null;
  readonly error: string | null;
}

export interface SessionUsage {
  readonly attempts: number;
  readonly successful: number;
  readonly reportedTokens: number;
  readonly calculatedCostMicro: number;
  readonly pendingReservationMicro: number;
  readonly unknownUsage: number;
}

const ID = /^[0-9a-f-]{36}$/;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function receiptOf(d: Record<string, unknown>): Receipt {
  return {
    id: String(d.id),
    status: String(d.status),
    model: String(d.model ?? ""),
    preset: String(d.preset ?? ""),
    promptVersion: String(d.prompt_version ?? ""),
    sourceHash: String(d.source_hash ?? ""),
    arrangementSha256: String(d.arrangement_sha256 ?? ""),
    resultHash: typeof d.result_hash === "string" && d.result_hash ? d.result_hash : null,
    costMicro: num(d.cost_micro),
    usage: d.usage ?? null,
    width: num(d.width),
    height: num(d.height),
  };
}

async function json(response: Response): Promise<Record<string, unknown> | null> {
  const body = (await response.json().catch(() => null)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

export async function reserve(ctx: HandlerContext, input: ReservationInput): Promise<Reservation> {
  let response: Response;
  try {
    response = await ctx.wp({
      method: "POST",
      route: "/multi3d/v1/ai/reserve",
      json: {
        dedup_key: input.dedupKey,
        model: input.model,
        preset: input.preset,
        quality: input.quality,
        size: input.size,
        prompt_version: input.promptVersion,
        context_hash: input.contextHash,
        source_hash: input.sourceHash,
        arrangement_sha256: input.arrangementSha256,
        reservation_micro: input.reservationMicro,
        estimate_micro: input.estimateMicro,
        rate_version: input.rateVersion,
      },
    });
  } catch {
    return { kind: "refused", code: "budget_unavailable", status: 503 };
  }
  const body = await json(response);
  if (!body) return { kind: "refused", code: "budget_unavailable", status: 503 };
  if (response.ok && body.result === "reserved" && typeof body.id === "string" && ID.test(body.id)) return { kind: "reserved", id: body.id };
  if (response.ok && body.result === "completed" && body.receipt && typeof body.receipt === "object") {
    const receipt = receiptOf(body.receipt as Record<string, unknown>);
    if (ID.test(receipt.id)) return { kind: "completed", id: receipt.id, receipt };
  }
  if (response.status === 409 && typeof body.id === "string") return { kind: "in_flight", id: body.id };
  const code = typeof body.code === "string" && /^[a-z_]{2,40}$/.test(body.code) ? body.code : "budget_unavailable";
  return { kind: "refused", code, status: response.ok ? 503 : response.status };
}

/** Records the outcome. Returns false when the ledger did not confirm (the caller reports it). */
export async function settle(ctx: HandlerContext, id: string, s: Settlement): Promise<boolean> {
  try {
    const response = await ctx.wp({
      method: "POST",
      route: `/multi3d/v1/ai/${id}/settle`,
      json: {
        status: s.status,
        usage: s.usage,
        cost_micro: s.costMicro,
        cost_basis: s.costBasis,
        request_id: s.requestId,
        duration_ms: s.durationMs,
        width: s.width,
        height: s.height,
        result_hash: s.resultHash,
        error: s.error,
      },
    });
    return response.ok && (await json(response))?.settled === true;
  } catch {
    return false;
  }
}

/**
 * Stores exactly what is sent to the provider (canonical scene JSON; prompt + API parameters as hashed into
 * the context hash) with the ledger entry, for inspection. Best effort: false when not confirmed.
 */
export async function storeRequest(ctx: HandlerContext, id: string, request: { scene: string; context: string }): Promise<boolean> {
  try {
    const response = await ctx.wp({ method: "POST", route: `/multi3d/v1/ai/${id}/request`, json: request });
    return response.ok && (await json(response))?.stored === true;
  } catch {
    return false;
  }
}

/** Stores the result image (PNG) with its receipt, for reuse by an identical request of the session. */
export async function storeResult(ctx: HandlerContext, id: string, bytes: Uint8Array): Promise<boolean> {
  try {
    const response = await ctx.wp({ method: "POST", route: `/multi3d/v1/ai/${id}/result`, binary: { bytes, contentType: "image/png" } });
    return response.ok && (await json(response))?.stored === true;
  } catch {
    return false;
  }
}

export async function loadResult(ctx: HandlerContext, id: string): Promise<Uint8Array | null> {
  try {
    const response = await ctx.wp({ method: "GET", route: `/multi3d/v1/ai/${id}/result` });
    if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/png")) return null;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  }
}

/** This session's usage (null: the ledger cannot be read). */
export async function sessionUsage(ctx: HandlerContext): Promise<SessionUsage | null> {
  try {
    const response = await ctx.wp({ method: "GET", route: "/multi3d/v1/ai/usage" });
    const d = response.ok ? await json(response) : null;
    if (!d) return null;
    return {
      attempts: num(d.attempts) ?? 0,
      successful: num(d.successful) ?? 0,
      reportedTokens: num(d.reported_tokens) ?? 0,
      calculatedCostMicro: num(d.calculated_cost_micro) ?? 0,
      pendingReservationMicro: num(d.pending_reservation_micro) ?? 0,
      unknownUsage: num(d.unknown_usage) ?? 0,
    };
  } catch {
    return null;
  }
}
