import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { getApiAuthContext } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { getPrimaryOrganizationMembership } from "@/lib/auth";
import { errorSummary } from "@/lib/safeError";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import {
  createProductionTicketUploads,
  sweepAbandonedTicketUploads,
  ticketUploadRateLimit,
} from "@/lib/ticketUploadProduction";

const bodySchema = z.object({
  // Null for a Ticket the client is about to create.
  ticketId: z.string().max(100).nullable(),
  files: z
    .array(z.object({ name: z.string().max(4096), size: z.number(), type: z.string().max(4096) }))
    .max(100),
});

/**
 * Single-use URLs for uploading Ticket attachments straight to storage. The
 * same people may upload as may submit: a client for a new Ticket or one of
 * their organization's, an admin for any Ticket.
 */
export async function POST(request: NextRequest) {
  const context = await getApiAuthContext();
  if (!context) return jsonError("Unauthorized", 401);

  try {
    const body = await parseJsonBody(request, bodySchema);
    if (!body) return jsonError("Those attachments couldn't be read. Please choose them again.");

    const wait = await ticketUploadRateLimit(context.user.id);
    if (wait !== null) {
      const minutes = Math.max(1, Math.ceil(wait / 60));
      const response = jsonError(
        `Too many uploads in a short time. Please try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        429,
      );
      response.headers.set("Retry-After", String(wait));
      return response;
    }

    const isAdmin = context.profile.role === "admin";
    const membership = isAdmin
      ? null
      : await getPrimaryOrganizationMembership(context.user.id, context.supabase);

    let organizationId: string;
    let ticketId: string | null = null;
    if (body.ticketId === null) {
      if (context.profile.role !== "client") return jsonError("Forbidden", 403);
      if (!membership) return jsonError("No organization is associated with this user.", 403);
      organizationId = membership.organization_id;
    } else {
      const ticket =
        (isAdmin || membership) && isRowId(body.ticketId)
          ? await createProductionTicketDesk().getTicket(body.ticketId)
          : null;
      if (!ticket || (membership && membership.organization_id !== ticket.organizationId)) {
        return jsonError("Ticket not found.", 404);
      }
      organizationId = ticket.organizationId;
      ticketId = ticket.id;
    }

    const issued = await createProductionTicketUploads().issue(
      { userId: context.user.id, organizationId, ticketId },
      body.files,
    );
    if (issued.status === "invalid") return jsonError(issued.error);

    after(sweepAbandonedTicketUploads);
    return NextResponse.json({ uploads: issued.uploads }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const authResponse = jsonFromAuthError(error);
    if (authResponse) return authResponse;
    console.error("Ticket upload route error:", errorSummary(error));
    return jsonError("Unable to start the upload. Please try again.", 500);
  }
}
