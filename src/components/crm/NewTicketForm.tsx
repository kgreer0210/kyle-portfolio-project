"use client";

import { FormEvent, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import TicketAssistPanel, {
  type AssistSummary,
} from "@/components/crm/TicketAssistPanel";
import {
  formatFileSize,
  maxTicketAttachmentBytes,
  maxTicketAttachmentsPerSubmission,
  validateAttachmentSelection,
} from "@/lib/crm";
import { attachTicketUploads } from "@/lib/browserTicketUpload";

const MAX_DESCRIPTION_LENGTH = 5000;

export default function NewTicketForm() {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  function handleApplySummary(summary: AssistSummary) {
    if (summary.title && !title.trim()) {
      setTitle(summary.title.slice(0, 200));
    }

    setDescription((prev) => {
      const combined = prev.trim()
        ? `${prev.trim()}\n\n${summary.description}`
        : summary.description;
      return combined.slice(0, MAX_DESCRIPTION_LENGTH);
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");

    const formData = new FormData(event.currentTarget);
    formData.delete("attachments");
    const selectedFiles = Array.from(fileInputRef.current?.files ?? []).filter(
      (file) => file.size > 0,
    );
    const fileError = validateAttachmentSelection(selectedFiles);

    if (fileError) {
      setError(fileError);
      return;
    }

    setIsSubmitting(true);

    try {
      const uploadError = await attachTicketUploads(formData, selectedFiles, null);
      if (uploadError) {
        setError(uploadError);
        return;
      }

      const response = await fetch("/api/crm/tickets", {
        method: "POST",
        body: formData,
      });

      const payload = (await response.json()) as {
        error?: string;
        ticketId?: string;
        attachmentError?: string;
      };

      if (!response.ok || !payload.ticketId) {
        throw new Error(payload.error || "Unable to create ticket.");
      }

      // The Ticket exists even if its files didn't upload: go to it (so a
      // resubmit can't duplicate it) and let that page say so.
      formRef.current?.reset();
      setTitle("");
      setDescription("");
      router.push(
        `/portal/tickets/${payload.ticketId}${payload.attachmentError ? "?attachments=failed" : ""}`,
      );
      router.refresh();
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Unable to create ticket.",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="space-y-5">
      <TicketAssistPanel
        draftTitle={title}
        draftDescription={description}
        onApplySummary={handleApplySummary}
      />

      <div className="space-y-2">
        <label htmlFor="ticket-title" className="text-sm font-medium text-text-primary">
          What do you need?
        </label>
        <input
          id="ticket-title"
          name="title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
          placeholder="e.g. Contact form isn't sending emails"
          className="w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3"
          required
        />
      </div>

      <div className="space-y-2">
        <label htmlFor="ticket-description" className="text-sm font-medium text-text-primary">
          Details
        </label>
        <textarea
          id="ticket-description"
          name="description"
          rows={5}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={MAX_DESCRIPTION_LENGTH}
          placeholder="What's happening, where, and how it affects you. Links and screenshots help."
          className="w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3"
          required
        />
      </div>

      <div className="space-y-2">
        <label className="text-sm font-medium text-text-primary">
          Attachments
        </label>
        <input
          ref={fileInputRef}
          name="attachments"
          type="file"
          multiple
          className="w-full rounded-2xl border border-dashed border-penn-blue bg-rich-black px-4 py-3"
        />
        <p className="text-xs text-text-secondary">
          Up to {maxTicketAttachmentsPerSubmission} files,{" "}
          {formatFileSize(maxTicketAttachmentBytes)} each.
        </p>
      </div>

      {error ? (
        <p className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded-full bg-blue-ncs px-5 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isSubmitting ? "Creating..." : "Create ticket"}
      </button>
    </form>
  );
}
