import "server-only";

/**
 * The ONE server-side configuration of AI visualization: model, endpoint, API parameters, token-estimation
 * rules and pricing rates with their effective date and source. The browser sends no API parameter.
 *
 * Money is integer nano-US-dollars per token (rates) and integer micro-US-dollars (amounts; 1 USD =
 * 1 000 000 µUSD), so no floating-point money is ever stored or compared.
 *
 * Generation is text-to-image from the structured scene (no image is rendered or uploaded):
 * POST /v1/images/generations — supported for this model per
 * https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst (read 2026-11-30).
 */

export const IMAGE_MODEL = "gpt-image-2.6-sunburst";
export const IMAGE_GENERATION_ENDPOINT = "https://api.openai.com/v1/images/generations";

/**
 * Rates of IMAGE_MODEL, per token, in nano-USD (USD per 1M tokens × 1000).
 * Source: https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst — read 2026-11-30.
 * Cached rates are applied only if the provider actually reports cached tokens.
 */
export const RATES = {
  version: "openai-gpt-image-2.6-sunburst-2026-11-30",
  effectiveDate: "2026-11-30",
  source: "https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst",
  textInputNano: 5_000,
  cachedTextInputNano: 1_250,
  imageInputNano: 8_000,
  cachedImageInputNano: 2_000,
  imageOutputNano: 30_000,
  /** Image models are not documented to produce text output; priced as image output (conservative). */
  textOutputNano: 30_000,
} as const;

/** The single generation setting (the id is kept for the ledger and receipts). */
export type PresetId = "detail";

export interface QualityPreset {
  readonly id: PresetId;
  readonly quality: "high";
  readonly complexity: "high";
  readonly width: number;
  readonly height: number;
  /** Architecture-review planning estimate of image output tokens at high / 2048×1152 (not a measurement). */
  readonly estimatedOutputTokens: number;
  /** Conservative upper bound of output tokens recorded as the reservation. */
  readonly reserveOutputTokens: number;
}

/**
 * Highest documented production quality: `quality: "high"` (xhigh/max are documented in the API reference
 * only for the 2.5 models, so they are not used), `complexity: "high"` (the documented default, stated
 * explicitly), 16:9 at 2048×1152 (multiple of 16, below the 2560×1440 threshold the docs call experimental
 * for custom sizes). Not downgraded to reduce cost.
 */
export const PRESETS: Readonly<Record<PresetId, QualityPreset>> = {
  detail: { id: "detail", quality: "high", complexity: "high", width: 2048, height: 1152, estimatedOutputTokens: 1_413, reserveOutputTokens: 8_000 },
};

export const DEFAULT_PRESET: PresetId = "detail";

/** Fixed request parameters (never from the browser). Streaming and partial images are never requested. */
export const FIXED_PARAMETERS = { n: 1, outputFormat: "png", stream: false } as const;

/**
 * Estimation rules. No tokenizer is documented for IMAGE_MODEL:
 * - text input: ~4 characters per token of the assembled prompt (approximation);
 * - image input: none (text-to-image);
 * - image output: the review's planning estimate for high quality at 2048×1152.
 */
export const ESTIMATION = { charsPerTextToken: 4, reserveTextFactor: 1.5 } as const;

/** Longest assembled prompt accepted (characters; the API allows 32 000). */
export const MAX_PROMPT_CHARS = 30_000;

export interface TokenEstimate {
  readonly textInputTokens: number;
  readonly imageInputTokens: number;
  readonly imageOutputTokens: number;
  readonly totalTokens: number;
  /** Estimated cost (µUSD) — not a guarantee. */
  readonly costMicro: number;
  /** Conservative maximum recorded with the ledger entry (µUSD). */
  readonly reservationMicro: number;
  readonly basis: { readonly textInput: "approximate"; readonly imageInput: "none"; readonly imageOutput: "review_estimate" };
}

const microFromNano = (nano: number) => Math.ceil(nano / 1000);

export function estimateTokens(promptChars: number, preset: QualityPreset = PRESETS[DEFAULT_PRESET]): TokenEstimate {
  const textInputTokens = Math.ceil(promptChars / ESTIMATION.charsPerTextToken);
  const imageOutputTokens = preset.estimatedOutputTokens;
  const costNano = textInputTokens * RATES.textInputNano + imageOutputTokens * RATES.imageOutputNano;
  const reserveNano = Math.ceil(textInputTokens * ESTIMATION.reserveTextFactor) * RATES.textInputNano + preset.reserveOutputTokens * RATES.imageOutputNano;
  return {
    textInputTokens,
    imageInputTokens: 0,
    imageOutputTokens,
    totalTokens: textInputTokens + imageOutputTokens,
    costMicro: microFromNano(costNano),
    reservationMicro: microFromNano(reserveNano),
    basis: { textInput: "approximate", imageInput: "none", imageOutput: "review_estimate" },
  };
}

/** Usage as reported by the provider (every field may be missing: then it is unknown, never zero). */
export interface ReportedUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly textInputTokens: number | null;
  readonly imageInputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly imageOutputTokens: number | null;
  readonly textOutputTokens: number | null;
}

const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** Reads `usage` of an Images API response (input_tokens_details / output_tokens_details when present). */
export function parseUsage(data: unknown): ReportedUsage | null {
  if (!data || typeof data !== "object") return null;
  const u = data as Record<string, unknown>;
  const inDetails = (u.input_tokens_details ?? {}) as Record<string, unknown>;
  const outDetails = (u.output_tokens_details ?? {}) as Record<string, unknown>;
  const usage: ReportedUsage = {
    inputTokens: int(u.input_tokens),
    outputTokens: int(u.output_tokens),
    totalTokens: int(u.total_tokens),
    textInputTokens: int(inDetails.text_tokens),
    imageInputTokens: int(inDetails.image_tokens),
    cachedInputTokens: int(inDetails.cached_tokens),
    imageOutputTokens: int(outDetails.image_tokens),
    textOutputTokens: int(outDetails.text_tokens),
  };
  return Object.values(usage).every((v) => v === null) ? null : usage;
}

export interface CalculatedCost {
  /** µUSD calculated from reported tokens × RATES; null when the usage does not allow a calculation. */
  readonly costMicro: number | null;
  /** "detailed": per-modality tokens; "aggregate": totals only, priced at the higher rate per side (inferred); "unknown". */
  readonly basis: "detailed" | "aggregate" | "unknown";
  readonly rateVersion: string;
}

/**
 * Cost from reported usage. Detailed counts are priced per modality; with aggregate counts only, input is
 * priced as image input and output as image output (the higher rates: an upper bound, marked inferred).
 * Cached tokens are priced at the cached rate only when reported, split proportionally (inferred).
 */
export function calculateCost(usage: ReportedUsage | null): CalculatedCost {
  if (!usage) return { costMicro: null, basis: "unknown", rateVersion: RATES.version };
  const detailed = usage.textInputTokens !== null && usage.imageInputTokens !== null && (usage.imageOutputTokens !== null || usage.outputTokens !== null);
  if (detailed) {
    const text = usage.textInputTokens!;
    const image = usage.imageInputTokens!;
    const cached = Math.min(usage.cachedInputTokens ?? 0, text + image);
    const cachedText = text + image > 0 ? Math.round((cached * text) / (text + image)) : 0;
    const cachedImage = cached - cachedText;
    const imageOut = usage.imageOutputTokens ?? usage.outputTokens! - (usage.textOutputTokens ?? 0);
    const nano =
      (text - cachedText) * RATES.textInputNano +
      cachedText * RATES.cachedTextInputNano +
      (image - cachedImage) * RATES.imageInputNano +
      cachedImage * RATES.cachedImageInputNano +
      imageOut * RATES.imageOutputNano +
      (usage.textOutputTokens ?? 0) * RATES.textOutputNano;
    return { costMicro: microFromNano(nano), basis: "detailed", rateVersion: RATES.version };
  }
  if (usage.inputTokens !== null && usage.outputTokens !== null) {
    const nano = usage.inputTokens * RATES.imageInputNano + usage.outputTokens * RATES.imageOutputNano;
    return { costMicro: microFromNano(nano), basis: "aggregate", rateVersion: RATES.version };
  }
  return { costMicro: null, basis: "unknown", rateVersion: RATES.version };
}
