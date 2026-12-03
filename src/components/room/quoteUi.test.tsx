// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planCoverage } from "@/components/three/photo/photoCamera";
import type { RenderedPhoto } from "@/components/three/photo/photoEngine";
import { clearPhotoCache, registerPhotoRenderer, type PhotoRequest } from "@/components/three/photo/photoService";
import { DEFAULT_PHOTO_SETTINGS } from "@/components/three/photo/photoSettings";
import { addModule, setPlacement } from "@/domain/arrangement/operations";
import type { Arrangement } from "@/domain/arrangement/types";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import { arrangementKey } from "@/domain/sharing/snapshot";
import { DEFAULT_ENHANCEMENT_OPTIONS } from "@/domain/visualization/enhancement";
import { useLocaleStore } from "@/i18n";
import { clearQuotationCache, resetSavedQuotations } from "@/services/quotation";
import { useArrangementStore } from "@/store/useArrangementStore";
import { quotableImages, useQuoteGalleryStore } from "@/store/useQuoteGalleryStore";
import { FurnitureContextMenu } from "./FurnitureContextMenu";
import { OrderDialog } from "./OrderDialog";
import { aiCameras } from "./QuoteGallery";
import { ActionNotice } from "./ViewOverlay";

// "Wygeneruj wizualizację 3D" is switched off in the product (featureSwitches.ts); these tests cover the
// generation itself, so they run with it on; "AI generation switched off" checks the product state.
const switches = vi.hoisted(() => ({ aiGenerate: true }));
vi.mock("./featureSwitches", () => ({
  get AI_GENERATE_ENABLED() {
    return switches.aiGenerate;
  },
}));

const store = () => useArrangementStore.getState();
const gallery = () => useQuoteGalleryStore.getState();

// The PDF gets a JPEG copy of each PNG; jsdom cannot decode images, so the copy and the decoding of an
// AI result are stubbed (the rest of the capture runs for real).
const decoded = vi.hoisted(() => ({ width: 1920, height: 1080 }));
vi.mock("@/components/three/photo/quoteCapture", async (importActual) => {
  const actual = await importActual<typeof import("@/components/three/photo/quoteCapture")>();
  const jpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
  return {
    ...actual,
    visualizationCapture: (renderer: Parameters<typeof actual.visualizationCapture>[0]) => actual.visualizationCapture(renderer, undefined, async () => jpeg),
    decodeToQuoteImage: async () => ({ png: new Blob(["ai-png"], { type: "image/png" }), jpegDataUrl: jpeg, ...decoded }),
  };
});

/** One photo as the photorealistic pipeline returns it, for the requested view. */
function fakePhoto(request: PhotoRequest, n = 0): RenderedPhoto[] {
  return [
    {
      viewId: request.view ?? "front-right",
      blob: new Blob([`png-${n}`], { type: "image/png" }),
      width: 1920,
      height: 1080,
      mode: "pathtraced",
      samples: 192,
      targetSamples: 192,
      durationMs: 900,
      camera: { position: [4, 1.8, 3], target: [2, 0.9, 0.4], fov: 40, aspect: 16 / 9, near: 0.05, far: 30 },
      hiddenWalls: [],
      settings: DEFAULT_PHOTO_SETTINGS,
      fallbackReason: null,
      timings: {},
    },
  ];
}

/** A renderer that counts its calls (each image has distinct bytes). */
function renderer() {
  let n = 0;
  return vi.fn(async (request: PhotoRequest) => fakePhoto(request, ++n));
}

const fonts = join(__dirname, "../../../public/fonts");
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const QUOTE_ID = "3f2b8a4e-1c2d-4e5f-9a6b-7c8d9e0f1a2b";
type Api = (key: string, init?: RequestInit) => Response | Promise<Response>;

/** fetch: fonts from disk, /api/* answered by `api` ("METHOD path"); AI provider "not configured" by default. */
function stubFetch(api: Api) {
  const calls: { key: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/")) return new Response(readFileSync(join(fonts, url.replace("/fonts/", ""))));
      const key = `${init?.method ?? "GET"} ${url}`;
      calls.push({ key, init });
      if (key === "GET /api/visualizations/generate") return (await api(key, init)) ?? Response.json({ available: false });
      return api(key, init);
    }),
  );
  return calls;
}

const RECEIPT = "6f2b8a4e-1c2d-4e5f-9a6b-7c8d9e0f1a2b";
const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** An AI photograph as the gallery keeps it (optionally accepted), with a comparison reference. */
function seedPhoto(options: { accepted?: boolean; reference?: boolean } = {}): string {
  const id = `ai-${gallery().images.length + 1}`;
  act(() => {
    gallery().add({
      id,
      arrangementKey: arrangementKey(store().arrangement),
      png: new Blob([`ai-png-${id}`], { type: "image/png" }),
      jpegDataUrl: JPEG,
      reference: options.reference === false ? null : new Blob([`reference-${id}`], { type: "image/png" }),
      meta: {
        view: "front-right",
        mode: "raster",
        samples: 0,
        targetSamples: 0,
        width: 2048,
        height: 1152,
        durationMs: 0,
        camera: { position: [4.5, 1.6, 4.2], target: [2.5, 0.9, 0.5], fov: 40 },
        hiddenWalls: [],
        settings: DEFAULT_PHOTO_SETTINGS,
        fallbackReason: null,
        source: "ai",
        review: "pending",
        enhancement: { options: DEFAULT_ENHANCEMENT_OPTIONS, provider: "openai", model: "gpt-image-2.6-sunburst", width: 2048, height: 1152, receiptId: RECEIPT, imageHash: "e".repeat(64) },
      },
    });
    if (options.accepted !== false) gallery().accept(id);
  });
  return id;
}

/** The configurator server: AI provider (optional), estimate, generation, shop answers. */
function server(options: { ai?: boolean; generate?: (n: number, body: Record<string, unknown>) => Response | Promise<Response>; shop?: Record<string, () => Response> } = {}) {
  let generations = 0;
  const quoteId = QUOTE_ID;
  const usage = () => ({ attempts: generations, successful: generations, reportedTokens: 0, calculatedCostMicro: 0, pendingReservationMicro: 0, unknownUsage: 0 });
  const calls = stubFetch(async (key, init) => {
    if (options.shop?.[key]) return options.shop[key]();
    if (key === "GET /api/visualizations/generate")
      return options.ai === false ? Response.json({ available: false }) : Response.json({ available: true, paid: true, provider: "openai", model: "gpt-image-2.6-sunburst", usage: usage() });
    if (key.startsWith("POST /api/visualizations/generate/estimate")) {
      const count = Number(new URL(key.split(" ")[1], "http://x").searchParams.get("count"));
      const per = { textInputTokens: 3200, imageInputTokens: 0, imageOutputTokens: 1413, totalTokens: 4613, costMicro: 58390, reservationMicro: 264000 };
      const times = (n: number) => Object.fromEntries(Object.entries(per).map(([k, v]) => [k, v * n]));
      return Response.json({ quality: "high", size: "2048x1152", count, perImage: { ...per, basis: {} }, combined: times(count) });
    }
    if (key === "POST /api/visualizations/generate") {
      generations += 1;
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      if (options.generate) return options.generate(generations, body);
      const image = new TextEncoder().encode(`ai-photo-${generations}`);
      return new Response(image as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "X-Generation-Receipt": RECEIPT,
          "X-Generation-Image-Sha256": hex(image),
          "X-Generation-Scene-Sha256": "d".repeat(64),
          "X-Generation-Arrangement-Sha256": "a".repeat(64),
          "X-Generation-Prompt-Version": "p1-0123456789abcdef",
          "X-Generation-Context-Sha256": "c".repeat(64),
          "X-Generation-Preset": "detail",
          "X-Generation-Provider": "openai",
          "X-Generation-Model": "gpt-image-2.6-sunburst",
          "X-Generation-Cost-Micro": "61234",
          "X-Generation-Duration-Ms": "41000",
          "X-Generation-Camera": btoa(JSON.stringify({ view: "front-right", position: [4500, 1600, 4200], target: [2500, 900, 500], fov: 40 })),
        },
      });
    }
    if (key === "POST /api/quotes")
      return Response.json(
        { id: quoteId, number: "OF-20261124-SRV7QZ", createdAt: "2026-11-24T10:00:00Z", expiresAt: "2027-01-23T10:00:00Z", configurationUrl: "https://cfg.test/c/" + "a".repeat(43) },
        { status: 201 },
      );
    if (key === "GET /api/quotes") return Response.json({ quotes: [] });
    if (key === `POST /api/quotes/${quoteId}/inquiry`) return Response.json({ registered: true, delivery: "pdf" }, { status: 201 });
    if (key === `POST /api/quotes/${quoteId}/email`) return Response.json({ registered: true, sent: false, concept: true });
    if (key.startsWith(`PUT /api/quotes/${quoteId}`) || key.startsWith(`POST /api/quotes/${quoteId}/`)) return Response.json({ stored: true }, { status: 201 });
    return Response.json({ code: "shop_not_configured" }, { status: 503 });
  });
  return { calls, generations: () => generations };
}

const generateButton = () => screen.getByRole("button", { name: "Wygeneruj wizualizację 3D" });
const thumbnails = () => within(screen.getByRole("list", { name: "Wizualizacje w galerii" })).queryAllByRole("button", { name: /^Pokaż wizualizację/ });

afterEach(() => {
  cleanup();
  registerPhotoRenderer(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  switches.aiGenerate = true;
  useLocaleStore.setState({ locale: "pl" });
  store().reset();
  clearQuotationCache();
  resetSavedQuotations();
  clearPhotoCache();
  URL.revokeObjectURL = vi.fn();
  gallery().clear(); // before the counting mocks: the previous test's images are released here
  let urls = 0;
  URL.createObjectURL = vi.fn(() => `blob:image-${++urls}`) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
  useQuoteGalleryStore.setState({ aiAvailable: null, options: DEFAULT_ENHANCEMENT_OPTIONS, aiCamera: "auto", uncovered: [] });
  for (const type of ["cabinet", "clickbed-o", "cabinet"]) store().addModule(type);
});

describe("Oferta and Zamówienie: one dialog", () => {
  it("Zamówienie opens the ordering tab with its title; the quotation tab is named Oferta", () => {
    render(<OrderDialog onClose={() => {}} initialTab="arrangement" />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Zamówienie");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Cały układ (3)", "Oferta"]);
    expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(screen.queryByText(/Tylko/)).toBeNull();
    expect(screen.getAllByRole("article")).toHaveLength(3);
  });

  it("Oferta opens the quotation tab directly, and the title follows the active tab", () => {
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    const title = () => screen.getByRole("heading", { level: 2 }).textContent;
    expect(title()).toBe("Oferta");
    expect(screen.getByRole("tab", { name: "Oferta" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").hasAttribute("data-quote-panel") || screen.getByRole("tabpanel").querySelector("[data-quote-panel]")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Cały układ (3)" }));
    expect(title()).toBe("Zamówienie");
    fireEvent.click(screen.getByRole("tab", { name: "Oferta" }));
    expect(title()).toBe("Oferta");
  });

  it("offers only the AI visualization: no local rendering for customers, the new empty message, optional images", async () => {
    server();
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    expect(screen.queryByText("Liczba wizualizacji 3D")).toBeNull();
    for (const label of ["Pora dnia", "Styl oświetlenia", "Typ pomieszczenia", "Elementy dekoracyjne", "Obecność osób", "Dodatkowe instrukcje"]) expect(screen.getByLabelText(label)).toBeTruthy();
    expect((screen.getByLabelText("Pora dnia") as HTMLSelectElement).selectedOptions[0].textContent).toBe("Automatycznie");
    expect((screen.getByLabelText("Styl oświetlenia") as HTMLSelectElement).selectedOptions[0].textContent).toBe("Automatycznie");
    expect(screen.queryByText(/Jak na renderingu/)).toBeNull();
    // The single photographic generation option.
    expect(await waitFor(() => generateButton())).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Dodaj wizualizację|Renderuj obraz/ })).toBeNull();
    expect(screen.queryByLabelText("Ujęcie kamery")).toBeNull();
    expect(screen.getByText("Galeria jest pusta. Wybierz opcje i kliknij „Wygeneruj wizualizację 3D”.")).toBeTruthy();
    // A quotation does not need images.
    expect((screen.getByRole("button", { name: "Zapisz PDF na komputerze" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Wyślij ofertę e-mailem" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says plainly when no AI provider is configured (nothing simulated)", async () => {
    server({ ai: false });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    await waitFor(() => expect(screen.getByText(/Generowanie AI nie jest włączone na tym serwerze/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Wygeneruj wizualizację 3D" })).toBeNull();
  });

  it("the enhancement options never change the furniture configuration", () => {
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    const before = JSON.stringify(store().arrangement);
    fireEvent.change(screen.getByLabelText("Pora dnia"), { target: { value: "evening" } });
    fireEvent.change(screen.getByLabelText("Obecność osób"), { target: { value: "one" } });
    fireEvent.change(screen.getByLabelText("Dodatkowe instrukcje"), { target: { value: "rośliny przy oknie" } });
    expect(gallery().options).toMatchObject({ timeOfDay: "evening", people: "one", instructions: "rośliny przy oknie" });
    expect(JSON.stringify(store().arrangement)).toBe(before);
  });

  it("validates the e-mail address in the form", async () => {
    server({ ai: false });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    fireEvent.click(screen.getByRole("button", { name: "Wyślij ofertę e-mailem" }));
    fireEvent.change(screen.getByLabelText("Adres e-mail odbiorcy"), { target: { value: "klient@" } });
    fireEvent.submit(screen.getByLabelText("Adres e-mail odbiorcy").closest("form")!);
    expect(screen.getByRole("alert").textContent).toBe("Podaj poprawny adres e-mail.");
    expect(screen.queryByRole("alertdialog")).toBeNull(); // the address is checked first
  });
});

describe("quotation gallery", () => {
  it("one generated photograph is exactly one gallery entry; selects, previews, compares and removes it", async () => {
    server({ ai: false });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    const ids = [seedPhoto(), seedPhoto(), seedPhoto()];
    expect(thumbnails()).toHaveLength(3);
    expect(gallery().images.map((i) => i.id)).toEqual(ids);
    // The newest is selected and shown large; its reference is only in the comparison.
    expect(thumbnails().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "true"]);
    const photo = () => screen.getByRole("img", { name: "Zdjęcie AI" }) as HTMLImageElement;
    expect(photo().src).toBe(gallery().images[2].url);
    fireEvent.click(screen.getByRole("button", { name: "Konfiguracja (wzorzec)" }));
    expect((screen.getByRole("img", { name: "Konfiguracja (wzorzec)" }) as HTMLImageElement).src).toBe(gallery().images[2].reference!.url);
    expect(thumbnails()).toHaveLength(3); // no thumbnail for a reference
    fireEvent.click(thumbnails()[0]);
    expect(photo().src).toBe(gallery().images[0].url);
    expect(screen.getByText(/Wizualizacja 1 z 3/)).toBeTruthy();
    // Removing a photograph releases its reference with it.
    fireEvent.click(screen.getByRole("button", { name: "Usuń wizualizację 2" }));
    expect(gallery().images.map((i) => i.id)).toEqual([ids[0], ids[2]]);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("stays the same when switching tabs and when the dialog is closed and reopened", async () => {
    server({ ai: false });
    const view = render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    seedPhoto();
    seedPhoto();
    fireEvent.click(thumbnails()[0]);
    const ids = gallery().images.map((i) => i.id);
    fireEvent.click(screen.getByRole("tab", { name: "Cały układ (3)" }));
    expect(screen.queryByRole("list", { name: "Wizualizacje w galerii" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Oferta" }));
    expect(thumbnails()).toHaveLength(2);
    expect(thumbnails().map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    view.unmount();
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    expect(gallery().images.map((i) => i.id)).toEqual(ids);
    expect(thumbnails()).toHaveLength(2);
  });

  it("marks images of an earlier configuration and keeps them out of the quotation", async () => {
    server({ ai: false });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    seedPhoto();
    act(() => store().addModule("cabinet"));
    expect(screen.getByText(/Konfiguracja zmieniła się po wykonaniu 1 wizualizacji/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Zapisz PDF na komputerze" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Usuń nieaktualne" }));
    expect(gallery().images).toHaveLength(0);
  });

  it("a local rendering can never become a gallery entry", () => {
    const added = gallery().add({
      id: "local",
      arrangementKey: arrangementKey(store().arrangement),
      png: new Blob(["png"]),
      jpegDataUrl: JPEG,
      meta: { view: "front", mode: "pathtraced", samples: 192, targetSamples: 192, width: 1920, height: 1080, durationMs: 1, camera: { position: [0, 0, 0], target: [0, 0, 0], fov: 40 }, hiddenWalls: [], settings: DEFAULT_PHOTO_SETTINGS, fallbackReason: null, source: "rendering" },
    });
    expect(added).toBe(false);
    expect(gallery().images).toHaveLength(0);
  });

  it("references never leave the gallery: the quotation images carry no reference and count only photographs", () => {
    seedPhoto();
    seedPhoto({ accepted: false });
    expect(gallery().images.every((i) => i.reference)).toBe(true);
    const quoted = quotableImages(gallery().images);
    expect(quoted).toHaveLength(1);
    expect(quoted[0]).not.toHaveProperty("reference");
    expect(quoted[0].png).toBe(gallery().images[0].png);
  });
});

describe("AI generation switched off (featureSwitches.AI_GENERATE_ENABLED = false, as shipped)", () => {
  it("keeps the generate button disabled and never sends a generation request", async () => {
    switches.aiGenerate = false;
    registerPhotoRenderer(renderer());
    const { calls } = server();
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    await waitFor(() => expect(screen.getByText(/generowane bezpośrednio z danych konfiguracji/)).toBeTruthy());
    const button = await waitFor(() => generateButton());
    expect(button.getAttribute("data-count")).toBe("1"); // planned as usual: only the action is off
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(gallery().job).toBeNull();
    expect(calls.filter((c) => c.key === "POST /api/visualizations/generate")).toHaveLength(0);
  });
});

describe("AI photograph from the configuration data (mocked server; no image upload)", () => {
  it("generates from the configuration data: one photograph, one gallery entry, its reference attached; pending review", async () => {
    const render3d = renderer();
    registerPhotoRenderer(render3d);
    const { calls } = server();
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    await waitFor(() => expect(screen.getByText(/generowane bezpośrednio z danych konfiguracji/)).toBeTruthy());
    expect(screen.queryByText(/Ekonomiczna|Standardowa|Szczegółowa/)).toBeNull(); // no quality choice
    const button = await waitFor(() => generateButton());
    expect(button.getAttribute("data-count")).toBe("1");
    await waitFor(() => expect(document.querySelector("[data-estimate-cost]")?.textContent).toBe("$0.05839"));
    fireEvent.click(button);
    await waitFor(() => expect(gallery().job).toBeNull());
    const sent = calls.filter((c) => c.key === "POST /api/visualizations/generate");
    expect(sent).toHaveLength(1);
    const body = JSON.parse(String(sent[0].init!.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["camera", "options", "snapshot"]); // no image, no model, no quality
    expect((body.snapshot as { format: string }).format).toBe("multi3d-configuration-snapshot");
    // Exactly one gallery entry; the local rendering is only its internal reference (same scene camera, mm → m).
    expect(gallery().images).toHaveLength(1);
    expect(thumbnails()).toHaveLength(1);
    expect(render3d).toHaveBeenCalledTimes(1);
    expect(render3d.mock.calls[0][0].camera).toEqual({ position: [4.5, 1.6, 4.2], target: [2.5, 0.9, 0.5], fov: 40 });
    const [image] = gallery().images;
    expect(image.meta.source).toBe("ai");
    expect(image.meta.review).toBe("pending");
    expect(image.included).toBe(false);
    expect(image.reference?.png).toBeInstanceOf(Blob);
    expect(image.meta.enhancement).toMatchObject({ receiptId: RECEIPT, sourceHash: "d".repeat(64), promptVersion: "p1-0123456789abcdef", costMicro: 61234, preset: "detail" });
    expect(image.meta.enhancement?.sourceGalleryId).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Konfiguracja (wzorzec)" }));
    expect(screen.getByRole("img", { name: "Konfiguracja (wzorzec)" })).toBeTruthy();
  });

  it("without a reference rendering the photograph is kept, and the customer is told it cannot be compared", async () => {
    registerPhotoRenderer(vi.fn(async () => Promise.reject(Object.assign(new Error("gpu"), { code: "failed" }))));
    server();
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(gallery().job).toBeNull());
    expect(gallery().images).toHaveLength(1);
    expect(gallery().images[0].reference).toBeUndefined();
    expect(screen.getByRole("alert").textContent).toBe("Nie udało się wykonać renderingu wzorcowego konfiguracji; zdjęcia AI nie można z nim porównać.");
  });

  it("animates while generating: real stages with elapsed time, no percentage, existing images stay; no duplicate request", async () => {
    registerPhotoRenderer(renderer());
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { generations } = server({
      generate: async (n) => {
        const image = new TextEncoder().encode(`ai-${n}`);
        await gate;
        return new Response(image as BodyInit, { headers: { "Content-Type": "image/png", "X-Generation-Receipt": RECEIPT, "X-Generation-Image-Sha256": hex(image), "X-Generation-Camera": btoa(JSON.stringify({ view: "front", position: [1, 2, 3], target: [0, 0, 0], fov: 40 })) } });
      },
    });
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    // Empty gallery: the skeleton takes the preview's place.
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(document.querySelector("[data-gallery-progress]")?.getAttribute("data-phase")).toBe("generating"));
    expect(document.querySelector("[data-gallery-preview] [data-gallery-skeleton]")).toBeTruthy();
    const status = () => within(document.querySelector("[data-gallery-progress]") as HTMLElement).getByRole("status").textContent;
    expect(status()).toMatch(/^Generowanie wizualizacji… · \d+ s$/);
    expect(status()).not.toMatch(/%/);
    expect((generateButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(generateButton()); // a duplicate click while running sends nothing
    release!();
    await waitFor(() => expect(gallery().job).toBeNull());
    expect(generations()).toBe(1);
    expect(document.querySelector("[data-gallery-progress]")).toBeNull();
    expect(document.querySelector("[data-gallery-skeleton]")).toBeNull();
    // Review: accept / reject.
    const [ai] = gallery().images;
    expect((screen.getByRole("checkbox", { name: /W ofercie/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Akceptuj do oferty" }));
    expect(quotableImages(gallery().images).map((i) => i.id)).toEqual([ai.id]);
    act(() => gallery().reject(ai.id));
    expect(quotableImages(gallery().images)).toHaveLength(0);
  });

  it("with images in the gallery they stay visible and selectable while generating; the skeleton is an extra tile", async () => {
    registerPhotoRenderer(renderer());
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server({
      generate: async () => {
        await gate;
        return Response.json({ code: "generation_failed" }, { status: 502 });
      },
    });
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    const first = seedPhoto();
    const second = seedPhoto();
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(document.querySelector("[data-gallery-progress]")?.getAttribute("data-phase")).toBe("generating"));
    expect(screen.getByRole("img", { name: "Zdjęcie AI" })).toBeTruthy();
    expect(document.querySelector("[data-gallery-thumbnails] [data-gallery-skeleton]")).toBeTruthy();
    fireEvent.click(thumbnails()[0]);
    expect(gallery().selectedId).toBe(first);
    release!();
    await waitFor(() => expect(gallery().job).toBeNull());
    // The failure leaves the gallery as it was (images, order and selection).
    expect(gallery().images.map((i) => i.id)).toEqual([first, second]);
    expect(gallery().selectedId).toBe(first);
    expect(screen.getByRole("alert").textContent).toBe("Generowanie AI nie powiodło się (kod 502). Galeria pozostała bez zmian.");
  });

  it("an error stops the remaining requests; no automatic retry", async () => {
    registerPhotoRenderer(renderer());
    const { generations } = server({ generate: () => Response.json({ code: "generation_failed" }, { status: 502 }) });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(gallery().job).toBeNull());
    expect(generations()).toBe(1);
    expect(gallery().images).toHaveLength(0);
  });

  it("a result whose receipt does not match the received image is refused", async () => {
    registerPhotoRenderer(renderer());
    server({ generate: () => new Response(new TextEncoder().encode("x") as BodyInit, { headers: { "Content-Type": "image/png", "X-Generation-Receipt": RECEIPT, "X-Generation-Image-Sha256": "0".repeat(64) } }) });
    act(() => gallery().setAiCamera("front"));
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(gallery().job).toBeNull());
    expect(gallery().images).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toMatch(/nie przeszedł kontroli/);
  });
});

describe("Oferta: PDF, with or without AI photographs, registered once", () => {
  const id = QUOTE_ID;
  const writes = (calls: { key: string }[]) => calls.map((c) => c.key).filter((k) => !k.startsWith("GET") && !k.endsWith("/api/pricing") && !k.includes("/api/visualizations"));

  it("saves the PDF with the accepted photographs only (never a reference), then e-mails the same quotation", async () => {
    const render3d = renderer();
    registerPhotoRenderer(render3d);
    const { calls } = server({ ai: false });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    const accepted = [seedPhoto(), seedPhoto()];
    seedPhoto({ accepted: false }); // pending: not in the quotation
    const pngs = gallery().images.slice(0, 2).map((i) => i.png);

    fireEvent.click(screen.getByRole("button", { name: "Zapisz PDF na komputerze" }));
    await waitFor(() => expect(screen.getByText("Oferta OF-20261124-SRV7QZ została zapisana jako PDF.")).toBeTruthy());
    expect(screen.queryByRole("alertdialog")).toBeNull(); // accepted photographs: no confirmation
    expect(writes(calls)).toEqual(["POST /api/quotes", `PUT /api/quotes/${id}`, `POST /api/quotes/${id}/pdf`, `POST /api/quotes/${id}/renderings/1`, `POST /api/quotes/${id}/renderings/2`, `POST /api/quotes/${id}/inquiry`]);
    const put = calls.find((c) => c.key === `PUT /api/quotes/${id}`)!;
    expect(JSON.parse(String(put.init!.body)).renderings.map((r: { galleryId: string; source: string }) => [r.galleryId, r.source])).toEqual(accepted.map((g) => [g, "ai"]));
    // The uploaded files are the photographs themselves — never their references.
    const uploaded = calls.filter((c) => c.key.includes("/renderings/")).map((c) => c.init!.body);
    expect(uploaded).toEqual(pngs);
    const references = gallery().images.map((i) => i.reference!.png);
    expect(uploaded.some((b) => references.includes(b as Blob))).toBe(false);
    expect(click).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Wyślij ofertę e-mailem" }));
    fireEvent.change(screen.getByLabelText("Adres e-mail odbiorcy"), { target: { value: "klient@example.pl" } });
    fireEvent.submit(screen.getByLabelText("Adres e-mail odbiorcy").closest("form")!);
    await waitFor(() => expect(screen.getByText(/Oferta OF-20261124-SRV7QZ została zarejestrowana do wysyłki/)).toBeTruthy());
    expect(writes(calls).slice(6)).toEqual([`POST /api/quotes/${id}/email`]);
    expect(render3d).not.toHaveBeenCalled(); // nothing rendered for the quotation
    expect(calls.some((c) => c.key.startsWith("POST /api/visualizations/generate"))).toBe(false); // nothing generated either
  });

  it("without an accepted photograph asks first: going back changes nothing; continuing saves without images", async () => {
    const { calls } = server({ ai: false });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    seedPhoto({ accepted: false }); // a pending photograph does not count
    fireEvent.click(screen.getByRole("button", { name: "Zapisz PDF na komputerze" }));
    const dialog = screen.getByRole("alertdialog", { name: "Oferta bez wizualizacji" });
    expect(dialog.textContent).toContain("Czy na pewno chcesz zapisać ofertę bez wizualizacji mebli?");
    expect(document.activeElement?.textContent).toBe("Wróć do wizualizacji");
    fireEvent.click(within(dialog).getByRole("button", { name: "Wróć do wizualizacji" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes(calls)).toEqual([]);
    expect(click).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Zapisz PDF na komputerze" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Zapisz bez wizualizacji" }));
    await waitFor(() => expect(screen.getByText("Oferta OF-20261124-SRV7QZ została zapisana jako PDF.")).toBeTruthy());
    expect(writes(calls)).toEqual(["POST /api/quotes", `PUT /api/quotes/${id}`, `POST /api/quotes/${id}/pdf`, `POST /api/quotes/${id}/inquiry`]);
    expect(JSON.parse(String(calls.find((c) => c.key === `PUT /api/quotes/${id}`)!.init!.body)).renderings).toEqual([]);
    expect(click).toHaveBeenCalledTimes(1);
    expect(calls.some((c) => c.key.startsWith("POST /api/visualizations/generate"))).toBe(false); // never a paid generation
  });

  it("asks before e-mailing a quotation without images too", async () => {
    const { calls } = server({ ai: false });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    fireEvent.click(screen.getByRole("button", { name: "Wyślij ofertę e-mailem" }));
    fireEvent.change(screen.getByLabelText("Adres e-mail odbiorcy"), { target: { value: "klient@example.pl" } });
    fireEvent.submit(screen.getByLabelText("Adres e-mail odbiorcy").closest("form")!);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Zapisz bez wizualizacji" }));
    await waitFor(() => expect(screen.getByText(/Oferta OF-20261124-SRV7QZ została zarejestrowana do wysyłki/)).toBeTruthy());
    expect(writes(calls)).toEqual(["POST /api/quotes", `PUT /api/quotes/${id}`, `POST /api/quotes/${id}/pdf`, `POST /api/quotes/${id}/email`]);
  });

  it("does not save the PDF when the shop refuses to register the inquiry", async () => {
    server({ ai: false, shop: { [`POST /api/quotes/${QUOTE_ID}/inquiry`]: () => Response.json({ code: "inquiry_failed" }, { status: 500 }) } });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    seedPhoto();
    fireEvent.click(screen.getByRole("button", { name: "Zapisz PDF na komputerze" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Sklep nie zarejestrował oferty, dlatego nie została przekazana (kod 500). Spróbuj ponownie."));
    expect(click).not.toHaveBeenCalled();
    // The gallery is untouched by a failed delivery.
    expect(gallery().images).toHaveLength(1);
  }, 30_000);
});

describe("AI camera planning from the furniture arrangement, and one gallery entry per photograph", () => {
  const room = { ...DEFAULT_ROOM, width: 6000, depth: 4500 };

  function place(a: Arrangement, type: string, placement: { x: number; z: number; rotationDeg: number }): Arrangement {
    const added = addModule(a, type);
    if (!added.ok) throw new Error(JSON.stringify(added.issues));
    const placed = setPlacement(added.value.arrangement, added.value.id, placement);
    if (!placed.ok) throw new Error(JSON.stringify(placed.issues));
    return placed.value.arrangement;
  }

  /** Three cabinets side by side against the back wall, all fronts into the room. */
  const oneWall = () => [1000, 2200, 3400].reduce<Arrangement>((a, x) => place(a, "cabinet", { x, z: 400, rotationDeg: 0 }), { room, modules: [] });
  /** One cabinet against the back wall, one against the opposite (front) wall, facing each other. */
  const oppositeWalls = () => place(place({ room, modules: [] }, "cabinet", { x: 1500, z: 400, rotationDeg: 0 }), "cabinet", { x: 4500, z: 4100, rotationDeg: 180 });

  /** A mocked generation answer whose scene camera is derived from the requested camera (mm). */
  function photoFor(n: number, body: Record<string, unknown>): Response {
    const image = new TextEncoder().encode(`ai-photo-${n}`);
    const requested = body.camera as { kind: string; azimuthDeg?: number; view?: string };
    const z = requested.kind === "coverage" && Math.abs(requested.azimuthDeg ?? 0) > 90 ? 300 : 4200;
    const camera = { view: requested.kind === "coverage" ? "coverage" : (requested.view ?? "front"), position: [3000, 1600, z], target: [3000, 900, 4500 - z], fov: 50 };
    return new Response(image as BodyInit, {
      headers: { "Content-Type": "image/png", "X-Generation-Receipt": `${RECEIPT.slice(0, -1)}${n}`, "X-Generation-Image-Sha256": hex(image), "X-Generation-Camera": btoa(JSON.stringify(camera)) },
    });
  }

  const generateAll = async () => {
    fireEvent.click(await waitFor(() => generateButton()));
    await waitFor(() => expect(gallery().job).toBeNull());
  };

  it("furniture against one wall, several modules visible from one camera: one photograph, one gallery entry", async () => {
    act(() => store().replaceArrangement(oneWall()));
    const plan = planCoverage(store().arrangement, 16 / 9);
    expect(plan.views).toHaveLength(1);
    expect(plan.uncovered).toEqual([]);
    expect(aiCameras("auto").cameras).toHaveLength(1);
    const render3d = renderer();
    registerPhotoRenderer(render3d);
    const { calls } = server({ generate: photoFor });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    expect((await waitFor(() => generateButton())).getAttribute("data-count")).toBe("1");
    await generateAll();
    // Exactly one request: the internal reference never adds a photograph, a camera or an entry.
    expect(calls.filter((c) => c.key === "POST /api/visualizations/generate")).toHaveLength(1);
    expect(render3d).toHaveBeenCalledTimes(1);
    expect(gallery().images).toHaveLength(1);
    expect(thumbnails()).toHaveLength(1);
  });

  it("furniture on opposite walls: two independent photographs from two planned cameras, two entries, each with its own reference", async () => {
    act(() => store().replaceArrangement(oppositeWalls()));
    const planned = aiCameras("auto").cameras;
    expect(planned).toHaveLength(2);
    expect(JSON.stringify(planned[0])).not.toBe(JSON.stringify(planned[1])); // two different perspectives
    const render3d = renderer();
    registerPhotoRenderer(render3d);
    const { calls } = server({ generate: photoFor });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    expect((await waitFor(() => generateButton())).getAttribute("data-count")).toBe("2");
    await generateAll();
    const sent = calls.filter((c) => c.key === "POST /api/visualizations/generate").map((c) => JSON.parse(String(c.init!.body)).camera);
    expect(sent).toEqual(planned); // one request per planned camera, in order
    expect(gallery().images).toHaveLength(2);
    expect(thumbnails()).toHaveLength(2);
    const [first, second] = gallery().images;
    // Different perspectives of the furniture, each photograph with its own reference from its own camera.
    expect(first.meta.camera).not.toEqual(second.meta.camera);
    expect(render3d.mock.calls.map(([r]) => r.camera)).toEqual([first.meta.camera, second.meta.camera]);
    expect(first.reference!.png).not.toBe(second.reference!.png);
    expect(first.reference!.url).not.toBe(second.reference!.url);
  });

  it("two cameras, the second generation fails: the first valid (paid) photograph is kept", async () => {
    act(() => store().replaceArrangement(oppositeWalls()));
    registerPhotoRenderer(renderer());
    const { generations } = server({ generate: (n, body) => (n === 1 ? photoFor(n, body) : Response.json({ code: "generation_failed" }, { status: 502 })) });
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    await generateAll();
    expect(generations()).toBe(2);
    expect(gallery().images).toHaveLength(1);
    expect(gallery().images[0].reference).toBeDefined();
    expect(thumbnails()).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toMatch(/kod 502/);
  });

  it("references are excluded from the gallery count and from the quotation, also with two photographs", async () => {
    act(() => store().replaceArrangement(oppositeWalls()));
    const render3d = renderer();
    registerPhotoRenderer(render3d);
    const { calls } = server({ generate: photoFor });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<OrderDialog onClose={() => {}} initialTab="quote" />);
    await generateAll();
    expect(screen.getByText(/Wizualizacja 2 z 2/)).toBeTruthy(); // two entries, not four
    for (const image of gallery().images) {
      act(() => gallery().select(image.id));
      fireEvent.click(screen.getByRole("button", { name: "Akceptuj do oferty" }));
    }
    expect(screen.getByText(/W ofercie \(2/)).toBeTruthy();
    const quoted = quotableImages(gallery().images);
    expect(quoted).toHaveLength(2);
    expect(quoted.some((q) => "reference" in q)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Zapisz PDF na komputerze" }));
    await waitFor(() => expect(screen.getByText(/została zapisana jako PDF/)).toBeTruthy());
    const uploaded = calls.filter((c) => c.key.includes("/renderings/")).map((c) => c.init!.body);
    expect(uploaded).toEqual(gallery().images.map((i) => i.png));
    expect(uploaded.some((b) => gallery().images.some((i) => i.reference!.png === b))).toBe(false);
    const put = JSON.parse(String(calls.find((c) => c.key === `PUT /api/quotes/${QUOTE_ID}`)!.init!.body)) as { renderings: { source: string }[] };
    expect(put.renderings.map((r) => r.source)).toEqual(["ai", "ai"]);
    expect(render3d).toHaveBeenCalledTimes(2); // the references only; nothing rendered for the quotation
  });
});

describe("furniture context menu", () => {
  it("selects the right-clicked module and offers Usuń mebel", () => {
    store().selectModule("module-1");
    store().openContextMenu("module-2", 300, 200);
    render(<FurnitureContextMenu />);
    expect(store().selectedModuleId).toBe("module-2");
    const menu = screen.getByRole("menu");
    expect(menu.getAttribute("data-furniture-context-menu")).toBe("module-2");
    // A bed offers its transformation besides removal.
    expect(within(menu).getAllByRole("menuitem").map((b) => b.textContent)).toEqual(["Rozłóż łóżko", "Usuń mebel"]);
  });

  it("offers only removal for a cabinet without fronts", () => {
    store().openContextMenu("module-1", 300, 200);
    render(<FurnitureContextMenu />);
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual(["Usuń mebel"]);
  });

  it("opens, closes and removes a window of the active wall from its menu", () => {
    store().addOpening("window", "left");
    const id = store().selectedOpeningId!;
    store().setActiveWall("back");
    store().openOpeningMenu(id, 50, 50);
    expect(store().contextMenu).toBeNull(); // not on the active wall
    store().setActiveWall("left");
    store().openOpeningMenu(id, 50, 50);
    render(<FurnitureContextMenu />);
    expect(screen.getByRole("menu").getAttribute("data-opening-context-menu")).toBe(id);
    fireEvent.click(screen.getByRole("menuitem", { name: "Otwórz okno" }));
    expect(store().arrangement.room.openings.find((o) => o.id === id)?.open).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => store().openOpeningMenu(id, 50, 50));
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual(["Zamknij okno", "Usuń okno"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Usuń okno" }));
    expect(store().arrangement.room.openings.some((o) => o.id === id)).toBe(false);
  });

  it("removes only that instance and keeps the state consistent", () => {
    store().openContextMenu("module-3", 300, 200);
    const docking = store().dockingProposal;
    render(
      <>
        <FurnitureContextMenu />
        <OrderDialog onClose={() => {}} />
      </>,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Usuń mebel" }));
    expect(store().arrangement.modules.map((m) => m.id)).toEqual(["module-1", "module-2"]);
    expect(store().arrangement.modules.map((m) => m.typeId)).toEqual(["cabinet", "clickbed-o"]); // the other cabinet stays
    expect(store().selectedModuleId).toBeNull();
    expect(store().contextMenu).toBeNull();
    expect(docking).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("tab", { name: "Cały układ (2)" })).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(2);
  });

  it("closes on Escape and on a click outside, without removing anything", () => {
    store().openContextMenu("module-1", 10, 10);
    render(<FurnitureContextMenu />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => store().openContextMenu("module-1", 10, 10));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(store().contextMenu).toBeNull();
    expect(store().arrangement.modules).toHaveLength(3);
  });

  it("explains why a door cannot be opened and keeps it closed", () => {
    store().addOpening("door", "back");
    const id = store().selectedOpeningId!;
    store().updateOpening(id, { offset: 1000, clearanceDepth: 0 });
    store().setPlacement("module-1", { x: 1500, z: 700, rotationDeg: 0 });
    store().openOpeningMenu(id, 50, 50);
    render(
      <>
        <FurnitureContextMenu />
        <ActionNotice />
      </>,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Otwórz drzwi" }));
    expect(store().arrangement.room.openings.find((o) => o.id === id)?.open).toBeFalsy();
    expect(screen.getByRole("alert").textContent).toContain(`Drzwi (${id}): nie można otworzyć — skrzydło uderzyłoby w: Szafka modułowa (module-1)`);
  });

  it("does not open for empty space or unknown modules", () => {
    store().openContextMenu("module-99", 10, 10);
    expect(store().contextMenu).toBeNull();
  });
});
