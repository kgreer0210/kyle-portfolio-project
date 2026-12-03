import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { listQuickAddClients } from "@/lib/loggedTicketClients";
import { sharedTextMaxLength, suggestLoggedTicket } from "@/lib/loggedTicketSuggestion";
import { errorSummary } from "@/lib/safeError";

/** Suggest a client and title for a text Kyle is about to log. Admin only. */
export async function POST(request: NextRequest) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const body = await parseJsonBody(request, z.object({ text: z.string().trim() }));
  const text = body?.text ?? "";
  if (!text) return jsonError("Add the client's text.");
  if (text.length > sharedTextMaxLength) {
    return jsonError(`The text must be ${sharedTextMaxLength} characters or fewer.`);
  }

  try {
    const clients = await listQuickAddClients(context.supabase);
    const suggestion = await suggestLoggedTicket(text, clients);
    return NextResponse.json(suggestion);
  } catch (error) {
    console.error("Logged ticket suggestion route error:", errorSummary(error));
    return jsonError("Couldn't suggest a client and title.", 500);
  }
}
