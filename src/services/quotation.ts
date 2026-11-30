import type { Arrangement } from "@/domain/arrangement/types";
import { buildOrder } from "@/domain/commerce/order";
import { buildQuote, quoteNumber, type PriceLookup, type QuoteDocument } from "@/domain/commerce/quote";
import { isValidEmail } from "@/domain/shared/email";
import { fail, ok, type Issue, type Result } from "@/domain/shared/issues";
import { arrangementKey, toSnapshotDocument } from "@/domain/sharing/snapshot";
import type { RenderingMetadata } from "@/components/three/photo/photoService";
import { answerCode, bffRequest, type BffClient } from "./bff";
import { downloadBlob } from "./download";
import { buildQuotePdf, type PdfFonts, type PdfTranslate } from "./quotePdf";

export { isValidEmail };

/**
 * One quotation image: the PNG (stored with the quotation), a JPEG copy of the same image for the PDF
 * (keeps the PDF small enough to e-mail), and how it was made.
 */
export interface QuoteRendering {
  readonly png: Blob;
  readonly jpegDataUrl: string;
  readonly meta: RenderingMetadata;
}

/**
 * An image of the quotation gallery: an AI photograph generated from the configuration data, made once
 * ("Wygeneruj wizualizację 3D") and never regenerated for the PDF, the download or the e-mail.
 */
export interface QuoteVisualization extends QuoteRendering {
  readonly id: string;
  /** Canonical JSON of the arrangement the image shows: it belongs only to a quotation of exactly that arrangement. */
  readonly arrangementKey: string;
}

/** Most images one quotation can hold (PDF size for e-mail; WordPress MULTI3D_QUOTE_MAX_IMAGES). */
export const MAX_GALLERY_IMAGES = 6;
/** WordPress MULTI3D_QUOTE_MAX_PDF_BYTES. */
export const MAX_PDF_BYTES = 8 * 1024 * 1024;

/** The quotation as reserved on the server: internal id, and the link to its configuration snapshot. */
export interface RemoteQuotation {
  readonly id: string;
  readonly configurationUrl: string;
}

/**
 * One quotation pipeline for both actions (PDF download and e-mail): validate the arrangement and its
 * gallery → get WooCommerce prices → reserve the quotation on the server (number, configuration link) →
 * build the PDF from the gallery images in gallery order. Nothing is rendered here. The result is cached
 * per arrangement, gallery contents and language, so the e-mail sends exactly the PDF the customer saw,
 * and the same quotation is never stored twice.
 */
export interface PreparedQuotation {
  readonly key: string;
  /** Canonical JSON of the quoted arrangement. */
  readonly arrangementKey: string;
  readonly quote: QuoteDocument;
  readonly images: readonly QuoteVisualization[];
  readonly pdf: Uint8Array;
  readonly fileName: string;
  /** null: the server could not reserve it (the PDF is local only, without a configuration link). */
  readonly remote: RemoteQuotation | null;
  /** Why it is local only. */
  readonly remoteIssues: readonly Issue[];
}

export interface QuotationDeps {
  readonly arrangement: Arrangement;
  /** The live arrangement: it must still be `arrangement` when the quotation is reserved. */
  readonly current?: () => Arrangement;
  /** Current WooCommerce prices of the arrangement (through the configurator's server); null without a shop. */
  readonly fetchPrices: ((arrangement: Arrangement) => Promise<PriceLookup>) | null;
  readonly loadFonts: () => Promise<PdfFonts>;
  readonly t: PdfTranslate;
  readonly locale: string;
  readonly now?: () => Date;
  /** The configurator's server; null: quotations are local only (no number reservation, no link). */
  readonly backend: BffClient | null;
}

let cached: PreparedQuotation | null = null;
/** Prices of the last quotation, reused when only its server reservation is retried. */
let priced: { key: string; prices: PriceLookup } | null = null;

export function quotationKey(arrangement: Arrangement, gallery: readonly Pick<QuoteVisualization, "id">[], locale: string): string {
  return JSON.stringify({ a: arrangementKey(arrangement), images: gallery.map((i) => i.id), locale });
}

export function clearQuotationCache(): void {
  cached = null;
  priced = null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Reserves the quotation: the server assigns the internal id and the unique number, and stores the
 * configuration snapshot that the PDF links to.
 */
export async function reserveQuotation(
  arrangement: Arrangement,
  backend: BffClient,
): Promise<Result<{ id: string; number: string; createdAt: Date; configurationUrl: string }>> {
  const answer = await bffRequest(backend, "/api/quotes", { method: "POST", json: { snapshot: toSnapshotDocument({ arrangement, presentation: {} }) } });
  const d = answer.data;
  if (answer.status !== 201 || !d || typeof d.id !== "string" || !UUID.test(d.id) || typeof d.number !== "string" || typeof d.configurationUrl !== "string") {
    if (answer.status === 429) return fail({ code: "quote_rate_limited" });
    return fail({ code: answer.status === 0 ? "quote_backend_unreachable" : "quote_reserve_failed", params: { status: answer.status, reason: answerCode(answer) } });
  }
  const createdAt = new Date(String(d.createdAt));
  return ok({ id: d.id, number: d.number, createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt, configurationUrl: d.configurationUrl });
}

/** The gallery images that do not show exactly this arrangement (changed after they were made). */
export function staleImages(gallery: readonly QuoteVisualization[], arrangement: Arrangement): QuoteVisualization[] {
  const key = arrangementKey(arrangement);
  return gallery.filter((i) => i.arrangementKey !== key);
}

/** Steps 1–3: the arrangement is orderable, its gallery shows exactly it, WooCommerce prices. */
async function validateAndPrice(gallery: readonly QuoteVisualization[], deps: QuotationDeps): Promise<Result<PriceLookup>> {
  // 1. The complete arrangement must be orderable.
  const order = buildOrder(deps.arrangement);
  if (!order.ok) return order;

  // 2. The gallery images (optional: a quotation without visualizations is valid), none of another
  // configuration, and only accepted AI photographs — a local rendering is never a quotation image.
  if (gallery.some((i) => i.meta.source !== "ai")) return fail({ code: "quote_image_not_generated" });
  if (gallery.length > MAX_GALLERY_IMAGES) return fail({ code: "quote_gallery_full", params: { max: MAX_GALLERY_IMAGES } });
  const stale = staleImages(gallery, deps.arrangement).length;
  if (stale > 0) return fail({ code: "quote_gallery_stale", params: { count: stale } });
  // An AI-enhanced image is quoted only after the customer accepted it (with its generation receipt).
  if (gallery.some((i) => i.meta.source === "ai" && (i.meta.review !== "accepted" || !i.meta.enhancement?.receiptId || !i.meta.enhancement.imageHash)))
    return fail({ code: "quote_gallery_unaccepted" });

  // 3. Prices from WooCommerce (or none when no shop is configured: the PDF says so).
  if (!deps.fetchPrices) return ok({ bySku: new Map() });
  try {
    return ok(await deps.fetchPrices(deps.arrangement));
  } catch {
    return fail({ code: "quote_prices_unavailable" });
  }
}

export async function prepareQuotation(gallery: readonly QuoteVisualization[], deps: QuotationDeps): Promise<Result<PreparedQuotation>> {
  const key = quotationKey(deps.arrangement, gallery, deps.locale);
  // A local-only quotation is retried on the server with the same prices and images.
  if (cached?.key === key && (cached.remote || !deps.backend)) return ok(cached);
  if (priced?.key !== key) {
    const steps = await validateAndPrice(gallery, deps);
    if (!steps.ok) return steps;
    priced = { key, prices: steps.value };
  }
  const { prices } = priced;
  const images = [...gallery];
  // The quotation is of the live scene: it must still be the configuration the gallery shows.
  if (deps.current && arrangementKey(deps.current()) !== arrangementKey(deps.arrangement)) return fail({ code: "quote_configuration_changed" });

  // 4. Number and configuration link from the server (a local number when it cannot be reached).
  const reservation = deps.backend ? await reserveQuotation(deps.arrangement, deps.backend) : fail({ code: "quote_backend_not_configured" });
  const now = deps.now?.() ?? new Date();
  const number = reservation.ok ? reservation.value.number : quoteNumber(now);
  const createdAt = reservation.ok ? reservation.value.createdAt : now;
  const quote = buildQuote(deps.arrangement, prices, { number, createdAt });
  if (!quote.ok) return quote;

  // 5. The PDF.
  const fonts = await deps.loadFonts();
  const pdf = buildQuotePdf({
    quote: quote.value,
    // Gallery order; an AI image has its own size, the source rendering's mode and samples.
    images: images.map((i) => ({
      dataUrl: i.jpegDataUrl,
      width: i.meta.enhancement?.width ?? i.meta.width,
      height: i.meta.enhancement?.height ?? i.meta.height,
      mode: i.meta.mode,
      samples: i.meta.samples,
      enhanced: i.meta.source === "ai",
    })),
    fonts,
    t: deps.t,
    locale: deps.locale,
    configurationUrl: reservation.ok ? reservation.value.configurationUrl : null,
  });
  if (pdf.byteLength > MAX_PDF_BYTES) return fail({ code: "quote_pdf_too_large", params: { count: images.length } });
  const prepared: PreparedQuotation = {
    key,
    arrangementKey: arrangementKey(deps.arrangement),
    quote: quote.value,
    images,
    pdf,
    fileName: `oferta-${quote.value.number}.pdf`,
    remote: reservation.ok ? { id: reservation.value.id, configurationUrl: reservation.value.configurationUrl } : null,
    remoteIssues: reservation.ok ? [] : reservation.issues,
  };
  cached = prepared;
  return ok(prepared);
}

/** Offers the PDF to the browser as a file to save (only through downloadQuotation: registered first). */
export function downloadPdf(prepared: PreparedQuotation): void {
  downloadBlob(new Blob([prepared.pdf as BlobPart], { type: "application/pdf" }), prepared.fileName);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Back-compat name of the client of the configurator's server. */
export type QuoteBackend = BffClient;

const saved = new Set<string>();
/** Arrangement (canonical JSON) → the quotation stored for exactly that arrangement. */
const savedQuotes = new Map<string, { id: string; number: string }>();

/**
 * The quotation stored for exactly this arrangement, if any. The cart hand-off then asks the server for
 * a claim, so the shop links the order to the quotation (and keeps it beyond 60 days).
 */
export function savedQuoteFor(arrangement: Arrangement): { id: string; number: string } | undefined {
  return savedQuotes.get(arrangementKey(arrangement));
}

export function savedQuoteNumberFor(arrangement: Arrangement): string | undefined {
  return savedQuoteFor(arrangement)?.number;
}

/** What the quotation record keeps about one gallery image (its file is stored as renderings/n). */
export function galleryReference(image: QuoteVisualization): RenderingMetadata {
  return { ...image.meta, galleryId: image.id, source: image.meta.source ?? "rendering" };
}

const saveFailed = (status: number): Result<never> =>
  fail(status === 0 ? { code: "quote_backend_unreachable" } : { code: "quote_save_failed", params: { status } });

/**
 * Stores the reserved quotation through the configurator's server: the quotation document
 * (configuration + pricing snapshot) and rendering metadata in the database; the PDF and the PNG
 * renderings as files, outside the database. Idempotent: each part is written once.
 */
export async function saveQuotation(prepared: PreparedQuotation, backend: BffClient): Promise<Result<{ number: string }>> {
  if (!prepared.remote) return fail(...(prepared.remoteIssues.length ? prepared.remoteIssues : [{ code: "quote_not_reserved" }]));
  if (saved.has(prepared.key)) return ok({ number: prepared.quote.number });
  const base = `/api/quotes/${prepared.remote.id}`;
  let answer = await bffRequest(backend, base, {
    method: "PUT",
    // Gallery references in gallery order: file n is renderings/n.
    json: { quote: prepared.quote, renderings: prepared.images.map(galleryReference), configurationUrl: prepared.remote.configurationUrl },
  });
  // 409: stored by an earlier attempt (e.g. the response was lost).
  if (answer.status !== 201 && answer.status !== 409) return saveFailed(answer.status);
  answer = await bffRequest(backend, `${base}/pdf`, { method: "POST", body: prepared.pdf, contentType: "application/pdf" });
  if (answer.status !== 200 && answer.status !== 201) return saveFailed(answer.status);
  for (const [index, image] of prepared.images.entries()) {
    answer = await bffRequest(backend, `${base}/renderings/${index + 1}`, { method: "POST", body: image.png, contentType: "image/png" });
    if (answer.status !== 200 && answer.status !== 201) return saveFailed(answer.status);
  }
  saved.add(prepared.key);
  savedQuotes.set(prepared.arrangementKey, { id: prepared.remote.id, number: prepared.quote.number });
  return ok({ number: prepared.quote.number });
}

const registrationFailed = (answer: { status: number; data: Record<string, unknown> | null }): Result<never> =>
  fail(
    answer.status === 0
      ? { code: "quote_backend_unreachable" }
      : answer.status === 429
        ? { code: "quote_rate_limited" }
        : { code: "quote_registration_failed", params: { status: answer.status } },
  );

/**
 * Registers the stored quotation as an inquiry ("Zapytania z konfiguratora") for a PDF download. The
 * shop keeps one record per quotation; a later e-mail of the same quotation updates it.
 */
export async function registerQuotationDownload(prepared: PreparedQuotation, backend: BffClient): Promise<Result<true>> {
  const stored = await saveQuotation(prepared, backend);
  if (!stored.ok) return stored;
  const answer = await bffRequest(backend, `/api/quotes/${prepared.remote!.id}/inquiry`, { method: "POST", json: { delivery: "pdf" } });
  if ((answer.status !== 200 && answer.status !== 201) || answer.data?.registered !== true) return registrationFailed(answer);
  return ok(true);
}

/**
 * "Pobierz PDF": the quotation is stored and registered as an inquiry first; only then is the PDF handed
 * to the browser. Nothing is downloaded when the shop cannot be reached or does not register it.
 */
export async function downloadQuotation(
  prepared: PreparedQuotation,
  backend: BffClient,
  save: (prepared: PreparedQuotation) => void = downloadPdf,
): Promise<Result<true>> {
  const registered = await registerQuotationDownload(prepared, backend);
  if (!registered.ok) return registered;
  save(prepared);
  return ok(true);
}

/**
 * "Wyślij ofertę e-mailem" — a CONCEPT in this version: the shop registers the stored quotation as an
 * inquiry with delivery "email" and this address, but no message is sent.
 */
export async function emailQuotation(prepared: PreparedQuotation, email: string, backend: BffClient): Promise<Result<true>> {
  if (!isValidEmail(email)) return fail({ code: "quote_invalid_email" });
  const stored = await saveQuotation(prepared, backend);
  if (!stored.ok) return stored;
  const answer = await bffRequest(backend, `/api/quotes/${prepared.remote!.id}/email`, { method: "POST", json: { email: email.trim() } });
  if (answer.status === 0) return fail({ code: "quote_backend_unreachable" });
  if (answer.status === 429) return fail({ code: "quote_email_rate_limited" });
  if (answer.status !== 200 || answer.data.registered !== true) return fail({ code: "quote_registration_failed", params: { status: answer.status } });
  return ok(true);
}

/** A single-use claim linking the cart hand-off to this session's stored quotation, or null. */
export async function cartClaimFor(arrangement: Arrangement, backend: BffClient): Promise<string | null> {
  const quote = savedQuoteFor(arrangement);
  if (!quote) return null;
  const answer = await bffRequest(backend, `/api/quotes/${quote.id}/cart-claim`, { method: "POST" });
  return answer.status === 200 && typeof answer.data.claim === "string" ? answer.data.claim : null;
}

export interface StoredQuotation {
  readonly id: string;
  readonly number: string;
  readonly status: string;
  readonly hasPdf: boolean;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

/** The quotations of this browser session ("Twoje oferty"). */
export async function listQuotations(backend: BffClient): Promise<Result<StoredQuotation[]>> {
  const answer = await bffRequest(backend, "/api/quotes", { method: "GET" });
  if (answer.status !== 200 || !Array.isArray(answer.data.quotes)) return fail({ code: answer.status === 0 ? "quote_backend_unreachable" : "quote_list_failed" });
  return ok(
    (answer.data.quotes as Record<string, unknown>[])
      .filter((q) => typeof q.id === "string" && UUID.test(q.id) && typeof q.number === "string")
      .map((q) => ({
        id: q.id as string,
        number: q.number as string,
        status: String(q.status),
        hasPdf: q.has_pdf === true,
        createdAt: String(q.created_at),
        expiresAt: typeof q.expires_at === "string" ? q.expires_at : null,
      })),
  );
}

/** Address of a stored quotation's PDF (served to its owner only). */
export function quotationPdfUrl(id: string): string {
  return `/api/quotes/${encodeURIComponent(id)}/pdf`;
}

/** Forgets which quotations were stored (tests, "Nowa konfiguracja" keeps them on the server). */
export function resetSavedQuotations(): void {
  saved.clear();
  savedQuotes.clear();
}
