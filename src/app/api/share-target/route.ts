import { NextRequest, NextResponse } from "next/server";
import { quickAddPath } from "@/lib/adminManifest";
import { readCappedBody } from "@/lib/readCappedBody";
import { sharedTextFromParams } from "@/lib/loggedTicketSuggestion";
import {
  MAX_SHARE_CHUNKS,
  newShareReference,
  packSharedText,
  SHARE_TTL_SECONDS,
  shareCookieName,
  shareCookieOptions,
} from "@/lib/sharedTextHandoff";

export const runtime = "nodejs";

/** Far above any shared text the quick-add form accepts. */
const MAX_BODY_BYTES = 64 * 1024;

function redirectToQuickAdd(request: NextRequest, reference?: string) {
  const url = new URL(quickAddPath, request.url);
  if (reference) url.searchParams.set("share", reference);
  // 303: the browser follows with a GET, so nothing is posted again.
  return NextResponse.redirect(url, 303);
}

/**
 * The admin web app's POST share target (src/lib/adminManifest.ts). It keeps
 * the shared text out of every URL: the text goes into short-lived httpOnly
 * cookies scoped to the quick-add screen, and the redirect carries only an
 * opaque reference, which survives sign-in (src/lib/sharedTextHandoff.ts).
 * It reads no data and needs no session; the quick-add screen itself is
 * admin-only. Nothing here is logged.
 */
export async function POST(request: NextRequest) {
  // A share launched from Android is browser-initiated ("none"); refuse
  // another site's form trying to prefill Kyle's quick-add screen.
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return new NextResponse(null, { status: 403 });
  }
  let text = "";
  try {
    // Counted as it arrives, so a chunked body without Content-Length (or
    // one that lies about it) can't make this buffer more than the cap.
    const body = await readCappedBody(request, MAX_BODY_BYTES);
    if (body === null) return redirectToQuickAdd(request);
    const form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": request.headers.get("content-type") ?? "" },
      body: body as BodyInit,
    }).formData();
    const field = (name: string) => {
      const value = form.get(name);
      return typeof value === "string" ? value : undefined;
    };
    text = sharedTextFromParams({ title: field("title"), text: field("text"), url: field("url") });
  } catch {
    return redirectToQuickAdd(request);
  }
  if (!text) return redirectToQuickAdd(request);

  const reference = newShareReference();
  const { values } = packSharedText(text, reference, new Date());
  const response = redirectToQuickAdd(request, reference);
  for (let index = 0; index < MAX_SHARE_CHUNKS; index += 1) {
    const value = values[index];
    if (value) {
      response.cookies.set(shareCookieName(index), value, {
        ...shareCookieOptions,
        maxAge: SHARE_TTL_SECONDS,
      });
    } else {
      // Clear any chunk left over from a longer earlier share.
      response.cookies.set(shareCookieName(index), "", { ...shareCookieOptions, maxAge: 0 });
    }
  }
  return response;
}
