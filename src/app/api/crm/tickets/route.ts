import { after, NextRequest, NextResponse } from "next/server";
import { requireApiClientUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { newTicketAttachmentsFailedMessage } from "@/lib/crm";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";
import { withStagedAttachments } from "@/lib/ticketUploadProduction";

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


    const organizationId = context.membership.organization_id;
    const attachments = await withStagedAttachments(
      formData,
      { userId: context.user.id, organizationId, ticketId: null },
      files,
    );
    if (attachments.status === "invalid") {
      return jsonError(attachments.error);
    }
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
        files: attachments.files,
      });
    } catch (ticketError) {
      console.error("Ticket creation error:", errorSummary(ticketError));
      return jsonError("Unable to create ticket.", 500);
    }

    // Checked by the desk before anything is saved.
    if (created.status === "invalid_attachments") {
      return jsonError(created.error);
    }

    // Triage and Kyle's alert must not hold up the client's 201; after()
    // keeps the function alive until they finish. They run even when the
    // files failed to upload: the Ticket exists, and a retry would
    // duplicate it.
    after(created.followUp);

    if (created.attachmentsFailed) {
      return NextResponse.json(
        {
          ticketId: created.ticket.id,
          attachmentError: newTicketAttachmentsFailedMessage,
        },
        { status: 201 },
      );
    }

    return NextResponse.json({ ticketId: created.ticket.id }, { status: 201 });
  } catch (error) {
    console.error("Ticket create route error:", errorSummary(error));
    return jsonError("An unexpected error occurred while creating the ticket.", 500);
  }
}
