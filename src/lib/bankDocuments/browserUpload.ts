"use client";

import { createBrowserSupabaseClient } from "@/lib/supabase/browser";

const BUCKET = "bank-documents";

/**
 * Send a file from the browser straight to its one-time upload slot in the
 * private bucket. False when it didn't arrive.
 *
 * Raw bytes with the declared type: a File or Blob would go as multipart
 * form data, carrying the file's own name (which may hold an account
 * number) and a generic type the bucket refuses.
 */
export async function sendToUploadSlot(
  slot: { path: string; uploadToken: string },
  bytes: ArrayBuffer,
  mimeType: string,
): Promise<boolean> {
  const { error } = await createBrowserSupabaseClient()
    .storage.from(BUCKET)
    .uploadToSignedUrl(slot.path, slot.uploadToken, bytes, { contentType: mimeType });
  return !error;
}
