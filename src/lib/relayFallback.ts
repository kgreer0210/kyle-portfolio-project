/**
 * Where a Relay alert goes when it can't be texted to Kyle: email through
 * Resend first, then Discord. Server-only.
 */
import { relayFallbackEmailRecipients, sendRelayFallbackEmail } from "@/lib/crm-notifications";
import { isDiscordConfigured, sendRelayFallbackDiscord } from "@/lib/notifications";
import type { RelayFallback, RelayFallbackChannel } from "@/lib/ticketDesk/ports";

/** Short, so both channels still fit in a 60-second request after triage and a refused text. */
export const RELAY_FALLBACK_TIMEOUT_MS = 5_000;

export function createRelayFallback(): RelayFallback {
  const channels: RelayFallbackChannel[] = [];
  if (relayFallbackEmailRecipients().length > 0) channels.push("email");
  if (isDiscordConfigured()) channels.push("discord");
  return {
    channels,
    async send(channel, { key, subject, text, url }) {
      if (channel === "email") {
        await sendRelayFallbackEmail({ subject, text, url, idempotencyKey: key, timeoutMs: RELAY_FALLBACK_TIMEOUT_MS });
      } else {
        await sendRelayFallbackDiscord({ text, url }, RELAY_FALLBACK_TIMEOUT_MS);
      }
    },
  };
}
