"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTurnstile } from "@/components/useTurnstile";
import {
  BANK_FILE_ACCEPT,
  MAX_BANK_DOCUMENT_BYTES,
  bankUploadMimeType,
} from "@/lib/bankDocuments/fileTypes";
import { BUSINESS_EMAIL, EMAIL_HREF } from "@/data/contact";
import { createBrowserSupabaseClient } from "@/lib/supabase/browser";

type PageState =
  | { kind: "loading" }
  | { kind: "closed" }
  | { kind: "unavailable" }
  | { kind: "open"; firstName: string | null }
  | { kind: "received" };

const BUCKET = "bank-documents";
const TURNSTILE_ACTION = "bank_upload";

const fileTypeMessage = "Choose a PDF, JPG, or PNG file.";
const fileSizeMessage = "That file is over 10 MB. Try a smaller photo or scan.";
const genericError = "Something went wrong sending your file. Please try again.";

/** The link's secret, from the fragment: `#<secret>`. */
function secretFromHash(): string | null {
  const secret = window.location.hash.slice(1);
  return /^[A-Za-z0-9_-]{43}$/.test(secret) ? secret : null;
}

async function post<T>(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  const data = (await response.json().catch(() => null)) as T | null;
  return { ok: response.ok, status: response.status, data };
}

/**
 * The client's side of an Upload link: one PDF, JPG or PNG up to 10 MB,
 * sent straight to private storage with a one-time slot. Nothing to type.
 */
export default function BankUploadForm({ turnstileSiteKey }: { turnstileSiteKey?: string }) {
  const [state, setState] = useState<PageState>({ kind: "loading" });
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const secretRef = useRef<string | null>(null);
  // Bumped whenever the page looks up a link (load, a new fragment, Try
  // again), so an answer or upload for an earlier link is dropped.
  const generationRef = useRef(0);
  const [generation, setGeneration] = useState(0);
  const {
    containerRef: turnstileContainerRef,
    getToken: getTurnstileToken,
    reset: resetTurnstile,
    retry: retryTurnstile,
    interactive: turnstileInteractive,
  } = useTurnstile(turnstileSiteKey, state.kind === "open", TURNSTILE_ACTION);

  /** Look up the link in the fragment. Only an explicit "closed" closes it. */
  const lookUp = useCallback(async () => {
    const current = (generationRef.current += 1);
    const secret = secretFromHash();
    secretRef.current = secret;
    let next: PageState;
    if (!secret) {
      next = { kind: "closed" };
    } else {
      const answer = await post<{ state: "open"; firstName: string | null } | { state: "closed" }>(
        "/api/bank-upload/open",
        { token: secret },
      ).catch(() => null);
      const data = answer?.ok ? answer.data : null;
      next =
        data?.state === "open"
          ? { kind: "open", firstName: data.firstName }
          : data?.state === "closed"
            ? { kind: "closed" }
            : { kind: "unavailable" };
    }
    // A newer lookup (another link) wins.
    if (current !== generationRef.current) return;
    setGeneration(current);
    setFile(null);
    setError("");
    // An earlier link's send may still be running; it no longer counts.
    setSending(false);
    setState(next);
  }, []);

  useEffect(() => {
    void lookUp();
    // Opening another Upload link in this tab only changes the fragment:
    // forget this one and check the new one.
    const onHashChange = () => {
      setState({ kind: "loading" });
      void lookUp();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      generationRef.current += 1;
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [lookUp]);

  function pickFile(picked: File | null) {
    setError("");
    setFile(picked);
    if (!picked) return;
    if (!bankUploadMimeType(picked)) setError(fileTypeMessage);
    else if (picked.size > MAX_BANK_DOCUMENT_BYTES) setError(fileSizeMessage);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const secret = secretRef.current;
    if (!secret || !file || sending) return;
    const current = generationRef.current;
    // The page moved on to another link meanwhile: drop this upload's answers.
    const stale = () => current !== generationRef.current;
    const mimeType = bankUploadMimeType(file);
    if (!mimeType) return setError(fileTypeMessage);
    if (file.size > MAX_BANK_DOCUMENT_BYTES) return setError(fileSizeMessage);

    setSending(true);
    setError("");
    try {
      const check = await getTurnstileToken();
      if (stale()) return;
      if (turnstileSiteKey && !check.token) {
        setError("The security check didn't finish. Please try again.");
        retryTurnstile();
        return;
      }

      const started = await post<
        | { status: "ready"; path: string; uploadToken: string }
        | { status: "received" | "closed" | "invalid_file" | "check_failed" | "check_unavailable" | "rate_limited" }
      >("/api/bank-upload/start", {
        token: secret,
        turnstileToken: check.token ?? undefined,
        mimeType,
        size: file.size,
      });
      // A Turnstile token works once.
      resetTurnstile();
      if (stale()) return;
      const startStatus = started.data && "status" in started.data ? started.data.status : null;
      if (startStatus === "received") return setState({ kind: "received" });
      if (startStatus === "closed") return setState({ kind: "closed" });
      if (startStatus === "invalid_file") return setError(fileTypeMessage);
      if (startStatus === "check_failed" || startStatus === "check_unavailable") {
        return setError("The security check didn't pass. Please try again.");
      }
      if (startStatus === "rate_limited") return setError("Too many tries. Wait a few minutes, then try again.");
      if (!started.data || startStatus !== "ready" || !("path" in started.data)) return setError(genericError);

      // Raw bytes with the declared type: a File or Blob would go as
      // multipart form data, carrying the client's own file name and a
      // generic type the bucket refuses.
      const bytes = await file.arrayBuffer();
      if (stale()) return;
      const { error: uploadError } = await createBrowserSupabaseClient()
        .storage.from(BUCKET)
        .uploadToSignedUrl(started.data.path, started.data.uploadToken, bytes, { contentType: mimeType });
      if (stale()) return;
      if (uploadError) return setError(genericError);

      const finished = await post<{ status: string }>("/api/bank-upload/finish", { token: secret });
      if (stale()) return;
      const finishStatus = finished.data?.status;
      if (finishStatus === "received") return setState({ kind: "received" });
      if (finishStatus === "closed") return setState({ kind: "closed" });
      if (finishStatus === "invalid_file") return setError(`That file isn't a real PDF, JPG, or PNG. ${fileTypeMessage}`);
      setError(genericError);
    } catch {
      setError(genericError);
    } finally {
      if (!stale()) setSending(false);
    }
  }

  const fileAcceptable =
    file !== null && bankUploadMimeType(file) !== null && file.size <= MAX_BANK_DOCUMENT_BYTES;

  if (state.kind === "loading") {
    return (
      <p className="mt-8 text-text-secondary" aria-live="polite">
        Checking your link…
      </p>
    );
  }

  if (state.kind === "closed") {
    return (
      <section className="mt-6 rounded-3xl border border-penn-blue bg-oxford-blue/80 p-6 sm:p-8" data-testid="bank-upload-closed">
        <h1 className="text-2xl font-semibold text-white sm:text-3xl">This link no longer works</h1>
        <p className="mt-4 leading-7 text-text-secondary">
          Upload links work once and only for a few days. Ask Kyle for a new one, or email{" "}
          <a href={EMAIL_HREF} className="break-words text-blue-ncs underline-offset-4 hover:underline">
            {BUSINESS_EMAIL}
          </a>
          . Please don&apos;t email your bank details.
        </p>
      </section>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <section className="mt-6 rounded-3xl border border-penn-blue bg-oxford-blue/80 p-6 sm:p-8" data-testid="bank-upload-unavailable">
        <h1 className="text-2xl font-semibold text-white sm:text-3xl">We couldn&apos;t check your link</h1>
        <p className="mt-4 leading-7 text-text-secondary">
          Something went wrong on our side or with the connection. Your link may still work.
        </p>
        <button
          type="button"
          onClick={() => {
            setState({ kind: "loading" });
            void lookUp();
          }}
          className="mt-6 rounded-full bg-blue-ncs-strong px-6 py-3 font-semibold text-white transition hover:bg-lapis-lazuli"
        >
          Try again
        </button>
      </section>
    );
  }

  if (state.kind === "received") {
    return (
      <section className="mt-6 rounded-3xl border border-penn-blue bg-oxford-blue/80 p-6 sm:p-8" aria-live="polite">
        <h1 className="text-2xl font-semibold text-white sm:text-3xl">Got it, thank you</h1>
        <p className="mt-4 leading-7 text-text-secondary">
          Your file reached Kyle securely. You can close this page.
        </p>
      </section>
    );
  }

  return (
    <section className="mt-6 rounded-3xl border border-penn-blue bg-oxford-blue/80 p-6 sm:p-8">
      <h1 className="text-2xl font-semibold text-white sm:text-3xl">
        {state.firstName ? `Hi ${state.firstName},` : "Hi there,"} send your voided check or direct
        deposit form
      </h1>
      <p className="mt-4 leading-7 text-text-secondary">
        This is for setting up ACH payments to KYGR Solutions. Your file goes over an encrypted
        connection to private storage only Kyle can open.
      </p>
      <form onSubmit={send} className="mt-6 space-y-5">
        <div>
          <label htmlFor="bank-file" className="block text-sm font-medium text-white">
            Your file
          </label>
          <p id="bank-file-help" className="mt-1 text-sm text-text-secondary">
            One PDF, JPG, or PNG, up to 10 MB. A clear phone photo is fine.
          </p>
          <input
            key={generation}
            id="bank-file"
            name="file"
            type="file"
            accept={BANK_FILE_ACCEPT}
            aria-describedby="bank-file-help"
            onChange={(event) => pickFile(event.target.files?.[0] ?? null)}
            className="mt-3 block w-full min-w-0 text-sm text-text-secondary file:mr-4 file:rounded-full file:border-0 file:bg-blue-ncs-strong file:px-4 file:py-2 file:text-sm file:font-semibold file:text-white"
          />
        </div>
        {turnstileSiteKey ? (
          <div>
            {turnstileInteractive ? (
              <p className="mb-1 text-xs text-text-secondary">Quick security check</p>
            ) : null}
            <div ref={turnstileContainerRef} />
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={!file || sending || !fileAcceptable}
          className="w-full rounded-full bg-blue-ncs-strong px-6 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {sending ? "Sending…" : "Send securely"}
        </button>
      </form>
    </section>
  );
}
