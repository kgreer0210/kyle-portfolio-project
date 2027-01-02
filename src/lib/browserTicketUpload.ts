import { stagedAttachmentsField, ticketUploadsRoute, type TicketUploadSlot } from "@/lib/ticketUploads";

const OFFLINE = "Your attachments didn't upload. Check your connection and try again.";
const FAILED = "Your attachments didn't upload. Please try again.";
/** Files sent at once, so a phone never holds all five in memory. */
const CONCURRENCY = 2;

async function sendFile(slot: TicketUploadSlot, file: File): Promise<boolean> {
  try {
    // Raw bytes, as Bank documents are sent. The headers match supabase-js.
    const response = await fetch(slot.uploadUrl, {
      method: "PUT",
      credentials: "omit",
      headers: {
        "content-type": slot.contentType,
        "cache-control": "max-age=3600",
        "x-upsert": "false",
      },
      body: await file.arrayBuffer(),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Upload files straight to storage and add their claims to `form`. Returns
 * an error to show, or null when the form is ready to submit. Every call
 * uploads afresh, so a retry never reuses a spent or expired claim.
 */
export async function attachTicketUploads(
  form: FormData,
  selected: File[],
  ticketId: string | null,
): Promise<string | null> {
  const files = selected.filter((file) => file.size > 0);
  if (files.length === 0) return null;

  let response: Response;
  try {
    response = await fetch(ticketUploadsRoute, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticketId,
        files: files.map(({ name, size, type }) => ({ name, size, type })),
      }),
    });
  } catch {
    return OFFLINE;
  }
  const payload = (await response.json().catch(() => null)) as
    | { error?: string; uploads?: TicketUploadSlot[] }
    | null;
  const slots = payload?.uploads;
  if (!response.ok || !Array.isArray(slots) || slots.length !== files.length) {
    return payload?.error || FAILED;
  }

  for (let start = 0; start < files.length; start += CONCURRENCY) {
    const batch = files.slice(start, start + CONCURRENCY);
    const sent = await Promise.all(batch.map((file, i) => sendFile(slots[start + i], file)));
    const failed = sent.indexOf(false);
    if (failed !== -1) {
      return `Couldn't upload ${batch[failed].name || "your file"}. Check your connection and try again.`;
    }
  }

  for (const slot of slots) form.append(stagedAttachmentsField, slot.claim);
  return null;
}
