import { NextRequest, NextResponse } from "next/server";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { listQuickAddClients } from "@/lib/loggedTicketClients";
import { sharedTextMaxLength, suggestLoggedTicket } from "@/lib/loggedTicketSuggestion";

/** Suggest a client and title for a text Kyle is about to log. Admin only. */
export async function POST(request: NextRequest) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return jsonError("Add the client's text.");
  if (text.length > sharedTextMaxLength) {
    return jsonError(`The text must be ${sharedTextMaxLength} characters or fewer.`);
  }

  try {
    const clients = await listQuickAddClients(context.supabase);
    const suggestion = await suggestLoggedTicket(text, clients);
    return NextResponse.json(suggestion);
  } catch (error) {
    console.error("Logged ticket suggestion route error:", error);
    return jsonError("Couldn't suggest a client and title.", 500);
  }
}
