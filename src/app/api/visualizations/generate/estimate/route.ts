import type { NextRequest } from "next/server";
import { errorJson, guarded, privateJson } from "@/server/http";
import { sessionUsage } from "@/server/visualization/budget";
import { buildGenerationRequest, RequestBuildError } from "@/server/visualization/generation";
import { productNames, readGenerationInput } from "@/server/visualization/input";
import { DEFAULT_PRESET, estimateTokens, PRESETS, RATES } from "@/server/visualization/pricing";
import { PromptUnavailableError } from "@/server/visualization/prompts";

/**
 * POST /api/visualizations/generate/estimate?count=1|2 {snapshot, options, camera} → the estimate of the
 * actually assembled prompt (scene included) for `count` generations, and this session's usage.
 * Calculated locally: no paid request, nothing rendered.
 */
export async function POST(request: NextRequest) {
  return guarded(request, { session: "create" }, async (ctx) => {
    const count = Number(new URL(request.url).searchParams.get("count") ?? "1");
    if (count !== 1 && count !== 2) return errorJson("invalid_count", 422);
    const input = await readGenerationInput(request);
    if ("error" in input) return input.error!;
    let prompt: string;
    let sceneHash: string;
    let promptVersion: string;
    try {
      const built = await buildGenerationRequest({
        arrangement: input.snapshot.snapshot.arrangement,
        arrangementSha256: input.snapshot.arrangementSha256,
        presentation: input.snapshot.snapshot.presentation,
        camera: input.camera,
        options: input.options,
        productNames: await productNames(),
      });
      ({ prompt, sceneHash, promptVersion } = built);
    } catch (error) {
      if (error instanceof PromptUnavailableError) return errorJson("prompt_unavailable", 503);
      if (error instanceof RequestBuildError) return errorJson(error.code.replace(/[^a-z_]/g, "").slice(0, 40) || "invalid_scene", 422);
      throw error;
    }
    const preset = PRESETS[DEFAULT_PRESET];
    const per = estimateTokens(prompt.length, preset);
    return privateJson({
      quality: preset.quality,
      size: `${preset.width}x${preset.height}`,
      count,
      promptVersion,
      sceneHash,
      promptChars: prompt.length,
      perImage: per,
      combined: {
        textInputTokens: per.textInputTokens * count,
        imageInputTokens: 0,
        imageOutputTokens: per.imageOutputTokens * count,
        totalTokens: per.totalTokens * count,
        costMicro: per.costMicro * count,
        reservationMicro: per.reservationMicro * count,
      },
      rates: { version: RATES.version, effectiveDate: RATES.effectiveDate },
      usage: ctx.session ? await sessionUsage(ctx) : null,
    });
  });
}
