import { fail, ok, type Result } from "@/domain/shared/issues";
import { toSnapshotDocument, type Snapshot } from "@/domain/sharing/snapshot";
import type { EnhancementOptions } from "@/domain/visualization/enhancement";
import { CSRF_HEADER, type BffClient } from "./bff";

/**
 * Browser side of the data-driven AI visualization. The browser sends the configuration snapshot, the
 * styling options and the chosen camera to the configurator's own server; the server builds the scene,
 * the prompt and calls the provider. Nothing is rendered or uploaded, and no API parameter is chosen
 * here. Credentials, model, prompt and the generation ledger are all on the server.
 */

/** Which camera to photograph from (planned on the server from the arrangement). */
export type CameraChoice =
  | { readonly kind: "view"; readonly view: "auto" | "front-right" | "front-left" | "front" }
  | { readonly kind: "current" }
  | { readonly kind: "coverage"; readonly moduleIds: readonly string[]; readonly azimuthDeg: number; readonly elevationDeg: number };

export interface SessionUsage {
  readonly attempts: number;
  readonly successful: number;
  readonly reportedTokens: number;
  readonly calculatedCostMicro: number;
  readonly pendingReservationMicro: number;
  readonly unknownUsage: number;
}

export interface GenerationStatus {
  readonly available: boolean;
  /** A paid provider (false: none, or the free local mock). */
  readonly paid: boolean;
  readonly provider: string | null;
  readonly model: string | null;
  readonly usage: SessionUsage | null;
}

const UNAVAILABLE: GenerationStatus = { available: false, paid: false, provider: null, model: null, usage: null };
const BASE = "/api/visualizations/generate";

export async function generationStatus(backend: BffClient): Promise<GenerationStatus> {
  try {
    const response = await backend.fetch(`${backend.baseUrl}${BASE}`, { method: "GET", credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return UNAVAILABLE;
    const d = (await response.json().catch(() => null)) as Partial<GenerationStatus> | null;
    if (!d || d.available !== true) return UNAVAILABLE;
    return { available: true, paid: d.paid === true, provider: typeof d.provider === "string" ? d.provider : null, model: typeof d.model === "string" ? d.model : null, usage: d.usage ?? null };
  } catch {
    return UNAVAILABLE;
  }
}

export interface TokenEstimate {
  readonly textInputTokens: number;
  readonly imageInputTokens: number;
  readonly imageOutputTokens: number;
  readonly totalTokens: number;
  readonly costMicro: number;
  readonly reservationMicro: number;
}

export interface Estimate {
  readonly quality: string;
  readonly size: string;
  readonly count: number;
  readonly perImage: TokenEstimate & { readonly basis: Record<string, string> };
  readonly combined: TokenEstimate;
}

const body = (snapshot: Snapshot, options: EnhancementOptions, camera: CameraChoice) =>
  JSON.stringify({ snapshot: toSnapshotDocument(snapshot), options, camera });

/** Estimate for `count` generations of the actually assembled prompt (server side; no paid request). */
export async function estimateGeneration(
  snapshot: Snapshot,
  options: EnhancementOptions,
  camera: CameraChoice,
  count: number,
  backend: BffClient,
  signal?: AbortSignal,
): Promise<Result<Estimate>> {
  try {
    const response = await backend.fetch(`${backend.baseUrl}${BASE}/estimate?count=${count}`, {
      method: "POST",
      headers: { [CSRF_HEADER]: "1", "Content-Type": "application/json" },
      body: body(snapshot, options, camera),
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    const d = (await response.json().catch(() => null)) as Estimate | null;
    if (!response.ok || !d || !d.perImage) return fail({ code: "generation_estimate_unavailable" });
    return ok(d);
  } catch {
    return fail({ code: "generation_estimate_unavailable" });
  }
}

/** What the server returned with a generated image (its receipt). */
export interface GeneratedResult {
  readonly image: Blob;
  readonly receiptId: string;
  readonly imageHash: string;
  readonly sceneHash: string;
  readonly arrangementSha256: string;
  readonly promptVersion: string;
  readonly contextHash: string;
  readonly preset: string;
  readonly provider: string;
  readonly model: string | null;
  /** µUSD calculated from reported usage; null: unknown (never zero by default). */
  readonly costMicro: number | null;
  /** true: an identical earlier generation of this session was reused (no new cost). */
  readonly reused: boolean;
  readonly durationMs: number | null;
  /** The scene camera the photograph was generated for (mm, room frame). */
  readonly camera: { readonly view: string; readonly position: readonly number[]; readonly target: readonly number[]; readonly fov: number } | null;
}

const CODES = new Set([
  "generation_not_configured",
  "generation_failed",
  "generation_timeout",
  "generation_invalid_image",
  "generation_in_progress",
  "budget_unavailable",
  "prompt_unavailable",
  "result_unavailable",
  "invalid_camera",
]);

/** One generation from the snapshot (no image is sent). */
export async function generateVisualization(
  snapshot: Snapshot,
  options: EnhancementOptions,
  camera: CameraChoice,
  backend: BffClient,
  signal?: AbortSignal,
): Promise<Result<GeneratedResult>> {
  let response: Response;
  try {
    response = await backend.fetch(`${backend.baseUrl}${BASE}`, {
      method: "POST",
      headers: { [CSRF_HEADER]: "1", "Content-Type": "application/json" },
      body: body(snapshot, options, camera),
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
  } catch {
    if (signal?.aborted) return fail({ code: "generation_cancelled" });
    return fail({ code: "generation_unreachable" });
  }
  const h = (name: string) => response.headers.get(`x-generation-${name}`) ?? "";
  if (response.ok && (response.headers.get("content-type") ?? "") === "image/png") {
    const cost = h("cost-micro");
    const duration = h("duration-ms");
    let camera: GeneratedResult["camera"] = null;
    try {
      camera = h("camera") ? (JSON.parse(atob(h("camera"))) as GeneratedResult["camera"]) : null;
    } catch {
      camera = null;
    }
    return ok({
      image: await response.blob(),
      receiptId: h("receipt"),
      imageHash: h("image-sha256"),
      sceneHash: h("scene-sha256"),
      arrangementSha256: h("arrangement-sha256"),
      promptVersion: h("prompt-version"),
      contextHash: h("context-sha256"),
      preset: h("preset"),
      provider: h("provider") || "unknown",
      model: h("model") || null,
      costMicro: /^\d+$/.test(cost) ? Number(cost) : null,
      reused: h("reused") === "1",
      durationMs: /^\d+$/.test(duration) ? Number(duration) : null,
      camera,
    });
  }
  const data = (await response.json().catch(() => null)) as { code?: unknown } | null;
  const code = typeof data?.code === "string" && CODES.has(data.code) ? data.code : "generation_failed";
  return fail({ code: code.startsWith("generation_") ? code : `generation_${code}`, params: { status: response.status } });
}

/** "$0.04872" (USD, five decimals) from µUSD. */
export function usd(micro: number): string {
  return `$${(micro / 1_000_000).toFixed(5)}`;
}
