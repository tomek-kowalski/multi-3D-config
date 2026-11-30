import { create } from "zustand";
import type { PhotoViewId } from "@/components/three/photo/photoCamera";
import type { Issue } from "@/domain/shared/issues";
import { DEFAULT_ENHANCEMENT_OPTIONS, type EnhancementOptions } from "@/domain/visualization/enhancement";
import { MAX_GALLERY_IMAGES, type QuoteVisualization } from "@/services/quotation";

/**
 * The visualization gallery of the current quotation. It lives outside the order dialog, so it stays as
 * it is when the customer switches between "Oferta" and the ordering tab, or closes and reopens the
 * dialog. It is cleared with the rest of the temporary state by "Nowa konfiguracja" (services/sharing).
 * Clearing it never touches the paid-generation ledger: usage lives on the server.
 *
 * The gallery holds AI-generated photographs only (generated from the configuration data, pending the
 * customer's review): one generated photograph is exactly one gallery entry. Its reference — the
 * configuration rendered locally from the same camera, for checking the photograph — is internal metadata
 * of that entry (`reference`): never a gallery entry of its own, never counted, never in a quotation.
 * An image is in the quotation only when accepted and `included`. At most MAX_GALLERY_IMAGES images are
 * included; up to MAX_RETAINED_IMAGES are kept.
 *
 * The enhancement options are context for the AI only: they are kept here, never in the arrangement,
 * so they cannot change the furniture, its products, its fingerprint or its price.
 */
export const MAX_RETAINED_IMAGES = 12;

export type ReviewState = "pending" | "accepted" | "rejected";

/** The configuration rendered locally from the photograph's camera: for comparison only. */
export interface GalleryReference {
  readonly png: Blob;
  /** Object URL for the comparison view (revoked with its photograph). */
  readonly url: string;
}

export interface GalleryImage extends QuoteVisualization {
  /** Object URL of the PNG for previews (revoked when the image is removed). */
  readonly url: string;
  readonly createdAt: string;
  /** In the quotation PDF (only once accepted). */
  readonly included: boolean;
  /** Internal comparison reference of this photograph (absent: it could not be rendered). */
  readonly reference?: GalleryReference;
}

export type NewGalleryImage = Omit<GalleryImage, "url" | "createdAt" | "included" | "reference"> & { readonly reference?: Blob | null };

export type ViewChoice = "auto" | Exclude<PhotoViewId, "coverage">;
/** Camera of an AI photograph: a planned view, or the current interactive 3D view. */
export type AiCameraChoice = ViewChoice | "current";

/** An AI generation in progress (stages of actual activity only; no percentage is known). */
export interface GalleryJob {
  /**
   * preparing: capturing the configuration and planning the cameras; generating: the request is with the
   * server / provider; validating: checking the received image and rendering its comparison reference.
   */
  readonly phase: "preparing" | "generating" | "validating";
  /** When the generation started (ms since epoch), for the elapsed-time display. */
  readonly startedAt: number;
  /** Position in a multi-image job (1-based) and its size. */
  readonly step?: number;
  readonly steps?: number;
  readonly cancel: () => void;
}

interface GalleryState {
  readonly images: readonly GalleryImage[];
  readonly selectedId: string | null;
  readonly options: EnhancementOptions;
  readonly aiCamera: AiCameraChoice;
  readonly job: GalleryJob | null;
  /** Why the last action added nothing, or what it could not do (the gallery itself is unchanged). */
  readonly issues: readonly Issue[];
  /** Furniture the proposed views could not present (manual camera selection is then needed). */
  readonly uncovered: readonly string[];
  /** Whether the server has an AI provider enabled (null: not asked yet). */
  readonly aiAvailable: boolean | null;
}

interface GalleryActions {
  /** Appends an AI photograph (pending review) and selects it; false when it is not one, or the gallery is full. */
  add: (image: NewGalleryImage) => boolean;
  remove: (id: string) => void;
  /** Removes every image that is not of this arrangement (canonical key). */
  removeStale: (arrangementKey: string) => void;
  select: (id: string) => void;
  /** Includes / excludes an image in the quotation; false when not allowed (not accepted, or six included). */
  setIncluded: (id: string, included: boolean) => boolean;
  /** Accepts an AI image into the quotation (while there is room). */
  accept: (id: string) => void;
  /** Rejects an AI image: out of the quotation (its cost stays recorded on the server). */
  reject: (id: string) => void;
  setOptions: (patch: Partial<EnhancementOptions>) => void;
  setAiCamera: (camera: AiCameraChoice) => void;
  setJob: (job: GalleryJob | null) => void;
  setIssues: (issues: readonly Issue[]) => void;
  setUncovered: (moduleIds: readonly string[]) => void;
  setAiAvailable: (available: boolean) => void;
  clear: () => void;
}

const revoke = (url: string) => {
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* not an object URL */
  }
};

/** Eligible for the quotation PDF: an accepted AI photograph that is included. */
export function isQuotable(image: GalleryImage): boolean {
  return image.included && image.meta.source === "ai" && image.meta.review === "accepted";
}

/**
 * The images that go into the quotation, in gallery order — without their comparison references, which
 * never leave the gallery.
 */
export function quotableImages(images: readonly GalleryImage[]): GalleryImage[] {
  return images.filter(isQuotable).map((image) => {
    const quotable: GalleryImage = { ...image };
    delete (quotable as { reference?: GalleryReference }).reference;
    return quotable;
  });
}

const revokeImage = (image: GalleryImage) => {
  revoke(image.url);
  if (image.reference) revoke(image.reference.url);
};

const initial: GalleryState = {
  images: [],
  selectedId: null,
  options: DEFAULT_ENHANCEMENT_OPTIONS,
  aiCamera: "auto",
  job: null,
  issues: [],
  uncovered: [],
  aiAvailable: null,
};

const withMeta = (image: GalleryImage, patch: Partial<GalleryImage["meta"]>, rest: Partial<GalleryImage> = {}): GalleryImage => ({
  ...image,
  ...rest,
  meta: { ...image.meta, ...patch },
});

export const useQuoteGalleryStore = create<GalleryState & GalleryActions>()((set, get) => ({
  ...initial,
  add: ({ reference, ...image }) => {
    const { images } = get();
    // Only AI photographs are gallery entries; a local rendering never is.
    if (image.meta.source !== "ai" || images.length >= MAX_RETAINED_IMAGES) return false;
    const entry: GalleryImage = {
      ...image,
      included: false, // waits for review
      url: URL.createObjectURL(image.png),
      createdAt: new Date().toISOString(),
      ...(reference ? { reference: { png: reference, url: URL.createObjectURL(reference) } } : {}),
    };
    set((s) => ({ images: [...s.images, entry], selectedId: entry.id, issues: [] }));
    return true;
  },
  remove: (id) =>
    set((s) => {
      const index = s.images.findIndex((i) => i.id === id);
      if (index < 0) return s;
      revokeImage(s.images[index]);
      const images = s.images.filter((i) => i.id !== id);
      const selectedId = s.selectedId === id ? (images[Math.min(index, images.length - 1)]?.id ?? null) : s.selectedId;
      return { images, selectedId };
    }),
  removeStale: (arrangementKey) =>
    set((s) => {
      for (const i of s.images) if (i.arrangementKey !== arrangementKey) revokeImage(i);
      const images = s.images.filter((i) => i.arrangementKey === arrangementKey);
      return { images, selectedId: images.some((i) => i.id === s.selectedId) ? s.selectedId : (images[0]?.id ?? null) };
    }),
  select: (id) => set((s) => (s.images.some((i) => i.id === id) ? { selectedId: id } : s)),
  setIncluded: (id, included) => {
    const { images } = get();
    const image = images.find((i) => i.id === id);
    if (!image) return false;
    if (included) {
      if (image.meta.source !== "ai" || image.meta.review !== "accepted") return false;
      if (!image.included && quotableImages(images).length >= MAX_GALLERY_IMAGES) return false;
    }
    set((s) => ({ images: s.images.map((i) => (i.id === id ? { ...i, included } : i)) }));
    return true;
  },
  accept: (id) =>
    set((s) => {
      const image = s.images.find((i) => i.id === id);
      if (!image || image.meta.source !== "ai") return s;
      const images = s.images.map((i) => (i.id === id ? withMeta(i, { review: "accepted" }, { included: true }) : i));
      if (quotableImages(images).length > MAX_GALLERY_IMAGES) return { images: images.map((i) => (i.id === id ? { ...i, included: false } : i)) };
      return { images };
    }),
  reject: (id) =>
    set((s) => ({ images: s.images.map((i) => (i.id === id && i.meta.source === "ai" ? withMeta(i, { review: "rejected" }, { included: false }) : i)) })),
  setOptions: (patch) => set((s) => ({ options: { ...s.options, ...patch } })),
  setAiCamera: (aiCamera) => set({ aiCamera }),
  setJob: (job) => set({ job }),
  setIssues: (issues) => set({ issues }),
  setUncovered: (uncovered) => set({ uncovered }),
  setAiAvailable: (aiAvailable) => set({ aiAvailable }),
  clear: () => {
    const { images, job } = get();
    job?.cancel();
    for (const i of images) revokeImage(i);
    set({ images: [], selectedId: null, job: null, issues: [], uncovered: [] });
  },
}));
