"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { PHOTO_VIEWS, planCoverage, type PhotoViewId } from "@/components/three/photo/photoCamera";
import { getPhotoRenderer, prewarmPhotoRenderer } from "@/components/three/photo/photoService";
import { DEFAULT_PHOTO_SETTINGS } from "@/components/three/photo/photoSettings";
import { decodeToQuoteImage, visualizationCapture } from "@/components/three/photo/quoteCapture";
import { fail, type Result } from "@/domain/shared/issues";
import { arrangementKey } from "@/domain/sharing/snapshot";
import { ENHANCEMENT_CHOICES, MAX_INSTRUCTIONS, type EnhancementChoiceField } from "@/domain/visualization/enhancement";
import { useT, type MessageKey } from "@/i18n";
import { browserBff } from "@/services/bff";
import { MAX_GALLERY_IMAGES } from "@/services/quotation";
import { captureSnapshot } from "@/services/sharing";
import { estimateGeneration, generateVisualization, generationStatus, usd, type CameraChoice, type Estimate, type GenerationStatus } from "@/services/visualization";
import { useArrangementStore } from "@/store/useArrangementStore";
import {
  MAX_RETAINED_IMAGES,
  quotableImages,
  useQuoteGalleryStore,
  type AiCameraChoice,
  type GalleryImage,
  type GalleryJob,
} from "@/store/useQuoteGalleryStore";
import { buttonClass, IssueList, primaryButtonClass, SelectField } from "@/components/ui/fields";

/** "Wygeneruj wizualizację 3D" is switched off for now; set to true to enable it again. */
const AI_GENERATE_ENABLED = false;

const gallery = () => useQuoteGalleryStore.getState();
const ASPECT = 16 / 9;

const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `v-${Date.now()}-${Math.random().toString(36).slice(2)}`);

async function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

export async function sha256Of(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blobBytes(blob));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const currentKey = () => arrangementKey(useArrangementStore.getState().arrangement);

/**
 * The cameras of the AI photographs for the chosen option: one planned standard view, the current 3D
 * view, or — for "auto" — what planCoverage proposes from the arrangement (one view, or two complementary
 * views when the fronts cannot be shown in one). Pure planning: nothing is rendered.
 */
export function aiCameras(choice: AiCameraChoice): { cameras: CameraChoice[]; uncovered: readonly string[] } {
  if (choice === "current") return { cameras: [{ kind: "current" }], uncovered: [] };
  if (choice !== "auto") return { cameras: [{ kind: "view", view: choice }], uncovered: [] };
  const plan = planCoverage(useArrangementStore.getState().arrangement, ASPECT);
  return {
    cameras: plan.views.map((v): CameraChoice =>
      v.kind === "standard" ? { kind: "view", view: v.view } : { kind: "coverage", moduleIds: v.moduleIds, azimuthDeg: v.azimuthDeg, elevationDeg: v.elevationDeg },
    ),
    uncovered: plan.uncovered,
  };
}

/**
 * The configuration rendered locally from exactly the photograph's scene camera (metres), for comparison
 * with it. Never sent anywhere, never a gallery entry. null when it cannot be rendered.
 */
async function referenceRendering(camera: { position: readonly number[]; target: readonly number[]; fov: number }, signal: AbortSignal): Promise<Blob | null> {
  const renderer = getPhotoRenderer();
  if (!renderer) return null;
  try {
    return (await visualizationCapture(renderer)({ camera, signal })).png;
  } catch {
    return null;
  }
}

/**
 * "Wygeneruj wizualizację 3D": photographs generated from the configuration data (one request per camera,
 * one after another; no image upload). Each result is checked (configuration unchanged, receipt matches
 * the received image, 16:9 PNG) and added as one gallery entry, pending review, with its comparison
 * reference attached. A failure stops the remaining requests and leaves the gallery as it was (photographs
 * completed before it stay: they are valid and paid). No automatic paid retry.
 */
export async function generateAi(): Promise<Result<true>> {
  const s = gallery();
  if (s.job) return fail({ code: "generation_in_progress" });
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const startedAt = Date.now();
  s.setJob({ phase: "preparing", startedAt, cancel });
  // The comparison reference is rendered after the photograph arrives: prepare the renderer meanwhile.
  prewarmPhotoRenderer();
  try {
    const { cameras, uncovered } = aiCameras(s.aiCamera);
    s.setUncovered(uncovered);
    if (s.images.length + cameras.length > MAX_RETAINED_IMAGES) {
      s.setIssues([{ code: "gallery_retained_full", params: { max: MAX_RETAINED_IMAGES } }]);
      return fail({ code: "gallery_retained_full" });
    }
    s.setIssues([]);
    const snapshot = captureSnapshot();
    const key = arrangementKey(snapshot.arrangement);
    const options = s.options;
    const stop = (code: string, params?: Record<string, string | number>) => {
      gallery().setIssues([{ code, ...(params ? { params } : {}) }]);
      return fail({ code });
    };
    for (const [index, camera] of cameras.entries()) {
      const step = { step: index + 1, steps: cameras.length, startedAt, cancel };
      gallery().setJob({ phase: "generating", ...step });
      const generated = await generateVisualization(snapshot, options, camera, browserBff, abort.signal);
      if (!generated.ok) return stop(generated.issues[0].code, generated.issues[0].params as Record<string, string | number> | undefined);
      gallery().setJob({ phase: "validating", ...step });
      const r = generated.value;
      // Identity checks when the result arrives: same configuration, the receipt's exact image.
      if (currentKey() !== key) return stop("quote_configuration_changed");
      if (!r.receiptId || (await sha256Of(r.image)) !== r.imageHash) return stop("generation_invalid_image");
      let decoded;
      try {
        decoded = await decodeToQuoteImage(r.image);
      } catch {
        return stop("generation_invalid_image");
      }
      if (Math.abs(decoded.width / decoded.height - ASPECT) / ASPECT > 0.02) return stop("generation_invalid_image");
      const cam = r.camera;
      const cameraM = cam ? { position: cam.position.map((v) => v / 1000), target: cam.target.map((v) => v / 1000), fov: cam.fov } : null;
      const reference = cameraM ? await referenceRendering(cameraM, abort.signal) : null;
      if (currentKey() !== key) return stop("quote_configuration_changed");
      const added = gallery().add({
        id: newId(),
        arrangementKey: key,
        // The provider's PNG as received (its hash is the receipt's), and a JPEG copy for the PDF.
        png: r.image,
        jpegDataUrl: decoded.jpegDataUrl,
        reference,
        meta: {
          // Generated, not rendered: the rendering fields describe the scene camera; no samples.
          view: (cam?.view === "current" || PHOTO_VIEWS.some((v) => v.id === cam?.view) ? cam?.view : "coverage") as PhotoViewId,
          mode: "raster",
          samples: 0,
          targetSamples: 0,
          width: decoded.width,
          height: decoded.height,
          durationMs: r.durationMs ?? 0,
          camera: cameraM ?? { position: [0, 0, 0], target: [0, 0, 0], fov: 0 },
          hiddenWalls: [],
          settings: DEFAULT_PHOTO_SETTINGS,
          fallbackReason: null,
          source: "ai",
          review: "pending",
          enhancement: {
            options,
            provider: r.provider,
            model: r.model,
            width: decoded.width,
            height: decoded.height,
            receiptId: r.receiptId,
            imageHash: r.imageHash,
            sourceHash: r.sceneHash,
            arrangementSha256: r.arrangementSha256,
            promptVersion: r.promptVersion,
            contextHash: r.contextHash,
            preset: r.preset,
            costMicro: r.costMicro,
          },
        },
      });
      if (!added) return stop("gallery_retained_full", { max: MAX_RETAINED_IMAGES });
      if (!reference) gallery().setIssues([{ code: "gallery_reference_failed" }]);
    }
    return { ok: true, value: true };
  } finally {
    gallery().setJob(null);
  }
}

const FIELD_LABEL: Readonly<Record<EnhancementChoiceField, MessageKey>> = {
  timeOfDay: "gallery.timeOfDay",
  lighting: "gallery.lighting",
  roomType: "gallery.roomType",
  decor: "gallery.decor",
  people: "gallery.people",
};

type Translate = ReturnType<typeof useT>;

function imageLabel(t: Translate, image: GalleryImage): string {
  return `${t(`gallery.view.${image.meta.view}` as MessageKey)} · ${t("gallery.sourceAi")} · ${t(`gallery.review.${image.meta.review ?? "pending"}` as MessageKey)}`;
}

/** Estimated tokens and cost of the planned AI photographs (server-side calculation; no paid request). */
function EstimatePanel({ cameras }: { cameras: readonly CameraChoice[] }) {
  const t = useT();
  const options = useQuoteGalleryStore((s) => s.options);
  const arrangement = useArrangementStore((s) => s.arrangement);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [failed, setFailed] = useState(false);
  const count = cameras.length;
  const first = cameras[0];
  const firstKey = JSON.stringify(first);
  useEffect(() => {
    if (!first) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void estimateGeneration(captureSnapshot(), options, first, count, browserBff, abort.signal).then((r) => {
        if (abort.signal.aborted) return;
        setFailed(!r.ok);
        setEstimate(r.ok ? r.value : null);
      });
    }, 300);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `first` is compared by value (firstKey)
  }, [firstKey, count, arrangement, options]);
  if (count === 0) return null;
  return (
    <div className="space-y-1 rounded-lg bg-stone-50 px-3 py-2 text-[11px] text-stone-700" data-ai-estimate>
      <p className="font-semibold text-stone-900">{t("gallery.estimateTitle", { count })}</p>
      {estimate ? (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 tabular-nums">
          <dt>{t("gallery.estimateText")}</dt>
          <dd>{estimate.combined.textInputTokens}</dd>
          <dt>{t("gallery.estimateImageOut")}</dt>
          <dd>{estimate.combined.imageOutputTokens}</dd>
          <dt>{t("gallery.estimateTotal")}</dt>
          <dd>{estimate.combined.totalTokens}</dd>
          <dt>{t("gallery.estimateCostOne")}</dt>
          <dd>{usd(estimate.perImage.costMicro)}</dd>
          <dt className="font-semibold">{t("gallery.estimateCost", { count })}</dt>
          <dd className="font-semibold" data-estimate-cost>
            {usd(estimate.combined.costMicro)}
          </dd>
        </dl>
      ) : (
        <p>{failed ? t("gallery.estimateUnavailable") : t("gallery.estimating")}</p>
      )}
      <p className="text-stone-500">{t("gallery.estimateNote")}</p>
    </div>
  );
}

/**
 * Large preview of an AI photograph and — when it has one — its internal comparison reference (the
 * configuration rendered from the same camera): switch in the same frame, or side by side.
 */
function Comparison({ image, onZoom }: { image: GalleryImage; onZoom: (url: string) => void }) {
  const t = useT();
  const [mode, setMode] = useState<"enhanced" | "original" | "side">("enhanced");
  const reference = image.reference ?? null;
  const shownUrl = mode === "original" && reference ? reference.url : image.url;
  return (
    <div className="space-y-2" data-gallery-compare>
      {reference && (
        <div role="group" aria-label={t("gallery.compare")} className="flex gap-1 rounded-lg bg-stone-100 p-1 text-xs font-medium">
          {(["enhanced", "original", "side"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={`flex-1 rounded-md px-2 py-1 ${mode === m ? "bg-white text-stone-900 shadow-sm" : "text-stone-600 hover:text-stone-900"}`}
            >
              {t(`gallery.compare.${m}` as MessageKey)}
            </button>
          ))}
        </div>
      )}
      {mode === "side" && reference ? (
        <div className="grid grid-cols-2 gap-2">
          {[
            { url: reference.url, alt: t("gallery.compare.original") },
            { url: image.url, alt: t("gallery.compare.enhanced") },
          ].map((img) => (
            <button key={img.url} type="button" onClick={() => onZoom(img.url)} className="relative overflow-hidden rounded-lg bg-stone-100" aria-label={t("gallery.zoom")}>
              {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a local image */}
              <img src={img.url} alt={img.alt} className="aspect-video w-full object-contain" />
            </button>
          ))}
        </div>
      ) : (
        <button type="button" onClick={() => onZoom(shownUrl)} className="block w-full overflow-hidden rounded-xl bg-stone-100" aria-label={t("gallery.zoom")}>
          {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a local image */}
          <img src={shownUrl} alt={t(mode === "original" && reference ? "gallery.compare.original" : "gallery.compare.enhanced")} className="aspect-video w-full object-contain" />
        </button>
      )}
    </div>
  );
}

/** Full-resolution view (scrollable at 100 %) for inspecting shapes, fronts, hardware and finishes. */
function Zoom({ url, onClose }: { url: string; onClose: () => void }) {
  const t = useT();
  const [fit, setFit] = useState(false);
  return (
    <div role="dialog" aria-modal="true" aria-label={t("gallery.zoom")} className="fixed inset-0 z-[60] flex flex-col bg-stone-950/90 p-3" onClick={onClose} data-gallery-zoom>
      <div className="mb-2 flex justify-end gap-2" onClick={(e) => e.stopPropagation()}>
        <button type="button" className={buttonClass} onClick={() => setFit((f) => !f)}>
          {fit ? t("gallery.zoomActual") : t("gallery.zoomFit")}
        </button>
        <button type="button" className={buttonClass} onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto" onClick={(e) => e.stopPropagation()}>
        {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a local image */}
        <img src={url} alt="" className={fit ? "mx-auto h-full w-auto max-w-full object-contain" : "max-w-none"} />
      </div>
    </div>
  );
}

/** Seconds since `startedAt`, updated every second while mounted. */
function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="tabular-nums">{Math.max(0, Math.round((now - startedAt) / 1000))} s</span>;
}

const STAGE: Readonly<Record<GalleryJob["phase"], MessageKey>> = {
  preparing: "gallery.stage.preparing",
  generating: "gallery.stage.generating",
  validating: "gallery.stage.validating",
};

/**
 * The running generation: the current stage (only stages the application is actually in), the elapsed
 * time and Cancel. No percentage: none is known. A shimmer skeleton (CSS only, transform animation on one
 * element, off under prefers-reduced-motion) stands in for the photograph on its way.
 */
function GenerationProgress({ job, skeleton }: { job: GalleryJob; skeleton: boolean }) {
  const t = useT();
  return (
    <div className="space-y-2" data-gallery-progress data-phase={job.phase}>
      {skeleton && <div className="m3d-shimmer aspect-video w-full rounded-xl bg-stone-200" aria-hidden="true" data-gallery-skeleton />}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-stone-50 px-3 py-2">
        <p role="status" className="text-sm text-stone-700">
          {t(STAGE[job.phase])}
          {job.steps && job.steps > 1 ? ` (${job.step}/${job.steps})` : ""}
          {" · "}
          <Elapsed startedAt={job.startedAt} />
        </p>
        <button type="button" className={buttonClass} onClick={job.cancel}>
          {t("photo.cancel")}
        </button>
      </div>
      {job.phase === "generating" && <p className="text-[11px] text-stone-500">{t("gallery.generatingNote")} {t("gallery.cancelNote")}</p>}
    </div>
  );
}

/** Controls (left), large preview / review of the selected photograph, thumbnails below it. */
export function QuoteGallery({ locked }: { locked: boolean }) {
  const t = useT();
  const images = useQuoteGalleryStore((s) => s.images);
  const selectedId = useQuoteGalleryStore((s) => s.selectedId);
  const options = useQuoteGalleryStore((s) => s.options);
  const aiCamera = useQuoteGalleryStore((s) => s.aiCamera);
  const job = useQuoteGalleryStore((s) => s.job);
  const issues = useQuoteGalleryStore((s) => s.issues);
  const uncovered = useQuoteGalleryStore((s) => s.uncovered);
  const arrangement = useArrangementStore((s) => s.arrangement);
  const key = useArrangementStore((s) => arrangementKey(s.arrangement));
  const instructionsId = useId();
  const [status, setStatus] = useState<GenerationStatus | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);

  const refreshStatus = useCallback(() => {
    void generationStatus(browserBff).then((s) => {
      setStatus(s);
      gallery().setAiAvailable(s.available);
    });
  }, []);
  useEffect(() => refreshStatus(), [refreshStatus]);
  // After a generation the session usage changed.
  useEffect(() => {
    if (job === null && status?.available) refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when a job ends
  }, [job === null]);

  const ai = status?.available === true;
  const selected = images.find((i) => i.id === selectedId) ?? null;
  const selectedIndex = selected ? images.indexOf(selected) : -1;
  const stale = images.filter((i) => i.arrangementKey !== key).length;
  const included = quotableImages(images).length;
  const retainedFull = images.length >= MAX_RETAINED_IMAGES;
  const busy = job !== null;
  // Planned cameras of the AI photographs (recomputed when the arrangement or the choice changes).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- aiCameras reads the arrangement from the store
  const planned = useMemo(() => (ai ? aiCameras(aiCamera).cameras : []), [ai, aiCamera, arrangement]);

  const choiceOptions = <F extends EnhancementChoiceField>(field: F) =>
    ENHANCEMENT_CHOICES[field].map((value) => ({ value, label: t(`gallery.${field}.${value}` as MessageKey) }));
  const cameraOptions: { value: AiCameraChoice; label: string }[] = [
    { value: "auto", label: t("gallery.view.autoAi") },
    ...PHOTO_VIEWS.map((v) => ({ value: v.id as AiCameraChoice, label: t(`gallery.view.${v.id}` as MessageKey) })),
    { value: "current", label: t("gallery.view.current") },
  ];

  return (
    <section aria-labelledby="quote-gallery-heading" className="grid gap-5 lg:grid-cols-[17rem_minmax(0,1fr)]" data-quote-gallery>
      <h3 id="quote-gallery-heading" className="sr-only">
        {t("gallery.title")}
      </h3>

      {/* Left: options of the generated photograph */}
      <div className="space-y-3" data-gallery-controls>
        <fieldset className="space-y-3 rounded-xl border border-stone-200 p-3">
          <legend className="px-1 text-sm font-semibold text-stone-800">{t("gallery.enhancement")}</legend>
          {ai && <SelectField<AiCameraChoice> label={t("gallery.aiCamera")} value={aiCamera} options={cameraOptions} onChange={(v) => gallery().setAiCamera(v)} />}
          {(Object.keys(ENHANCEMENT_CHOICES) as EnhancementChoiceField[]).map((field) => (
            <SelectField<string> key={field} label={t(FIELD_LABEL[field])} value={options[field]} options={choiceOptions(field)} onChange={(value) => gallery().setOptions({ [field]: value })} />
          ))}
          <div className="space-y-1.5">
            <label htmlFor={instructionsId} className="text-sm font-medium text-stone-800">
              {t("gallery.instructions")}
            </label>
            <textarea
              id={instructionsId}
              rows={3}
              maxLength={MAX_INSTRUCTIONS}
              value={options.instructions}
              placeholder={t("gallery.instructionsPlaceholder")}
              onChange={(e) => gallery().setOptions({ instructions: e.target.value })}
              className="w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-500 focus:outline-none focus:ring-2 focus:ring-stone-200"
            />
          </div>
          <p className="text-[11px] leading-snug text-stone-500">{t("gallery.optionsNote")}</p>
          <p className={`rounded-md px-2 py-1.5 text-[11px] leading-snug ${ai ? "bg-emerald-50 text-emerald-900" : "bg-stone-100 text-stone-700"}`} data-ai-status={ai ? (status?.paid ? "paid" : "mock") : "unavailable"}>
            {status === null ? t("gallery.aiChecking") : ai ? (status.paid ? t("gallery.aiAvailable") : t("gallery.aiMock")) : t("gallery.aiUnavailable")}
          </p>
          {ai && (
            <>
              <EstimatePanel cameras={planned} />
              <button
                type="button"
                className={`${primaryButtonClass} w-full`}
                disabled={!AI_GENERATE_ENABLED || busy || locked || retainedFull || planned.length === 0}
                onClick={() => void generateAi()}
                data-generate-ai
                data-count={planned.length}
              >
                {t("gallery.generate")}
              </button>
              {status.usage && (
                <details className="text-[11px] text-stone-600">
                  <summary className="cursor-pointer">{t("gallery.usageTitle")}</summary>
                  <p data-session-usage>
                    {t("gallery.usage", {
                      attempts: status.usage.attempts,
                      successful: status.usage.successful,
                      tokens: status.usage.reportedTokens,
                      cost: usd(status.usage.calculatedCostMicro),
                      pending: usd(status.usage.pendingReservationMicro),
                      unknown: status.usage.unknownUsage,
                    })}
                  </p>
                </details>
              )}
            </>
          )}
        </fieldset>
        {retainedFull && <p className="text-xs text-stone-500">{t("gallery.retainedFull", { max: MAX_RETAINED_IMAGES })}</p>}
      </div>

      {/* Right: large preview / review + thumbnails */}
      <div className="min-w-0 space-y-3">
        <div className="relative" data-gallery-preview>
          {selected ? (
            <Comparison key={selected.id} image={selected} onZoom={setZoom} />
          ) : busy ? null : (
            <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-stone-100">
              <p className="max-w-xs px-6 text-center text-sm text-stone-500">{t("gallery.empty")}</p>
            </div>
          )}
          {/* With an empty gallery the skeleton takes the preview's place; otherwise the photographs stay visible. */}
          {job && <div className={selected ? "mt-2" : ""}>{<GenerationProgress job={job} skeleton={!selected} />}</div>}
        </div>

        {selected && (
          <div className="space-y-2 text-xs text-stone-600">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {t("gallery.position", { n: selectedIndex + 1, count: images.length })} · {imageLabel(t, selected)}
                {selected.arrangementKey !== key && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900">{t("gallery.stale")}</span>}
              </span>
              <button type="button" className={buttonClass} disabled={locked} onClick={() => gallery().remove(selected.id)}>
                {t("gallery.remove")}
              </button>
            </div>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                className="size-4 accent-stone-900"
                checked={selected.included}
                disabled={locked || selected.meta.review !== "accepted"}
                onChange={(e) => {
                  if (!gallery().setIncluded(selected.id, e.target.checked)) gallery().setIssues([{ code: "quote_gallery_full", params: { max: MAX_GALLERY_IMAGES } }]);
                }}
              />
              {t("gallery.include", { count: included, max: MAX_GALLERY_IMAGES })}
            </label>
            {selected.meta.review === "pending" && (
              <div className="space-y-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sky-950" data-review>
                <p>{t("gallery.reviewIntro")}</p>
                <div className="flex gap-2">
                  <button type="button" className={primaryButtonClass} disabled={locked} onClick={() => gallery().accept(selected.id)}>
                    {t("gallery.accept")}
                  </button>
                  <button type="button" className={buttonClass} disabled={locked} onClick={() => gallery().reject(selected.id)}>
                    {t("gallery.reject")}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {(images.length > 0 || (busy && selected)) && (
          <ul className="flex gap-2 overflow-x-auto pb-1" aria-label={t("gallery.thumbnails")} data-gallery-thumbnails>
            {images.map((image, i) => (
              <li key={image.id} className="relative shrink-0">
                <button
                  type="button"
                  aria-pressed={image.id === selectedId}
                  aria-label={t("gallery.select", { n: i + 1 })}
                  onClick={() => gallery().select(image.id)}
                  className={`block h-16 w-28 overflow-hidden rounded-lg border-2 bg-stone-100 ${image.id === selectedId ? "border-stone-900" : "border-transparent hover:border-stone-300"}`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a generated photograph */}
                  <img src={image.url} alt="" className={`h-full w-full object-cover ${image.arrangementKey !== key || image.meta.review === "rejected" ? "opacity-50" : ""}`} />
                  <span className="absolute left-1 top-1 rounded bg-white/90 px-1 text-[10px] font-semibold text-stone-800">
                    {i + 1} · {t(`gallery.reviewShort.${image.meta.review ?? "pending"}` as MessageKey)}
                  </span>
                  {image.included && <span className="absolute bottom-1 left-1 rounded bg-stone-900/85 px-1 text-[10px] font-semibold text-white">{t("gallery.inQuote")}</span>}
                </button>
                <button
                  type="button"
                  aria-label={t("gallery.removeN", { n: i + 1 })}
                  disabled={locked}
                  onClick={() => gallery().remove(image.id)}
                  className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full bg-stone-800 text-[11px] leading-none text-white shadow hover:bg-stone-950 disabled:opacity-40"
                >
                  ✕
                </button>
              </li>
            ))}
            {busy && selected && (
              <li className="shrink-0" aria-hidden="true">
                <div className="m3d-shimmer h-16 w-28 rounded-lg bg-stone-200" data-gallery-skeleton />
              </li>
            )}
          </ul>
        )}

        {uncovered.length > 0 && (
          <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900" data-uncovered>
            {t("gallery.uncovered", { modules: uncovered.join(", ") })}
          </p>
        )}
        {stale > 0 && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <span>{t("gallery.staleNotice", { count: stale })}</span>
            <button type="button" className={buttonClass} disabled={locked} onClick={() => gallery().removeStale(key)}>
              {t("gallery.removeStale")}
            </button>
          </div>
        )}
        {issues.length > 0 && <IssueList issues={issues} />}
      </div>
      {zoom && <Zoom url={zoom} onClose={() => setZoom(null)} />}
    </section>
  );
}
