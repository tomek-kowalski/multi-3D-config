"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Issue } from "@/domain/shared/issues";
import { isMessageKey, useLocaleStore, useT } from "@/i18n";
import { loadPdfFonts } from "@/services/quotePdf";
import { arrangementKey } from "@/domain/sharing/snapshot";
import { browserBff } from "@/services/bff";
import {
  downloadQuotation,
  emailQuotation,
  isValidEmail,
  listQuotations,
  prepareQuotation,
  quotationPdfUrl,
  staleImages,
  type PreparedQuotation,
  type QuotationDeps,
  type StoredQuotation,
} from "@/services/quotation";
import { priceLookupFromEvaluation } from "@/services/shop";
import { usePricingStore } from "@/store/usePricingStore";
import { useArrangementStore } from "@/store/useArrangementStore";
import { quotableImages, useQuoteGalleryStore } from "@/store/useQuoteGalleryStore";
import { buttonClass, IssueList, primaryButtonClass } from "@/components/ui/fields";
import { QuoteGallery } from "./QuoteGallery";

type Status = { kind: "idle" } | { kind: "busy"; message: string } | { kind: "done"; message: string } | { kind: "error"; issues: readonly Issue[] };

/** Builds the pipeline dependencies from the live app (store, shop, 3D view, fonts). */
export function useQuotationDeps(): () => QuotationDeps {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  return () => {
    const bcp47 = locale === "pl" ? "pl-PL" : "en-GB";
    return {
      arrangement: useArrangementStore.getState().arrangement,
      // Current WooCommerce prices through the configurator's server (no shop configured: unpriced PDF).
      // The same pricing state as the live price and the order summary, read fresh for the quotation.
      fetchPrices: async (arrangement) => {
        const evaluation = await usePricingStore.getState().refresh(arrangement, { fresh: true });
        if (evaluation && evaluation.decision !== "unknown") return priceLookupFromEvaluation(evaluation);
        if (usePricingStore.getState().status === "no-shop") return { bySku: new Map() };
        throw new Error("prices unavailable");
      },
      loadFonts: loadPdfFonts,
      t: (key, params) => (isMessageKey(key) ? t(key, params) : key),
      locale: bcp47,
      current: () => useArrangementStore.getState().arrangement,
      backend: browserBff,
    };
  };
}

/** A stored quotation is a clean point of the working configuration (if it still is that configuration). */
function markSaved(prepared: PreparedQuotation) {
  const store = useArrangementStore.getState();
  if (arrangementKey(store.arrangement) === prepared.arrangementKey) store.markClean();
}

/**
 * "Twoje oferty": the quotations stored by this browser session, with their PDFs (served to this session
 * only). They stay available after "Nowa konfiguracja".
 */
function QuoteHistory({ refresh }: { refresh: number }) {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  const [quotes, setQuotes] = useState<StoredQuotation[]>([]);
  const load = useCallback(() => {
    void listQuotations(browserBff).then((r) => setQuotes(r.ok ? r.value : []));
  }, []);
  useEffect(() => load(), [load, refresh]);
  if (quotes.length === 0) return null;
  const date = (iso: string) => new Intl.DateTimeFormat(locale === "pl" ? "pl-PL" : "en-GB", { dateStyle: "medium" }).format(new Date(iso));
  return (
    <section className="space-y-2" aria-labelledby="quote-history" data-quote-history>
      <h3 id="quote-history" className="text-sm font-semibold text-stone-800">
        {t("quote.yourQuotes")}
      </h3>
      <ul className="divide-y divide-stone-100 rounded-lg border border-stone-200 text-sm">
        {quotes.map((q) => (
          <li key={q.id} className="flex items-center justify-between gap-3 px-3 py-2" data-quote-number={q.number}>
            <span>
              <span className="font-medium text-stone-900">{q.number}</span>{" "}
              <span className="text-xs text-stone-500">
                · {date(q.createdAt)} · {q.status === "ordered" ? t("quote.statusOrdered") : q.expiresAt ? t("quote.validUntil", { date: date(q.expiresAt) }) : ""}
              </span>
            </span>
            {q.hasPdf && (
              <a className="text-xs font-medium text-stone-700 underline hover:text-stone-900" href={quotationPdfUrl(q.id)} download>
                {t("quote.openPdf")}
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * "Oferta bez wizualizacji": asked before a quotation without any accepted AI photograph is saved or
 * sent. Continuing runs the original action without images; going back closes it and shows the gallery.
 * Nothing is generated from here.
 */
function NoImagesConfirm({ onContinue, onBack }: { onContinue: () => void; onBack: () => void }) {
  const t = useT();
  const titleId = useId();
  const bodyId = useId();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);
  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
      onClick={onBack}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onBack();
        }
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className="w-full max-w-sm space-y-4 rounded-2xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        data-no-images-confirm
      >
        <h3 id={titleId} className="text-base font-semibold text-stone-900">
          {t("quote.noImages.title")}
        </h3>
        <p id={bodyId} className="text-sm text-stone-700">
          {t("quote.noImages.body")}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={buttonClass} onClick={onContinue}>
            {t("quote.noImages.continue")}
          </button>
          <button ref={back} type="button" className={primaryButtonClass} onClick={onBack}>
            {t("quote.noImages.back")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Brings the visualization section into view and focuses its generate button (or the section). */
function showVisualizations() {
  const section = document.querySelector<HTMLElement>("[data-quote-gallery]");
  section?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  const target = document.querySelector<HTMLButtonElement>("[data-generate-ai]:not(:disabled)") ?? section;
  target?.focus({ preventScroll: true });
}

/**
 * "Oferta": a quotation of the complete arrangement as PDF — saved on the computer or sent by e-mail
 * through the shop. Its visualizations are the accepted AI photographs of the gallery, in gallery order;
 * they are optional (a confirmation is asked without any). Both deliveries use the same prepared quotation
 * (same images, same PDF); nothing is generated or rendered for it.
 */
export function QuotePanel() {
  const t = useT();
  const deps = useQuotationDeps();
  const moduleCount = useArrangementStore((s) => s.arrangement.modules.length);
  const arrangement = useArrangementStore((s) => s.arrangement);
  // Only the images chosen for the quotation (AI images only once accepted), in gallery order.
  const gallery = useQuoteGalleryStore((s) => s.images);
  const images = useMemo(() => quotableImages(gallery), [gallery]);
  const generating = useQuoteGalleryStore((s) => s.job !== null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [emailOpen, setEmailOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState(false);
  const emailId = useId();
  const shop = browserBff;
  const [stored, setStored] = useState(0);
  // The action waiting for "Zapisz bez wizualizacji" (null: no confirmation open).
  const [confirm, setConfirm] = useState<null | (() => void)>(null);
  const busy = status.kind === "busy";
  const stale = staleImages(images, arrangement).length;
  // Images are optional; those included must all be of exactly the current arrangement.
  const ready = moduleCount > 0 && stale === 0 && !generating;
  /** Runs the action, after the confirmation when the quotation has no accepted AI photograph. */
  const withImagesCheck = (action: () => void) => {
    if (quotableImages(useQuoteGalleryStore.getState().images).length > 0) action();
    else setConfirm(() => action);
  };

  const prepare = async (): Promise<PreparedQuotation | null> => {
    setStatus({ kind: "busy", message: t("quote.preparing", { count: images.length }) });
    const result = await prepareQuotation(quotableImages(useQuoteGalleryStore.getState().images), deps());
    if (!result.ok) {
      setStatus({ kind: "error", issues: result.issues });
      return null;
    }
    return result.value;
  };

  const download = async () => {
    const prepared = await prepare();
    if (!prepared) return;
    // Stored and registered as an inquiry in the shop first; the PDF is saved only after that succeeded.
    setStatus({ kind: "busy", message: t("quote.registering") });
    const result = await downloadQuotation(prepared, shop);
    if (!result.ok) {
      setStatus({ kind: "error", issues: result.issues });
      return;
    }
    markSaved(prepared);
    setStored((n) => n + 1);
    setStatus({ kind: "done", message: t("quote.downloaded", { number: prepared.quote.number }) });
  };

  const send = async () => {
    const prepared = await prepare();
    if (!prepared) return;
    setStatus({ kind: "busy", message: t("quote.sending") });
    const result = await emailQuotation(prepared, email, shop);
    if (result.ok) {
      markSaved(prepared);
      setStored((n) => n + 1);
    }
    setStatus(result.ok ? { kind: "done", message: t("quote.sent", { email: email.trim(), number: prepared.quote.number }) } : { kind: "error", issues: result.issues });
  };

  return (
    <div className="space-y-5" data-quote-panel>
      <p className="text-sm text-stone-600">{t("quote.intro", { count: moduleCount })}</p>
      <QuoteGallery locked={busy} />
      <div className="grid gap-2 sm:grid-cols-2">
        <button type="button" className={primaryButtonClass} disabled={busy || !ready} onClick={() => withImagesCheck(() => void download())}>
          {t("quote.downloadPdf")}
        </button>
        <button
          type="button"
          className={buttonClass}
          disabled={busy || !ready}
          aria-expanded={emailOpen}
          onClick={() => setEmailOpen((open) => !open)}
        >
          {t("quote.sendEmail")}
        </button>
      </div>

      {emailOpen && (
        <form
          className="space-y-2 rounded-xl border border-stone-200 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!isValidEmail(email)) {
              setEmailError(true);
              return;
            }
            setEmailError(false);
            withImagesCheck(() => void send());
          }}
          noValidate
        >
          <label htmlFor={emailId} className="text-sm font-medium text-stone-800">
            {t("quote.emailLabel")}
          </label>
          <div className="flex gap-2">
            <input
              id={emailId}
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={emailError}
              className={`w-full rounded-lg border px-3 py-2 text-sm ${emailError ? "border-red-400" : "border-stone-300"}`}
            />
            <button type="submit" className={primaryButtonClass} disabled={busy || !ready}>
              {t("quote.send")}
            </button>
          </div>
          {emailError && (
            <p role="alert" className="text-xs text-red-700">
              {t("issue.quote_invalid_email")}
            </p>
          )}
        </form>
      )}

      {status.kind === "busy" && (
        <p role="status" className="text-sm text-stone-600">
          {status.message}
        </p>
      )}
      {status.kind === "done" && (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {status.message}
        </p>
      )}
      {status.kind === "error" && <IssueList issues={status.issues} />}
      <p className="text-xs text-stone-500">{t("quote.note")}</p>
      <QuoteHistory refresh={stored} />
      {confirm && (
        <NoImagesConfirm
          onContinue={() => {
            const action = confirm;
            setConfirm(null);
            action();
          }}
          onBack={() => {
            setConfirm(null);
            showVisualizations();
          }}
        />
      )}
    </div>
  );
}
