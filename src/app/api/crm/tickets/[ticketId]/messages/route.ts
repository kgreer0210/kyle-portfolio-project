import { NextRequest, NextResponse } from "next/server";
import { getPrimaryOrganizationMembership } from "@/lib/auth";
import { getApiAuthContext } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { maxTicketAttachmentsPerSubmission } from "@/lib/crm";
import { isRowId } from "@/lib/adminRouteInput";
import { errorSummary } from "@/lib/safeError";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { withStagedAttachments } from "@/lib/ticketUploadProduction";

interface RouteParams {
  params: Promise<{
    ticketId: string;
  }>;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const context = await getApiAuthContext();

  if (!context) {
    return jsonError("Unauthorized", 401);
  }

  try {
    const { ticketId } = await params;
    const formData = await request.formData();
    const body = String(formData.get("body") || "").trim();
    // Public only when the field is missing. Never guess otherwise: a blank
    // or unknown value (a typo, "Internal", "private") would post a note as
    // public and text or email it to the client.
    const visibilityField = formData.get("visibility");
    const requestedVisibility = visibilityField === null ? "public" : visibilityField;
    if (requestedVisibility !== "public" && requestedVisibility !== "internal") {
      return jsonError("Visibility must be public or internal.");
    }
    const files = formData
      .getAll("attachments")
      .filter((entry): entry is File => entry instanceof File && entry.size > 0);

    if (!body) {
      return jsonError("A reply message is required.");
    }

    if (body.length > 5000) {
      return jsonError("Replies must be 5000 characters or fewer.");
    }

    if (files.length > maxTicketAttachmentsPerSubmission) {
      return jsonError(
        `You can attach up to ${maxTicketAttachmentsPerSubmission} files per reply.`,
      );
    }

    const isAdmin = context.profile.role === "admin";
    // A client sees the same 404 for a Ticket that doesn't exist and for one
    // outside their organization: the lookup is scoped to their membership.
    const membership = isAdmin
      ? null
      : await getPrimaryOrganizationMembership(context.user.id, context.supabase);
    if (!isAdmin && !membership) {
      return jsonError("Ticket not found.", 404);
    }

    const desk = createProductionTicketDesk();
    const ticket = isRowId(ticketId) ? await desk.getTicket(ticketId) : null;

    if (!ticket || (membership && membership.organization_id !== ticket.organizationId)) {
      return jsonError("Ticket not found.", 404);
    }

    const attachments = await withStagedAttachments(
      formData,
      { userId: context.user.id, organizationId: ticket.organizationId, ticketId: ticket.id },
      files,
    );
    if (attachments.status === "invalid") {
      return jsonError(attachments.error);
    }

    const author = { id: context.user.id, email: context.profile.email };

    const reply = {
      ticketId: ticket.id,
      author,
      body,
      channel: "portal" as const,
      files: attachments.files,
    };
    const result = isAdmin
      ? await desk.recordKyleReply({
          ...reply,
          visibility: requestedVisibility,
        })
      : await desk.recordClientReply(reply);

    if (result.status === "invalid_attachments") {
      return jsonError(result.error);
    }
    if (result.status === "not_found") {
      return jsonError("Ticket not found.", 404);
    }
    if (result.status === "posted" && result.attachmentsFailed) {
      // The reply itself was saved and sent; only the files are missing.
      return NextResponse.json(
        {
          ok: true,
          attachmentError:
            "Your reply was sent, but the attachments didn't upload. Please attach them again in a new reply.",
        },
        { status: 201 },
      );
    }

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    const authResponse = jsonFromAuthError(error);

    if (authResponse) {
      return authResponse;
    }

    console.error("Ticket reply route error:", errorSummary(error));
    return jsonError("An unexpected error occurred while saving the reply.", 500);
  }
}
