import { NextRequest } from "next/server";
import { streamText, type ModelMessage } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { z } from "zod";
import { buildSystemPrompt } from "@/lib/chatKnowledge";
import {
  extractEmails,
  mergeContactFromMessage,
  shouldAskForContact,
} from "@/lib/chatContact";
import {
  CONVERSATION_ENDED,
  CONVERSATION_ENDED_CODE,
  guardChatRequest,
  type GuardDecision,
  type GuardDeps,
} from "@/lib/chatGuard";
import {
  appendMessage,
  getConversationState,
  getConversationTranscript,
  upsertConversation,
} from "@/lib/chatStorage";
import { modelTextStreamResponse } from "@/lib/modelTextStream";
import { createMemoryRateLimiter, getClientIp } from "@/lib/rateLimit";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";
import {
  getTurnstileConfig,
  TURNSTILE_MAX_TOKEN_LENGTH,
  verifyTurnstileToken,
} from "@/lib/turnstile";

export const runtime = "nodejs";
// Up to 5 minutes per request to allow longer streaming completions on
// Vercel Fluid Compute. Default would cut off mid-stream.
export const maxDuration = 300;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const chatRequestSchema = z.object({
  conversationId: z.string().regex(UUID_REGEX),
  visitorName: z.string().nullish(),
  visitorEmail: z.string().max(320).nullish(),
  // The widget sends at most the last 40 turns; the route keeps the last 40.
  messages: z.array(z.unknown()).min(1).max(100),
  turnstileToken: z.string().max(TURNSTILE_MAX_TOKEN_LENGTH).nullish(),
  // Set by widgets that recover from `conversation_ended`.
  canContinue: z.boolean().nullish(),
  continuedFrom: z.string().regex(UUID_REGEX).nullish(),
  // The widget asks again for a reply to a message that is already stored.
  retry: z.boolean().nullish(),
});

const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().refine((value) => value.trim().length > 0),
});

// Shared by every request on this instance. The memory limiter is the
// fallback when the database limiter errors or RATE_LIMIT_SECRET is unset.
const memoryLimiter = createMemoryRateLimiter();

function json(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * Storage failed before the model was called. Answer with plain JSON (never a
 * stream) and nothing from the request: no contact details, no transcript.
 */
function storageUnavailable(error: unknown) {
  console.error("[chat] storage unavailable", {
    name: error instanceof Error ? error.name : "unknown",
  });
  return json(
    {
      error:
        "I couldn't save that just now, so I haven't sent it. Please try again in a moment, or reach me directly.",
      code: "storage_unavailable",
    },
    503,
  );
}

/**
 * Nothing was stored. A widget loaded before this code existed restores the
 * visitor's message only for codes it knows.
 */
function conversationEnded(canContinue: boolean | null | undefined) {
  return json(
    canContinue
      ? { error: CONVERSATION_ENDED.message, code: CONVERSATION_ENDED.code }
      : {
          error:
            "This chat has ended, so I haven't sent that. Please copy your message, refresh the page, and send it again.",
          code: "storage_unavailable",
        },
    CONVERSATION_ENDED.status,
  );
}

/** Whether this conversation's latest user message is the one being retried. */
async function isAlreadyStored(conversationId: string, content: string) {
  const { messages } = await getConversationTranscript(conversationId);
  const userMessages = messages.filter((m) => m.role === "user");
  return userMessages[userMessages.length - 1]?.content === content;
}

function buildGuardDeps(): GuardDeps {
  const config = getTurnstileConfig();
  const { limiter, hashSecret } = getSharedRateLimiter(memoryLimiter, "chat-abuse");

  return {
    config,
    limiter,
    hashSecret,
    getConversationState,
    verifyToken: (token, remoteIp) =>
      config.enabled
        ? verifyTurnstileToken({
            token,
            secret: config.secret,
            allowedHostnames: config.allowedHostnames,
            remoteIp,
          })
        : Promise.resolve({ status: "unavailable", reason: "misconfigured" }),
    log: (level, message) => console[level](message),
  };
}

export async function POST(req: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return json(
      { error: "Chat is not configured. Please reach out via the contact form." },
      503,
    );
  }

  const parsed = chatRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return json(
      {
        error: "That request wasn't valid. Please refresh the page and try again.",
        code: "invalid_request",
      },
      400,
    );
  }
  const body = parsed.data;
  // One bucket and one row per UUID, regardless of letter case.
  const conversationId = body.conversationId.toLowerCase();

  const trimmedMessages = body.messages
    .flatMap((m) => {
      const message = chatMessageSchema.safeParse(m);
      return message.success ? [message.data] : [];
    })
    .slice(-40)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, 4000),
    }));

  // After sanitization the array can be empty even when body.messages had
  // entries (all blank, wrong roles, etc.). Reject with 400 instead of
  // crashing on the lastUserMessage indexing below. Also require the most
  // recent retained message to be a user turn — replying to our own assistant
  // message would be incoherent.
  const lastUserMessage = trimmedMessages[trimmedMessages.length - 1];
  if (!lastUserMessage || lastUserMessage.role !== "user") {
    return json(
      {
        error: "messages must end with a non-empty user message",
        code: "invalid_request",
      },
      400,
    );
  }

  // Abuse checks run before anything is stored or the model is called, so a
  // rejected request leaves no conversation row or message behind.
  const ip = getClientIp(req.headers);
  let decision: GuardDecision;
  try {
    decision = await guardChatRequest(
      {
        conversationId,
        ip,
        turnstileToken: body.turnstileToken,
      },
      buildGuardDeps(),
    );
  } catch (error) {
    // The conversation state could not be read. Carrying on would treat any
    // stored email or phone as unknown, so stop here.
    return storageUnavailable(error);
  }
  if (!decision.ok) {
    if (decision.code === "conversation_ended") {
      return conversationEnded(body.canContinue);
    }
    return json(
      {
        error: decision.message,
        code: decision.code,
        ...(decision.retryAfterSeconds
          ? { retryAfterSeconds: decision.retryAfterSeconds }
          : {}),
      },
      decision.status,
      decision.retryAfterSeconds
        ? { "Retry-After": String(decision.retryAfterSeconds) }
        : {},
    );
  }

  const visitorName = body.visitorName?.trim().slice(0, 100) || null;

  // Contact capture runs on every user message, not just at the end, so a
  // tab close can't lose it. The widget's email form value only fills a gap:
  // it is re-sent on every turn, so letting it overwrite would undo an
  // in-chat correction.
  // A new conversation that continues an ended one inherits its contact
  // details. This runs after the guard, so it needs its own Turnstile pass.
  let known = decision.conversation.contact;
  let continuedFrom: string | null = null;
  if (!decision.conversation.exists && body.continuedFrom) {
    const previousId = body.continuedFrom.toLowerCase();
    try {
      const previous = await getConversationState(previousId);
      if (previous.ended) {
        known = previous.contact;
        continuedFrom = previousId;
      }
    } catch (error) {
      return storageUnavailable(error);
    }
  }

  const formEmail = extractEmails(body.visitorEmail ?? "")[0] ?? null;
  const contact = mergeContactFromMessage(
    {
      email: known.email ?? formEmail,
      phone: known.phone,
    },
    lastUserMessage.content,
  );

  // Persist conversation row + the incoming user message before kicking off
  // the stream. We don't await persistence in parallel with the model call
  // because if the row isn't there the cascade would fail when we try to
  // append the assistant response later.
  // A failed write could drop captured contact details or the Turnstile pass,
  // so any storage failure ends the request before the model runs.
  try {
    await upsertConversation({
      conversationId,
      visitorName,
      visitorEmail: contact.email,
      visitorPhone: contact.phone,
      turnstileState: decision.turnstileState,
      ...(continuedFrom ? { continuedFrom } : {}),
    });
    const stored =
      body.retry &&
      decision.conversation.exists &&
      (await isAlreadyStored(conversationId, lastUserMessage.content));
    if (!stored) {
      await appendMessage(conversationId, "user", lastUserMessage.content);
    }
  } catch (error) {
    // Ended after the guard read it; the database refused the message.
    if (error instanceof Error && "code" in error && error.code === CONVERSATION_ENDED_CODE) {
      return conversationEnded(body.canContinue);
    }
    return storageUnavailable(error);
  }

  const systemPrompt = buildSystemPrompt({
    visitorName,
    hasEmail: Boolean(contact.email),
    hasPhone: Boolean(contact.phone),
    askForContact: shouldAskForContact(trimmedMessages, contact),
    messageCount: trimmedMessages.filter((m) => m.role === "user").length,
  });

  const modelMessages: ModelMessage[] = trimmedMessages.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  return modelTextStreamResponse({
    operation: "chat",
    headers: {
      "X-Conversation-Id": conversationId,
    },
    generate: (callbacks) =>
      streamText({
        ...callbacks,
        model: createOpenRouter({ apiKey }).chat("anthropic/claude-haiku-4.5"),
        system: systemPrompt,
        messages: modelMessages,
        temperature: 0.6,
        // Persist the assistant's final response once streaming completes.
        // This runs after the stream has been fully consumed by the client.
        onFinish: async ({ text }) => {
          if (text && text.trim().length > 0) {
            try {
              await appendMessage(conversationId, "assistant", text);
            } catch {
              // Already logged without content; the visitor has their reply.
            }
          }
        },
      }),
    // Unlike every other code, the visitor's message is already stored.
    unavailable: () =>
      json(
        {
          error:
            "Your message was saved, but I couldn't reply just now. Please try again in a moment, or reach me directly.",
          code: "model_unavailable",
        },
        502,
      ),
  });
}
