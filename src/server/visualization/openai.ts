import "server-only";
import { deflateSync } from "node:zlib";
import type { GeneratedImage, GenerationRequest, ImageGenerationProvider } from "./generation";
import { ProviderError } from "./generation";
import { IMAGE_GENERATION_ENDPOINT, parseUsage } from "./pricing";

/**
 * OpenAI Images API — image generation (POST /v1/images/generations, JSON): text-to-image from the
 * assembled prompt (permanent instructions + structured scene), with the server-resolved model, quality,
 * complexity and size. One HTTP request per generation: no retries, no streaming, no partial images. The
 * API key is read from the server environment and only ever placed in the Authorization header; it is
 * never logged, returned or included in errors.
 */

const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;

export function createOpenAiProvider(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): ImageGenerationProvider | null {
  const key = (env.OPENAI_API_KEY ?? "").trim();
  if (!key) return null;
  return {
    id: "openai",
    async generate(request: GenerationRequest, signal: AbortSignal): Promise<GeneratedImage> {
      const body = {
        model: request.api.model,
        prompt: request.prompt,
        quality: request.api.quality,
        complexity: request.api.complexity,
        size: request.api.size,
        n: request.api.n,
        output_format: request.api.outputFormat,
        stream: false,
      };
      let response: Response;
      try {
        response = await fetchImpl(IMAGE_GENERATION_ENDPOINT, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
          cache: "no-store",
        });
      } catch {
        // Aborted or network failure: the request may have been received — outcome unknown.
        throw new ProviderError(signal.aborted ? "provider_timeout" : "provider_unreachable", true);
      }
      const requestId = response.headers.get("x-request-id");
      if (Number(response.headers.get("content-length") ?? "0") > MAX_RESPONSE_BYTES) throw new ProviderError("provider_response_too_large", true, response.status, requestId);
      const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok || !json) {
        const error = (json?.error ?? null) as { code?: unknown; type?: unknown } | null;
        const code = typeof error?.code === "string" ? error.code : typeof error?.type === "string" ? error.type : "provider_error";
        // An error answer may still have been billed (unknown): recorded as unresolved by the caller.
        throw new ProviderError(`provider_${code}`.slice(0, 60).replace(/[^a-z0-9_]/gi, "_"), true, response.status, requestId);
      }
      const data = Array.isArray(json.data) ? (json.data as Record<string, unknown>[]) : [];
      const b64 = typeof data[0]?.b64_json === "string" ? data[0].b64_json : null;
      const usage = parseUsage(json.usage);
      if (!b64) throw Object.assign(new ProviderError("provider_no_image", true, response.status, requestId), { usage });
      return {
        bytes: new Uint8Array(Buffer.from(b64, "base64")),
        contentType: "image/png",
        model: typeof json.model === "string" ? json.model : request.api.model,
        usage,
        requestId,
      };
    },
  };
}

// ------------------------------------------------------------------------------------------- mock

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** A valid RGB PNG of the given size: a neutral vertical gradient (test image, clearly not a photograph). */
export function placeholderPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const v = 200 - Math.round((y / height) * 60);
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    raw.fill(v, row + 1, row + 1 + width * 3);
  }
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]),
  );
}

/**
 * Free local stand-in (VISUALIZATION_AI_MOCK=1, VISUALIZATION_AI_PROVIDER=mock-local) to verify the
 * interface without paid calls: it returns a plain gradient PNG of the requested size and reports zero
 * mock usage, clearly labelled as model "mock-local". Never registered for a paid deployment.
 */
export function createMockProvider(): ImageGenerationProvider {
  return {
    id: "mock-local",
    async generate(request: GenerationRequest, signal: AbortSignal): Promise<GeneratedImage> {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (signal.aborted) throw new ProviderError("provider_timeout", false);
      const [w, h] = request.api.size.split("x").map(Number);
      return {
        bytes: placeholderPng(w, h),
        contentType: "image/png",
        model: "mock-local",
        usage: parseUsage({ input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { text_tokens: 0, image_tokens: 0 }, output_tokens_details: { image_tokens: 0 } }),
        requestId: "mock-local",
      };
    },
  };
}
