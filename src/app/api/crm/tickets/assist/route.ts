import { NextRequest } from "next/server";
import { streamText, type ModelMessage } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { z } from "zod";
import { requireApiClientUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import {
  readTicketAssistChecklist,
  ticketAssistRateLimit,
  ticketAssistRateLimitMessage,
} from "@/lib/ticketAssist";

export const runtime = "nodejs";
// Up to 5 minutes per request to allow longer streaming completions on
// Vercel Fluid Compute. Default would cut off mid-stream.
export const maxDuration = 300;

// Validate the whole body up front so malformed entries (non-object
// messages, non-string drafts) get a controlled 400 instead of an
// unhandled TypeError when accessed below.
const assistBodySchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string(),
      }),
    )
    .min(1),
  draftTitle: z.string().nullable().optional(),
  draftDescription: z.string().nullable().optional(),
});

type AssistRequestBody = z.infer<typeof assistBodySchema>;

function buildAssistSystemPrompt(draft: {
  title: string | null;
  description: string | null;
}): string {
  return [
    "# Role",
    "You help clients of Kyle Greer's portal write a complete support ticket before they submit it. You do NOT fix anything yourself and you do NOT speak for Kyle — you only help the client describe their problem or request clearly.",
    "",
    "Rules:",
    "- Ask at most 3 clarifying questions, ONE at a time. Use the checklist below to decide what to ask. If the client's description already covers the essentials, skip straight to the summary.",
    "- Never promise fixes, timelines, or outcomes. Never estimate or discuss price. Kyle reviews every ticket personally.",
    "- Never ask for passwords, credentials, or payment details.",
    "- Write in plain prose. No markdown — no asterisks, no bullet lists, no headers. The chat UI renders raw text.",
    "- When you have enough information (or the client declines to answer), end your message with a summary block in EXACTLY this format, on its own lines:",
    "",
    "[TICKET SUMMARY]",
    "Title: <a short, specific title>",
    "What's happening: <the problem or request in plain words>",
    "Impact: <who/what is affected and how badly>",
    "Steps already tried: <anything the client tried, or 'None mentioned'>",
    "[/TICKET SUMMARY]",
    "",
    "Do not put anything after the closing [/TICKET SUMMARY] tag.",
    "",
    "----",
    "# What the client has entered in the ticket form so far",
    `Title: ${draft.title || "(empty)"}`,
    `Description: ${draft.description || "(empty)"}`,
    "",
    "----",
    "# Checklist (what a complete ticket needs)",
    readTicketAssistChecklist(),
  ].join("\n");
}

export async function POST(req: NextRequest) {
  let userId: string;
  try {
    userId = (await requireApiClientUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  let body: AssistRequestBody;
  try {
    const parsed = assistBodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return jsonError("Invalid request body");
    }
    body = parsed.data;
  } catch {
    return jsonError("Invalid JSON");
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return jsonError(
      "The ticket assistant is not available right now — the plain form still works.",
      503,
    );
  }

  const trimmedMessages = body.messages
    .filter((m) => m.content.trim().length > 0)
    .slice(-20)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, 4000),
    }));

  const lastMessage = trimmedMessages[trimmedMessages.length - 1];
  if (!lastMessage || lastMessage.role !== "user") {
    return jsonError("messages must end with a non-empty user message");
  }

  const wait = await ticketAssistRateLimit(userId);
  if (wait !== null) {
    const response = jsonError(ticketAssistRateLimitMessage(wait), 429);
    response.headers.set("Retry-After", String(wait));
    return response;
  }

  const systemPrompt = buildAssistSystemPrompt({
    title: body.draftTitle?.trim().slice(0, 200) || null,
    description: body.draftDescription?.trim().slice(0, 5000) || null,
  });

  try {
    const openrouter = createOpenRouter({ apiKey });

    const modelMessages: ModelMessage[] = trimmedMessages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const result = streamText({
      model: openrouter.chat("anthropic/claude-haiku-4.5"),
      system: systemPrompt,
      messages: modelMessages,
      temperature: 0.4,
    });

    return result.toTextStreamResponse();
  } catch (error) {
    console.error("Ticket assist streaming failed:", error);
    return jsonError(
      "The ticket assistant is temporarily unavailable — the plain form still works.",
      500,
    );
  }
}
