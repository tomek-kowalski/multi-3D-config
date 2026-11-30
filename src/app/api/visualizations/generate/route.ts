import { NextResponse, type NextRequest } from "next/server";
import { errorJson, guarded, privateJson } from "@/server/http";
import { loadResult, reserve, sessionUsage, settle, storeRequest, storeResult } from "@/server/visualization/budget";
import {
  buildGenerationRequest,
  cacheKey,
  contextJson,
  generationProvider,
  ProviderError,
  RequestBuildError,
  sha256Hex,
  validateOutput,
  type GenerationRequest,
} from "@/server/visualization/generation";
import { productNames, readGenerationInput } from "@/server/visualization/input";
import { canonicalSceneJson } from "@/domain/visualization/scene";
import { calculateCost, DEFAULT_PRESET, estimateTokens, IMAGE_MODEL, PRESETS, RATES, type ReportedUsage } from "@/server/visualization/pricing";
import { PromptUnavailableError } from "@/server/visualization/prompts";

/**
 * Data-driven AI visualization (src/server/visualization/generation.ts).
 *
 * GET  → {available, paid, provider, model, setting, rates, usage}.
 * POST {snapshot, options, camera} → the generated PNG with its receipt in X-Generation-* headers.
 *      Flow: validate input → export and validate the scene → assemble the prompt (mandatory Markdown) →
 *      ledger record (an identical completed generation of the session is reused; an identical one running
 *      is reported as in progress) → one provider call (no retries) → deterministic output validation →
 *      settle with the reported usage → store the result. No image is rendered or uploaded.
 *      Errors: JSON {code} (+ X-Generation-Receipt when a ledger entry exists).
 *
 * The provider call is not cancelled when the browser goes away: it completes (or times out) and is
 * recorded, so a repeated request reuses the paid result instead of paying again.
 */

/** Generous: the docs say complex prompts may take up to 2 minutes. */
const TIMEOUT_MS = 240_000;

export async function GET(request: NextRequest) {
  const provider = generationProvider();
  const preset = PRESETS[DEFAULT_PRESET];
  const base = {
    available: provider !== null,
    paid: provider?.id === "openai",
    provider: provider?.id ?? null,
    model: provider ? (provider.id === "openai" ? IMAGE_MODEL : provider.id) : null,
    setting: { quality: preset.quality, complexity: preset.complexity, width: preset.width, height: preset.height },
    rates: { version: RATES.version, effectiveDate: RATES.effectiveDate, source: RATES.source },
  };
  if (!provider) return privateJson({ ...base, usage: null });
  return guarded(request, { session: "create" }, async (ctx) => privateJson({ ...base, usage: ctx.session ? await sessionUsage(ctx) : null }));
}

function receiptHeaders(r: { id: string; imageHash: string; request: GenerationRequest; providerId: string; model: string; costMicro: number | null; costBasis: string; reused: boolean; usage: unknown; width: number | null; height: number | null; durationMs: number | null }) {
  const cam = r.request.scene.camera;
  return {
    "X-Generation-Receipt": r.id,
    "X-Generation-Image-Sha256": r.imageHash,
    "X-Generation-Scene-Sha256": r.request.sceneHash,
    "X-Generation-Arrangement-Sha256": r.request.arrangementSha256,
    "X-Generation-Prompt-Version": r.request.promptVersion,
    "X-Generation-Context-Sha256": r.request.contextHash,
    "X-Generation-Preset": r.request.api.preset,
    "X-Generation-Provider": r.providerId,
    "X-Generation-Model": r.model.replace(/[^\w.:/-]/g, "").slice(0, 80),
    "X-Generation-Cost-Micro": r.costMicro === null ? "unknown" : String(r.costMicro),
    "X-Generation-Cost-Basis": r.costBasis,
    "X-Generation-Reused": r.reused ? "1" : "0",
    "X-Generation-Duration-Ms": r.durationMs === null ? "" : String(r.durationMs),
    "X-Generation-Camera": Buffer.from(JSON.stringify({ view: cam.view, position: cam.position, target: cam.target, fov: cam.fov })).toString("base64"),
    "X-Generation-Usage": Buffer.from(JSON.stringify(r.usage ?? null)).toString("base64"),
    // Deterministic checks passed; the picture's content is not judged automatically (customer review).
    "X-Generation-Visual-Assessment": "not-performed",
  };
}

const png = (bytes: Uint8Array, headers: Record<string, string>) => new NextResponse(bytes as BodyInit, { status: 200, headers: { "Content-Type": "image/png", ...headers } });

function withReceipt(response: NextResponse, id: string): NextResponse {
  response.headers.set("X-Generation-Receipt", id);
  return response;
}

export async function POST(request: NextRequest) {
  return guarded(request, { session: "require" }, async (ctx) => {
    const provider = generationProvider();
    if (!provider) return errorJson("generation_not_configured", 503);
    const input = await readGenerationInput(request);
    if ("error" in input) return input.error!;

    let generation: GenerationRequest;
    try {
      generation = await buildGenerationRequest({
        arrangement: input.snapshot.snapshot.arrangement,
        arrangementSha256: input.snapshot.arrangementSha256,
        presentation: input.snapshot.snapshot.presentation,
        camera: input.camera,
        options: input.options,
        productNames: await productNames(),
      });
    } catch (error) {
      if (error instanceof PromptUnavailableError) return errorJson("prompt_unavailable", 503);
      if (error instanceof RequestBuildError) return errorJson(error.code.replace(/[^a-z_]/g, "").slice(0, 40) || "invalid_scene", 422);
      throw error;
    }
    const estimate = estimateTokens(generation.prompt.length);

    // Ledger record first: never pay twice for an identical request of this session.
    const reservation = await reserve(ctx, {
      dedupKey: cacheKey(generation),
      model: provider.id === "openai" ? generation.api.model : provider.id,
      preset: generation.api.preset,
      quality: generation.api.quality,
      size: generation.api.size,
      promptVersion: generation.promptVersion,
      contextHash: generation.contextHash,
      sourceHash: generation.sceneHash,
      arrangementSha256: generation.arrangementSha256,
      reservationMicro: estimate.reservationMicro,
      estimateMicro: estimate.costMicro,
      rateVersion: RATES.version,
    });
    if (reservation.kind === "refused") return errorJson(reservation.code, reservation.status === 409 ? 409 : 503);
    if (reservation.kind === "in_flight") return withReceipt(errorJson("generation_in_progress", 409), reservation.id);
    if (reservation.kind === "completed") {
      const stored = await loadResult(ctx, reservation.id);
      const r = reservation.receipt;
      if (!stored || sha256Hex(stored) !== r.resultHash) return withReceipt(errorJson("result_unavailable", 410), reservation.id);
      return png(stored, receiptHeaders({ id: r.id, imageHash: r.resultHash!, request: generation, providerId: provider.id, model: r.model, costMicro: r.costMicro, costBasis: "recorded", reused: true, usage: r.usage, width: r.width, height: r.height, durationMs: null }));
    }

    // Exactly one provider call; what is sent is recorded with the ledger entry first (for inspection).
    const id = reservation.id;
    await storeRequest(ctx, id, { scene: canonicalSceneJson(generation.scene), context: contextJson(generation) });
    const started = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    let usage: ReportedUsage | null = null;
    try {
      const result = await provider.generate(generation, abort.signal);
      usage = result.usage;
      const cost = calculateCost(usage);
      const validation = validateOutput(result, generation.api);
      const resultHash = sha256Hex(result.bytes);
      const durationMs = Date.now() - started;
      const settled = await settle(ctx, id, {
        status: "completed",
        usage,
        costMicro: cost.costMicro,
        costBasis: cost.basis,
        requestId: result.requestId,
        durationMs,
        width: validation.checks.dimensions?.width ?? null,
        height: validation.checks.dimensions?.height ?? null,
        resultHash: validation.ok ? resultHash : null,
        error: validation.ok ? null : "invalid_output",
      });
      // A result that fails the deterministic checks is never shown (it was paid, and is recorded).
      if (!validation.ok) return withReceipt(errorJson("generation_invalid_image", 502), id);
      if (settled) await storeResult(ctx, id, result.bytes);
      const response = png(
        result.bytes,
        receiptHeaders({
          id,
          imageHash: resultHash,
          request: generation,
          providerId: provider.id,
          model: result.model ?? generation.api.model,
          costMicro: cost.costMicro,
          costBasis: cost.basis,
          reused: false,
          usage,
          width: validation.checks.dimensions!.width,
          height: validation.checks.dimensions!.height,
          durationMs,
        }),
      );
      if (!settled) response.headers.set("X-Generation-Settled", "0");
      return response;
    } catch (error) {
      const failure = error instanceof ProviderError ? error : new ProviderError("provider_error", true);
      const partialUsage = (error as { usage?: ReportedUsage | null }).usage ?? null;
      const cost = calculateCost(partialUsage);
      await settle(ctx, id, {
        status: failure.sent ? "unresolved" : "released",
        usage: partialUsage,
        costMicro: cost.costMicro,
        costBasis: cost.basis,
        requestId: failure.requestId,
        durationMs: Date.now() - started,
        width: null,
        height: null,
        resultHash: null,
        error: failure.code,
      });
      return withReceipt(errorJson(abort.signal.aborted ? "generation_timeout" : "generation_failed", abort.signal.aborted ? 504 : 502), id);
    } finally {
      clearTimeout(timer);
    }
  });
}
