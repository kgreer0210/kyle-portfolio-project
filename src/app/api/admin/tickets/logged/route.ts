import { after, NextRequest, NextResponse } from "next/server";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { parseLoggedTicketInput } from "@/lib/loggedTicketSuggestion";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import type { BillingType } from "@/types/crm";
import { errorSummary } from "@/lib/safeError";
import { MAX_SHARE_CHUNKS, shareCookieName, shareCookieOptions } from "@/lib/sharedTextHandoff";

// Triage (an LLM call) runs after the response.
export const maxDuration = 60;

/** Kyle confirmed the quick-add screen: create a silent Logged ticket. */
export async function POST(request: NextRequest) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const parsed = parseLoggedTicketInput(await request.json().catch(() => null));
  if (!parsed.ok) return jsonError(parsed.error);
  const { organizationId, title, sharedText } = parsed.value;

  try {
    const { data: organization, error } = await createAdminSupabaseClient()
      .from("organizations")
      .select("id, name, billing_type")
      .eq("id", organizationId)
      .maybeSingle();
    if (error) throw error;
    if (!organization) return jsonError("That client no longer exists.", 404);

    const desk = createProductionTicketDesk();
    const created = await desk.createLoggedTicket({
      organization: {
        id: organization.id,
        name: organization.name,
        billingType: (organization.billing_type as BillingType | null) ?? null,
      },
      loggedBy: { id: context.user.id, email: context.profile.email },
      title,
      sharedText,
    });

    // Triage and the Notion task run after the response.
    after(created.followUp);

    const response = NextResponse.json({ ticketId: created.ticket.id }, { status: 201 });
    // The shared text is logged now: drop its handoff cookies.
    for (let index = 0; index < MAX_SHARE_CHUNKS; index += 1) {
      response.cookies.set(shareCookieName(index), "", { ...shareCookieOptions, maxAge: 0 });
    }
    return response;
  } catch (error) {
    console.error("Logged ticket create route error:", errorSummary(error));
    return jsonError("Unable to log the ticket.", 500);
  }
}
