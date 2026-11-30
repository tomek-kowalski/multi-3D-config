import type { QuoteRendering } from "@/services/quotation";
import type { PhotoViewId } from "./photoCamera";
import type { PhotoProgress } from "./photoEngine";
import { renderingMetadata, type PhotoRenderer } from "./photoService";
import type { PhotoSettings } from "./photoSettings";

/** JPEG copy of an image for the PDF (same pixels, smaller file). */
export async function blobToJpegDataUrl(blob: Blob, quality = 0.9): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    ctx.drawImage(bitmap, 0, 0);
    return canvas.toDataURL("image/jpeg", quality);
  } finally {
    bitmap.close();
  }
}

export interface DecodedImage {
  readonly png: Blob;
  readonly jpegDataUrl: string;
  readonly width: number;
  readonly height: number;
}

/**
 * Any image the browser can decode (an AI provider's PNG, JPEG or WebP) as the quotation's formats: a
 * PNG for storage and a JPEG for the PDF, with its pixel size.
 */
export async function decodeToQuoteImage(blob: Blob, quality = 0.9): Promise<DecodedImage> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    ctx.drawImage(bitmap, 0, 0);
    const png =
      blob.type === "image/png"
        ? blob
        : await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png"));
    return { png, jpegDataUrl: canvas.toDataURL("image/jpeg", quality), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

export interface CaptureOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: PhotoProgress) => void;
  /** One chosen camera view; absent: the least occluded one. */
  readonly view?: Exclude<PhotoViewId, "coverage">;
  /** A complementary coverage view framed on these modules (planCoverage). */
  readonly coverage?: { readonly moduleIds: readonly string[]; readonly azimuthDeg: number; readonly elevationDeg: number };
  /** Exactly this camera (metres): the reference rendering of an AI photograph. */
  readonly camera?: { readonly position: readonly number[]; readonly target: readonly number[]; readonly fov: number };
}

/**
 * One rendering from the local photorealistic pipeline: the comparison reference of an AI photograph
 * (internal; never a gallery entry or a quotation image): PNG + JPEG + metadata.
 */
export function visualizationCapture(
  renderer: PhotoRenderer,
  settings?: Partial<PhotoSettings>,
  toJpeg: (blob: Blob) => Promise<string> = blobToJpegDataUrl,
): (options?: CaptureOptions) => Promise<QuoteRendering> {
  return async (options = {}) => {
    const [photo] = await renderer({ count: 1, view: options.view, coverage: options.coverage, camera: options.camera, settings, signal: options.signal, onProgress: options.onProgress });
    if (!photo) throw Object.assign(new Error("no image"), { code: "failed" });
    return { png: photo.blob, jpegDataUrl: await toJpeg(photo.blob), meta: renderingMetadata(photo) };
  };
}
