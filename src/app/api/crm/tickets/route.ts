import { after, NextRequest, NextResponse } from "next/server";
import { requireApiClientUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { maxTicketAttachmentsPerSubmission } from "@/lib/crm";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { resolveTicketProjectId } from "@/lib/ticketProjects";

// Triage (an LLM call) runs after the response; the default serverless
// timeout is too tight once that's added.
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  let context;

  try {
    context = await requireApiClientUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  try {
    const formData = await request.formData();
    const title = String(formData.get("title") || "").trim();
    const description = String(formData.get("description") || "").trim();
    const requestedProjectId = formData.get("projectId");
    const files = formData
      .getAll("attachments")
      .filter((entry): entry is File => entry instanceof File && entry.size > 0);

    if (!title || !description) {
      return jsonError("Title and description are required.");
    }

    if (title.length > 200) {
      return jsonError("Title must be 200 characters or fewer.");
    }

    if (description.length > 5000) {
      return jsonError("Description must be 5000 characters or fewer.");
    }

    if (files.length > maxTicketAttachmentsPerSubmission) {
      return jsonError(
        `You can attach up to ${maxTicketAttachmentsPerSubmission} files per ticket.`,
      );
    }

    const organizationId = context.membership.organization_id;
    const desk = createProductionTicketDesk();

    let created;
    try {
      created = await desk.createPortalTicket({
        organization: {
          id: organizationId,
          name: context.membership.organizations?.name || "Unknown organization",
          billingType: context.membership.organizations?.billing_type ?? null,
        },
        author: { id: context.user.id, email: context.profile.email },
        title,
        description,
        files,
      });
    } catch (ticketError) {
      console.error("Ticket creation error:", ticketError);
      return jsonError("Unable to create ticket.", 500);
    }

    // Projects link, until Projects are retired (#162). Set before the
    // follow-up so triage can read the project's scope.
    const adminSupabase = createAdminSupabaseClient();
    const { data: orgProjects } = await adminSupabase
      .from("projects")
      .select("id, status")
      .eq("organization_id", organizationId);
    const projectId = resolveTicketProjectId(
      typeof requestedProjectId === "string" ? requestedProjectId : null,
      (orgProjects || []) as Array<{ id: string; status: string }>,
    );
    if (projectId) {
      await adminSupabase
        .from("tickets")
        .update({ project_id: projectId })
        .eq("id", created.ticket.id);
    }

    // Triage and Kyle's alert must not hold up the client's 201; after()
    // keeps the function alive until they finish.
    after(created.followUp);

    return NextResponse.json({ ticketId: created.ticket.id }, { status: 201 });
  } catch (error) {
    console.error("Ticket create route error:", error);
    return jsonError("An unexpected error occurred while creating the ticket.", 500);
  }
}
