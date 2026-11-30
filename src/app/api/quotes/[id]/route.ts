import type { NextRequest } from "next/server";
import { QUOTE_FORMAT, type QuoteDocument } from "@/domain/commerce/quote";
import { errorJson, guarded, readJson, relayJson } from "@/server/http";
import { MAX_QUOTE_IMAGES, quoteRoute } from "@/server/quotes";
import { quoteInquiryText } from "@/server/shop/enquiry";
import { canonicalSnapshot } from "@/server/snapshots";

type Params = { params: Promise<{ id: string }> };

/**
 * PUT /api/quotes/{id} {quote, renderings, configurationUrl?} — stores the quotation document
 * (configuration + pricing snapshot), the gallery image references (metadata of each image, in gallery
 * order: file n is POST .../renderings/n), a readable Polish summary for the inquiry
 * record and the configuration link printed in the PDF. WordPress accepts it only
 * once, only from the owner, only with the reserved number, and only for exactly the configuration the
 * quotation was reserved with (SHA-256 of the canonical arrangement).
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const { id } = await params;
  return guarded(request, { session: "require" }, async (ctx) => {
    const route = quoteRoute(id);
    if (!route) return errorJson("quote_not_found", 404);
    const body = await readJson(request, 300_000);
    const quote = body?.quote as Record<string, unknown> | undefined;
    const order = quote?.order as Record<string, unknown> | undefined;
    if (!quote || quote.format !== QUOTE_FORMAT || typeof quote.number !== "string" || !order) return errorJson("invalid_quote", 422);
    const snapshot = canonicalSnapshot(order.arrangement);
    if (!snapshot) return errorJson("invalid_quote", 422);
    const renderings = Array.isArray(body?.renderings) ? body.renderings : null;
    // Gallery references (0 to MAX_QUOTE_IMAGES AI photographs), in gallery order: a quotation without
    // visualizations is valid; a local rendering is never a quotation image.
    if (
      !renderings ||
      renderings.length > MAX_QUOTE_IMAGES ||
      !renderings.every((r) => r && typeof r === "object" && !Array.isArray(r) && (r as { source?: unknown }).source === "ai")
    )
      return errorJson("invalid_renderings", 422);
    // The readable summary of the inquiry record. Anything malformed: WordPress renders a plain list itself.
    let text = "";
    try {
      text = quoteInquiryText(quote as unknown as QuoteDocument).slice(0, 60_000);
    } catch {
      text = "";
    }
    // Kept by WordPress only if its token is the one of this quotation's configuration snapshot.
    const configurationUrl = typeof body?.configurationUrl === "string" ? body.configurationUrl.slice(0, 300) : "";
    const response = await ctx.wp({
      method: "PUT",
      route,
      json: {
        number: quote.number,
        quote: JSON.stringify(quote),
        renderings: JSON.stringify(renderings),
        arrangement_sha256: snapshot.arrangementSha256,
        text,
        configuration_url: configurationUrl,
      },
    });
    return relayJson(response, (b) => ({ stored: b.stored === true }));
  });
}
