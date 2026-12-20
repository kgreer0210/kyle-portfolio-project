"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

export const buttonClass =
  "rounded-full border border-blue-ncs px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-ncs/20 disabled:cursor-not-allowed disabled:opacity-60";
export const quietButtonClass =
  "rounded-full border border-penn-blue px-4 py-2 text-sm font-semibold text-text-secondary transition hover:border-blue-ncs hover:text-white disabled:cursor-not-allowed disabled:opacity-60";

/** "2026-12-18" as "Dec 18, 2026", with no time zone shift. */
export function formatDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Call an admin route; throws with the server's message when it refuses. */
export async function callAdmin<T>(
  path: string,
  method: "POST" | "PATCH" | "DELETE",
  fallback: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !payload) throw new Error(payload?.error || fallback);
  return payload;
}

/** One action at a time: busy until the refreshed page shows its result. */
export type AdminAction = ReturnType<typeof useAdminAction>;

export function useAdminAction() {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState("");

  async function run(work: () => Promise<void>) {
    setRunning(true);
    setError("");
    try {
      await work();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong. Please try again.");
    } finally {
      // Even a refusal can mean the page is out of date.
      startRefresh(() => router.refresh());
      setRunning(false);
    }
  }

  return { busy: running || refreshing, error, setError, run };
}
