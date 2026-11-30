import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addModule } from "@/domain/arrangement/operations";
import type { Arrangement } from "@/domain/arrangement/types";
import type { PriceLookup } from "@/domain/commerce/quote";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import { arrangementKey } from "@/domain/sharing/snapshot";
import { DEFAULT_ENHANCEMENT_OPTIONS } from "@/domain/visualization/enhancement";
import { isMessageKey, translate } from "@/i18n";
import {
  cartClaimFor,
  clearQuotationCache,
  downloadQuotation,
  emailQuotation,
  isValidEmail,
  MAX_GALLERY_IMAGES,
  prepareQuotation,
  resetSavedQuotations,
  saveQuotation,
  savedQuoteFor,
  type QuotationDeps,
  type QuoteRendering,
  type QuoteVisualization,
} from "./quotation";

const FONT_DIR = join(__dirname, "../../public/fonts");
const fonts = {
  regular: readFileSync(join(FONT_DIR, "DejaVuSans.ttf")).toString("base64"),
  bold: readFileSync(join(FONT_DIR, "DejaVuSans-Bold.ttf")).toString("base64"),
};
// 1 × 1 JPEG.
const JPEG =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

/** An accepted AI photograph as the gallery delivers it (PNG + JPEG for the PDF + metadata with its receipt). */
function rendering(index: number, mode: "pathtraced" | "raster" = "raster"): QuoteRendering {
  return {
    png: new Blob([`PNG-${index}`], { type: "image/png" }),
    jpegDataUrl: JPEG,
    meta: {
      view: (["front-right", "front-left", "front"] as const)[index],
      mode,
      samples: mode === "pathtraced" ? 192 : 1,
      targetSamples: 192,
      width: 1920,
      height: 1080,
      durationMs: 1000,
      camera: { position: [4.5, 1.8, 3.3], target: [2, 0.9, 0.4], fov: 40 },
      hiddenWalls: [],
      settings: { width: 1920, height: 1080, quality: "standard", toneMapping: "neutral", exposure: 1, denoise: true, allowRasterFallback: true, frameMargin: 0.1 },
      fallbackReason: null,
      source: "ai",
      review: "accepted",
      enhancement: { options: DEFAULT_ENHANCEMENT_OPTIONS, provider: "openai", model: "gpt-image-2.6-sunburst", width: 1920, height: 1080, receiptId: `r-${index}`, imageHash: "e".repeat(64) },
    },
  };
}

function arrangement(): Arrangement {
  let a: Arrangement = { room: { ...DEFAULT_ROOM, width: 6000 }, modules: [] };
  for (const type of ["cabinet", "clickbed-o", "cabinet"]) {
    const r = addModule(a, type);
    if (!r.ok) throw new Error();
    a = r.value.arrangement;
  }
  return a;
}

/** A quotation gallery of `count` accepted AI photographs of `of` (default: the quoted arrangement). */
function gallery(count: number, of: Arrangement = arrangement()): QuoteVisualization[] {
  return Array.from({ length: count }, (_, i) => ({ ...rendering(i % 3), id: `g-${i + 1}`, arrangementKey: arrangementKey(of) }));
}

function deps(overrides: Partial<QuotationDeps> = {}) {
  const fetchPrices = vi.fn(async (): Promise<PriceLookup> => ({ bySku: new Map([["CB-BED-O-140X200-STANDARD", { amount: 7390, currency: "PLN" }]]) }));
  const base: QuotationDeps = {
    arrangement: arrangement(),
    fetchPrices,
    loadFonts: async () => fonts,
    t: (key, params) => (isMessageKey(key) ? translate("pl", key, params) : key),
    locale: "pl-PL",
    now: () => new Date("2026-11-24T10:00:00Z"),
    backend: null,
  };
  return { deps: { ...base, ...overrides }, fetchPrices };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  clearQuotationCache();
  resetSavedQuotations();
});

describe("quotation pipeline", () => {
  it("prices the complete arrangement and puts the gallery images into one PDF, in gallery order", async () => {
    const { deps: d, fetchPrices } = deps();
    const images = gallery(2);
    const result = await prepareQuotation(images, d);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.quote.modules).toHaveLength(3);
    expect(fetchPrices).toHaveBeenCalledWith(expect.objectContaining({ modules: expect.any(Array) }));
    // The gallery's own images (same objects), nothing rendered again.
    expect(result.value.images).toEqual(images);
    expect(result.value.images.map((i) => i.id)).toEqual(["g-1", "g-2"]);
    expect(new TextDecoder().decode(result.value.pdf.slice(0, 5))).toBe("%PDF-");
    expect(result.value.fileName).toMatch(/^oferta-OF-20261124-[A-Z2-9]{4}\.pdf$/);
  });

  it("reuses the same quotation (images and PDF) for download and e-mail; another gallery is another quotation", async () => {
    const { deps: d, fetchPrices } = deps();
    const images = gallery(2);
    const first = await prepareQuotation(images, d);
    const second = await prepareQuotation([...images], d);
    expect(fetchPrices).toHaveBeenCalledTimes(1);
    expect(first.ok && second.ok && first.value.pdf === second.value.pdf).toBe(true);
    const third = await prepareQuotation(images.slice(0, 1), d); // an image removed: a new quotation
    expect(fetchPrices).toHaveBeenCalledTimes(2);
    expect(third.ok && first.ok && third.value.pdf !== first.value.pdf).toBe(true);
    const reordered = await prepareQuotation([images[1], images[0]], d); // the gallery order matters
    expect(reordered.ok && reordered.value.images.map((i) => i.id)).toEqual(["g-2", "g-1"]);
  });

  it("takes 0 to 6 images, only accepted AI photographs, all of exactly the quoted arrangement", async () => {
    // Without images: a valid quotation, its PDF without any image.
    const none = await prepareQuotation([], deps().deps);
    if (!none.ok) throw new Error(JSON.stringify(none.issues));
    expect(none.value.images).toEqual([]);
    // A local rendering (e.g. a comparison reference) is never a quotation image.
    const local = { ...gallery(1)[0], meta: { ...gallery(1)[0].meta, source: "rendering" as const, review: undefined, enhancement: undefined } };
    expect(await prepareQuotation([local], deps().deps)).toMatchObject({ ok: false, issues: [{ code: "quote_image_not_generated" }] });
    expect(await prepareQuotation([{ ...local, meta: { ...local.meta, source: undefined } }], deps().deps)).toMatchObject({ ok: false, issues: [{ code: "quote_image_not_generated" }] });
    expect(await prepareQuotation(gallery(MAX_GALLERY_IMAGES + 1), deps().deps)).toMatchObject({ ok: false, issues: [{ code: "quote_gallery_full" }] });
    const other = { room: DEFAULT_ROOM, modules: [] };
    const mixed = [...gallery(1), ...gallery(2, other)];
    expect(await prepareQuotation(mixed, deps().deps)).toMatchObject({ ok: false, issues: [{ code: "quote_gallery_stale", params: { count: 2 } }] });
    const six = await prepareQuotation(gallery(MAX_GALLERY_IMAGES), deps().deps);
    expect(six.ok && six.value.images).toHaveLength(6);
  });

  it("stops when prices cannot be validated or the arrangement cannot be ordered", async () => {
    expect(await prepareQuotation(gallery(1), deps({ fetchPrices: async () => Promise.reject(new Error("503")) }).deps)).toMatchObject({
      ok: false,
      issues: [{ code: "quote_prices_unavailable" }],
    });
    const empty = { room: DEFAULT_ROOM, modules: [] };
    expect(await prepareQuotation(gallery(1, empty), deps({ arrangement: empty }).deps)).toMatchObject({ ok: false });
  });

  it("captions every image as an AI photograph and keeps each image's own aspect ratio", async () => {
    const [base] = gallery(1);
    const ai: QuoteVisualization = {
      ...base,
      id: "g-ai",
      meta: {
        ...base.meta,
        source: "ai",
        review: "accepted",
        enhancement: { options: DEFAULT_ENHANCEMENT_OPTIONS, provider: "test", model: null, width: 1080, height: 1350, receiptId: "6f2b8a4e-1c2d-4e5f-9a6b-7c8d9e0f1a2b", imageHash: "e".repeat(64), sourceGalleryId: base.id },
      },
    };
    const t = vi.fn((key: string, params?: Readonly<Record<string, string | number>>) => (isMessageKey(key) ? translate("pl", key, params) : key));
    const result = await prepareQuotation([base, ai], deps({ t }).deps);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const captions = t.mock.calls.map(([key]) => key).filter((k) => k.startsWith("quote.renderingCaption"));
    expect(captions).toEqual(["quote.renderingCaptionAi", "quote.renderingCaptionAi"]);
  });

  it("never quotes a pending or rejected AI image, nor one without its generation receipt", async () => {
    const [base] = gallery(1);
    const ai = (review: "pending" | "accepted" | "rejected", receipt = true): QuoteVisualization => ({
      ...base,
      id: `g-ai-${review}`,
      meta: {
        ...base.meta,
        source: "ai",
        review,
        enhancement: { options: DEFAULT_ENHANCEMENT_OPTIONS, provider: "test", model: null, width: 1536, height: 864, ...(receipt ? { receiptId: "6f2b8a4e-1c2d-4e5f-9a6b-7c8d9e0f1a2b", imageHash: "e".repeat(64) } : {}) },
      },
    });
    for (const image of [ai("pending"), ai("rejected"), ai("accepted", false)]) {
      expect(await prepareQuotation([base, image], deps().deps)).toMatchObject({ ok: false, issues: [{ code: "quote_gallery_unaccepted" }] });
    }
    const accepted = await prepareQuotation([base, ai("accepted")], deps().deps);
    expect(accepted.ok && accepted.value.images.map((i) => i.id)).toEqual([base.id, "g-ai-accepted"]);
  });
});

const QUOTE_ID = "3f2b8a4e-1c2d-4e5f-9a6b-7c8d9e0f1a2b";
const CONFIG_URL = "https://configurator.example.pl/c/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

type Call = { method: string; path: string; headers: Record<string, string>; json?: Record<string, unknown>; body?: unknown };

/** The configurator's server (BFF) as the browser sees it: answers by "METHOD path". */
function server(answers: Record<string, (Response | Error)[]>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("https://cfg.test", "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = { method: init?.method ?? "GET", path, headers };
    if (headers["Content-Type"] === "application/json") call.json = JSON.parse(String(init?.body));
    else call.body = init?.body;
    calls.push(call);
    const queue = answers[`${call.method} ${path}`];
    const next = queue?.shift();
    if (!next || next instanceof Error) throw next ?? new Error(`unexpected ${call.method} ${path}`);
    return next;
  });
  return { backend: { baseUrl: "https://cfg.test", fetch: fetch as unknown as typeof globalThis.fetch }, calls };
}

const reserved = () => json(201, { id: QUOTE_ID, number: "OF-20261124-7K3QZD", createdAt: "2026-11-24T10:00:00+00:00", expiresAt: "2027-01-23T10:00:00+00:00", configurationUrl: CONFIG_URL });
const Q = `/api/quotes/${QUOTE_ID}`;

describe("quotation reservation (number and configuration link from the server)", () => {
  it("uses the server's number and prints the configuration link of the quoted snapshot in the PDF", async () => {
    const { backend: b, calls } = server({ "POST /api/quotes": [reserved()] });
    const result = await prepareQuotation(gallery(1), deps({ backend: b }).deps);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.quote.number).toBe("OF-20261124-7K3QZD");
    expect(result.value.remote).toEqual({ id: QUOTE_ID, configurationUrl: CONFIG_URL });
    expect(result.value.fileName).toBe("oferta-OF-20261124-7K3QZD.pdf");
    const pdfText = new TextDecoder("latin1").decode(result.value.pdf);
    expect(pdfText).toContain(`/URI (${CONFIG_URL})`);
    // The reservation carries the configuration snapshot (no prices, no session data) and the CSRF header.
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["X-Multi3D-Request"]).toBe("1");
    const snapshot = calls[0].json!.snapshot as Record<string, unknown>;
    expect(snapshot.format).toBe("multi3d-configuration-snapshot");
    expect((snapshot.arrangement as { modules: unknown[] }).modules).toHaveLength(3);
    expect(JSON.stringify(snapshot)).not.toMatch(/price|email|session|cart/i);
  });

  it("falls back to a local, unstored quotation without a link when the server cannot reserve it", async () => {
    const { backend: b } = server({ "POST /api/quotes": [json(503, { code: "backend_not_configured" })] });
    const result = await prepareQuotation(gallery(1), deps({ backend: b }).deps);
    if (!result.ok) throw new Error();
    expect(result.value.remote).toBeNull();
    expect(result.value.quote.number).toMatch(/^OF-20261124-[A-Z2-9]{4}$/);
    expect(new TextDecoder("latin1").decode(result.value.pdf)).not.toContain("/URI");
    expect(await saveQuotation(result.value, b)).toMatchObject({ ok: false, issues: [{ code: "quote_reserve_failed" }] });
  });

  it("refuses a quotation when the live configuration changed meanwhile", async () => {
    const other = { room: DEFAULT_ROOM, modules: [] };
    expect(await prepareQuotation(gallery(1), deps({ current: () => other }).deps)).toMatchObject({ ok: false, issues: [{ code: "quote_configuration_changed" }] });
  });
});

describe("quotation storage and e-mail (through the configurator's server)", () => {
  async function prepared(b: ReturnType<typeof server>["backend"]) {
    const r = await prepareQuotation(gallery(1), deps({ backend: b }).deps);
    if (!r.ok || !r.value.remote) throw new Error(JSON.stringify(r));
    return r.value;
  }

  it("validates the address before contacting the server", async () => {
    expect(isValidEmail("klient@example.pl")).toBe(true);
    for (const bad of ["", "klient", "a@b", "a@b.c", "a b@c.pl", "a@b.pl,c@d.pl", "x@y.pl\r\nBcc: z@w.pl"]) expect(isValidEmail(bad)).toBe(false);
    const { backend: b, calls } = server({ "POST /api/quotes": [reserved()] });
    expect(await emailQuotation(await prepared(b), "nope", b)).toMatchObject({ ok: false, issues: [{ code: "quote_invalid_email" }] });
    expect(calls).toHaveLength(1); // the reservation only
  });

  it("stores the document, the PDF and the PNGs by quotation id, then registers its e-mail delivery (concept: nothing is sent)", async () => {
    const { backend: b, calls } = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(201, { stored: true })],
      [`POST ${Q}/pdf`]: [json(201, { stored: true })],
      [`POST ${Q}/renderings/1`]: [json(201, { stored: true })],
      [`POST ${Q}/email`]: [json(200, { registered: true, sent: false, concept: true })],
    });
    const q = await prepared(b);
    expect(await emailQuotation(q, " klient@example.pl ", b)).toEqual({ ok: true, value: true });
    const [, put, pdf, png, mail] = calls;
    expect(put.json!.quote).toEqual(JSON.parse(JSON.stringify(q.quote)));
    // Gallery references: each image's metadata with its gallery id and source, in gallery order.
    expect(put.json!.renderings).toEqual(q.images.map((i) => ({ ...JSON.parse(JSON.stringify(i.meta)), galleryId: i.id, source: "ai" })));
    expect(put.json).not.toHaveProperty("pdf"); // no binaries in the database record
    expect(put.json!.configurationUrl).toBe(q.remote!.configurationUrl);
    expect(pdf.headers["Content-Type"]).toBe("application/pdf");
    expect(pdf.body).toBe(q.pdf);
    expect(png.headers["Content-Type"]).toBe("image/png");
    expect(png.body).toBe(q.images[0].png);
    expect(mail.json).toEqual({ email: "klient@example.pl" });
    // The quotation number is never used to address anything.
    expect(calls.every((c) => !c.path.includes("OF-"))).toBe(true);
    expect(savedQuoteFor(arrangement())).toEqual({ id: QUOTE_ID, number: "OF-20261124-7K3QZD" });
  });

  it("stores each quotation once (download, then e-mail), and accepts an earlier store (409)", async () => {
    const { backend: b, calls } = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(409, { code: "quote_already_stored" })],
      [`POST ${Q}/pdf`]: [json(200, { stored: true })],
      [`POST ${Q}/renderings/1`]: [json(200, { stored: true })],
      [`POST ${Q}/email`]: [json(200, { registered: true, sent: false, concept: true })],
    });
    const q = await prepared(b);
    expect(await saveQuotation(q, b)).toEqual({ ok: true, value: { number: q.quote.number } });
    expect(await emailQuotation(q, "klient@example.pl", b)).toEqual({ ok: true, value: true });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/quotes", `PUT ${Q}`, `POST ${Q}/pdf`, `POST ${Q}/renderings/1`, `POST ${Q}/email`]);
  });

  it("reports the server's actual failure", async () => {
    const { backend: b } = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(201, {}), json(500, {})],
      [`POST ${Q}/pdf`]: [json(201, {})],
      [`POST ${Q}/renderings/1`]: [json(201, {})],
      [`POST ${Q}/email`]: [json(500, { code: "inquiry_failed" }), json(429, { code: "rate_limited" })],
    });
    const q = await prepared(b);
    expect(await emailQuotation(q, "klient@example.pl", b)).toMatchObject({ ok: false, issues: [{ code: "quote_registration_failed" }] });
    expect(await emailQuotation(q, "klient@example.pl", b)).toMatchObject({ ok: false, issues: [{ code: "quote_email_rate_limited" }] });
    resetSavedQuotations();
    expect(await saveQuotation(q, b)).toMatchObject({ ok: false, issues: [{ code: "quote_save_failed", params: { status: 500 } }] });
    resetSavedQuotations();
    expect(await saveQuotation(q, server({ [`PUT ${Q}`]: [new Error("offline")] }).backend)).toMatchObject({ ok: false, issues: [{ code: "quote_backend_unreachable" }] });
    // A rejected image upload is a failed save (never reported as stored).
    const rejected = server({ [`PUT ${Q}`]: [json(201, {})], [`POST ${Q}/pdf`]: [json(201, {})], [`POST ${Q}/renderings/1`]: [json(422, { code: "invalid_image" })] });
    expect(await saveQuotation(q, rejected.backend)).toMatchObject({ ok: false, issues: [{ code: "quote_save_failed" }] });
  });

  it("downloads the PDF only after the quotation is stored and registered as an inquiry", async () => {
    const order: string[] = [];
    const { backend: b, calls } = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(201, {})],
      [`POST ${Q}/pdf`]: [json(201, {})],
      [`POST ${Q}/renderings/1`]: [json(201, {})],
      [`POST ${Q}/inquiry`]: [json(201, { registered: true, delivery: "pdf" }), json(200, { registered: true, delivery: "both" })],
      [`POST ${Q}/email`]: [json(200, { registered: true, sent: false, concept: true })],
    });
    const q = await prepared(b);
    const save = vi.fn(() => order.push("download"));
    expect(await downloadQuotation(q, b, save)).toEqual({ ok: true, value: true });
    expect(save).toHaveBeenCalledWith(q);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/quotes", `PUT ${Q}`, `POST ${Q}/pdf`, `POST ${Q}/renderings/1`, `POST ${Q}/inquiry`]);
    expect(calls[4].json).toEqual({ delivery: "pdf" });
    // The same quotation e-mailed afterwards: the shop updates the same inquiry (same id, no new reservation).
    expect(await emailQuotation(q, "klient@example.pl", b)).toEqual({ ok: true, value: true });
    expect(calls.filter((c) => c.path === "/api/quotes")).toHaveLength(1);
    expect(calls.at(-1)!.path).toBe(`${Q}/email`);
  });

  it("never downloads or reports success when the inquiry is not registered", async () => {
    const save = vi.fn();
    // Registration refused by the shop.
    const refused = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(201, {})],
      [`POST ${Q}/pdf`]: [json(201, {})],
      [`POST ${Q}/renderings/1`]: [json(201, {})],
      [`POST ${Q}/inquiry`]: [json(500, { code: "inquiry_failed" }), json(201, { registered: false }), new Error("offline")],
      [`POST ${Q}/email`]: [json(500, { code: "inquiry_failed" })],
    });
    const q = await prepared(refused.backend);
    expect(await downloadQuotation(q, refused.backend, save)).toMatchObject({ ok: false, issues: [{ code: "quote_registration_failed", params: { status: 500 } }] });
    expect(await downloadQuotation(q, refused.backend, save)).toMatchObject({ ok: false, issues: [{ code: "quote_registration_failed" }] });
    expect(await downloadQuotation(q, refused.backend, save)).toMatchObject({ ok: false, issues: [{ code: "quote_backend_unreachable" }] });
    expect(await emailQuotation(q, "klient@example.pl", refused.backend)).toMatchObject({ ok: false, issues: [{ code: "quote_registration_failed" }] });
    // Not stored (so not registrable).
    resetSavedQuotations();
    const unsaved = server({ [`PUT ${Q}`]: [json(500, {})] });
    expect(await downloadQuotation(q, unsaved.backend, save)).toMatchObject({ ok: false, issues: [{ code: "quote_save_failed" }] });
    expect(unsaved.calls.some((c) => c.path.endsWith("/inquiry"))).toBe(false);
    // Never reserved on the server (local-only PDF).
    clearQuotationCache();
    const local = await prepareQuotation(gallery(1), deps({ backend: server({ "POST /api/quotes": [new Error("offline")] }).backend }).deps);
    expect(local.ok && local.value.remote).toBeNull();
    if (local.ok) expect(await downloadQuotation(local.value, refused.backend, save)).toMatchObject({ ok: false });
    expect(save).not.toHaveBeenCalled();
  });

  it("links the cart hand-off with a single-use claim of the stored quotation, never with its number", async () => {
    const { backend: b } = server({
      "POST /api/quotes": [reserved()],
      [`PUT ${Q}`]: [json(201, {})],
      [`POST ${Q}/pdf`]: [json(201, {})],
      [`POST ${Q}/renderings/1`]: [json(201, {})],
      [`POST ${Q}/cart-claim`]: [json(200, { claim: "c".repeat(43) })],
    });
    expect(await cartClaimFor(arrangement(), b)).toBeNull(); // nothing stored yet
    await saveQuotation(await prepared(b), b);
    expect(await cartClaimFor(arrangement(), b)).toBe("c".repeat(43));
    expect(await cartClaimFor({ room: DEFAULT_ROOM, modules: [] }, b)).toBeNull(); // another arrangement
  });
});
