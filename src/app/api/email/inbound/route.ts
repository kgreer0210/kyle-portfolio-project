import { NextRequest, NextResponse } from "next/server";
import { Resend } from "resend";
import { getInboundConfig } from "@/lib/inboundEmail";
import { unsavedEmailAlertLines } from "@/lib/inboundEmailAlert";
import { handleInboundEmail, inboundWebhookAnswer, type InboundDeps } from "@/lib/inboundReply";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import type { ProfileRole } from "@/types/crm";
import { errorSummary, SafeOperationError, safeOperationError } from "@/lib/safeError";

export const runtime = "nodejs";

export const maxDuration = 60;

/**
 * Resend Inbound webhook (`email.received`). Turns a reply to a ticket
 * notification into a ticket message. Configure in Resend with the endpoint
 * `/api/email/inbound` and set RESEND_WEBHOOK_SECRET, INBOUND_REPLY_DOMAIN,
 * and INBOUND_REPLY_SECRET.
 */
export async function POST(request: NextRequest) {
  const config = getInboundConfig();
  const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;
  const apiKey = process.env.RESEND_API_KEY;

  if (!config || !webhookSecret || !apiKey) {
    return NextResponse.json({ error: "Inbound email is not configured." }, { status: 503 });
  }

  const payload = await request.text();
  const resend = new Resend(apiKey);

  let event;
  try {
    event = resend.webhooks.verify({
      payload,
      headers: {
        id: request.headers.get("svix-id") ?? request.headers.get("webhook-id") ?? "",
        timestamp:
          request.headers.get("svix-timestamp") ?? request.headers.get("webhook-timestamp") ?? "",
        signature:
          request.headers.get("svix-signature") ?? request.headers.get("webhook-signature") ?? "",
      },
      webhookSecret,
    });
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  if (event.type !== "email.received") {
    return NextResponse.json({ ok: true, ignored: event.type });
  }

  const supabase = createAdminSupabaseClient();
  const desk = createProductionTicketDesk();

  const deps: InboundDeps = {
    getTicket: (ticketId) => desk.getTicket(ticketId),
    async findProfileByEmail(email) {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, email, role, status")
        .eq("email", email)
        .maybeSingle();
      if (error) throw safeOperationError("findProfileByEmail", error);
      if (!data || data.status === "disabled") return null;
      return { id: data.id as string, email: data.email as string, role: data.role as ProfileRole };
    },
    async isOrganizationMember(userId, organizationId) {
      const { data, error } = await supabase
        .from("organization_members")
        .select("id")
        .eq("user_id", userId)
        .eq("organization_id", organizationId)
        .maybeSingle();
      if (error) throw safeOperationError("isOrganizationMember", error);
      return Boolean(data);
    },
    async getEmailContent(emailId) {
      // `cid` keeps inline images as references that match `content_id`.
      const { data, error } = await resend.emails.receiving.get(emailId, { html_format: "cid" });
      if (error || !data) {
        throw new Error(`Unable to fetch inbound email: ${error?.message ?? "unknown error"}`);
      }
      // Documented by Resend's API but missing from the SDK's types.
      const authentication = "authentication" in data ? data.authentication : null;
      const dmarc =
        authentication && typeof authentication === "object" && "dmarc" in authentication
          ? authentication.dmarc
          : null;
      return {
        text: data.text,
        html: data.html,
        headers: data.headers,
        dmarc: typeof dmarc === "string" ? dmarc : null,
      };
    },
    async listAttachments(emailId) {
      const { data, error } = await resend.emails.receiving.attachments.list({ emailId, limit: 100 });
      if (error || !data) {
        throw new SafeOperationError(
          "listInboundAttachments",
          undefined,
          typeof error?.statusCode === "number" ? error.statusCode : undefined,
        );
      }
      return data.data.map((attachment) => ({
        filename: attachment.filename ?? null,
        content_type: attachment.content_type,
        content_disposition: attachment.content_disposition,
        content_id: attachment.content_id ?? null,
        size: attachment.size,
        download_url: attachment.download_url,
      }));
    },
    async downloadAttachment(info) {
      const response = await fetch(info.download_url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        throw new Error(`Attachment download failed with ${response.status}`);
      }
      const blob = await response.blob();
      return new File([blob], info.filename || "attachment", { type: info.content_type });
    },
    async postReply({ ticket, author, body, files, externalMessageId }) {
      // Email replies are client replies only; handleInboundEmail refuses
      // admin senders.
      return desk.recordClientReply({
        ticketId: ticket.id,
        author: { id: author.id, email: author.email },
        body,
        files,
        channel: "email",
        externalMessageId,
      });
    },
    alertKyle: (ticket, email) =>
      desk.alertUnsavedEmailReply({ ticket, emailId: email.emailId, ...unsavedEmailAlertLines(email) }),
  };

  try {
    const outcome = await handleInboundEmail(event.data, config, deps);
    const answer = inboundWebhookAnswer(outcome);
    if (answer.warning) {
      console.warn("[inbound-email] reply not fully saved:", answer.warning, {
        emailId: event.data.email_id,
      });
    }
    return NextResponse.json(answer.body, { status: answer.status });
  } catch (error) {
    // Non-2xx lets Resend retry transient failures; duplicates are caught by
    // the unique external_message_id index.
    console.error("Inbound email processing error:", errorSummary(error));
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }
}
