import type { NextRequest } from "next/server";
import { errorJson, guarded, readJson, relayJson } from "@/server/http";
import { quoteRoute } from "@/server/quotes";

type Params = { params: Promise<{ id: string }> };

/**
 * POST /api/quotes/{id}/inquiry {delivery: "pdf"} — registers this session's stored quotation as an
 * inquiry ("Zapytania z konfiguratora") before the browser saves its PDF. One record per quotation: a
 * later e-mail (POST /api/quotes/{id}/email, which registers the same way before sending) updates it.
 * The PDF must not be handed to the customer unless this answers `registered: true`.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { id } = await params;
  return guarded(request, { session: "require" }, async (ctx) => {
    const route = quoteRoute(id, "/inquiry");
    if (!route) return errorJson("quote_not_found", 404);
    const body = await readJson(request, 1_000);
    if (body?.delivery !== "pdf") return errorJson("invalid_request", 400);
    const response = await ctx.wp({ method: "POST", route, json: { delivery: "pdf" } });
    return relayJson(response, (b) => ({ registered: b.registered === true, delivery: typeof b.delivery === "string" ? b.delivery : null }));
  });
}
