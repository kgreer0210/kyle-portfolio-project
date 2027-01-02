import { NextRequest, NextResponse } from "next/server";
import { ChatStorageError, getConversationTranscript } from "@/lib/chatStorage";
import { extractEmails } from "@/lib/chatContact";
import { finalizeChatConversation } from "@/lib/chatDigestDelivery";

export const runtime = "nodejs";
export const maxDuration = 300;

interface EndRequestBody {
  conversationId: string;
  status?: unknown;
  visitorName?: unknown;
  visitorEmail?: unknown;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (value: unknown) => (typeof value === "string" ? value : "");

function storageUnavailable() {
  // A failed read or claim is neither an empty nor an ended conversation: it
  // stays active, so a later call or the cron sweep can still finalize it.
  return NextResponse.json(
    {
      error: "Couldn't read this conversation just now. Please try again.",
      code: "storage_unavailable",
    },
    { status: 503 },
  );
}

export async function POST(req: NextRequest) {
  let body: EndRequestBody;
  try {
    body = (await req.json()) as EndRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!body?.conversationId || !UUID_REGEX.test(body.conversationId)) {
    return NextResponse.json(
      { error: "Invalid conversationId" },
      { status: 400 },
    );
  }
  const conversationId = String(body.conversationId).toLowerCase();

  try {
    // Quick early-out for unknown conversations and double-fires. The atomic
    // claim below is the authoritative guard, and the digest is built from
    // what is stored after that claim.
    const { conversation } = await getConversationTranscript(conversationId);
    if (!conversation) {
      return NextResponse.json(
        { error: "Conversation not found" },
        { status: 404 },
      );
    }
    if (conversation.status !== "active" || conversation.endedAt !== null) {
      return NextResponse.json({ ok: true, alreadyEnded: true });
    }

    const result = await finalizeChatConversation({
      conversationId,
      status: body.status === "abandoned" ? "abandoned" : "completed",
      visitorName: text(body.visitorName).trim().slice(0, 100) || null,
      // Only fills a gap: an email captured during the chat wins.
      visitorEmail: extractEmails(text(body.visitorEmail))[0] || null,
    });

    switch (result.outcome) {
      case "not_found":
        return NextResponse.json(
          { error: "Conversation not found" },
          { status: 404 },
        );
      case "already_ended":
        return NextResponse.json({ ok: true, alreadyEnded: true });
      case "empty":
        return NextResponse.json({ ok: true, scored: false });
      case "claimed":
        // `pending` means this attempt failed and the cron sweep retries it.
        return NextResponse.json({ ok: true, scored: result.scored, digest: result.digest });
    }
  } catch (error) {
    if (!(error instanceof ChatStorageError)) throw error;
    return storageUnavailable();
  }
}
