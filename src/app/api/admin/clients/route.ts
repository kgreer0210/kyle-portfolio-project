import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { normalizeEmail, pickUniqueSlug, slugify } from "@/lib/crm";
import {
  checkContactPhones,
  parseContactPhoneEntries,
  replaceContactPhones,
} from "@/lib/contactPhoneStore";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { welcomeContactNumbers } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

const optionalText = z.string().nullish().transform((value) => value ?? undefined);

const createClientBody = z.object({
  organizationName: optionalText,
  primaryContactName: optionalText,
  primaryContactEmail: optionalText,
  websiteUrl: optionalText,
  notes: optionalText,
  contactPhones: z.unknown().optional(),
});

function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Create a client with its contact details and mobile numbers. The
 * organization is inserted before anything else so a failed insert never
 * leaves orphaned rows. Notes go to the admin-only `organization_notes`;
 * members can read the `organizations` row itself.
 * Creating a client never sends a portal invite; that is a separate, optional
 * admin action (`/api/admin/clients/[organizationId]/invite`).
 */
export async function POST(request: NextRequest) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  // Malformed JSON, or anything but an object of strings, is a 400.
  const body = await parseJsonBody(request, createClientBody);
  if (!body) return jsonError("Send the client's details as JSON.");

  try {
    const organizationName = body.organizationName?.trim() || "";
    const primaryContactName = body.primaryContactName?.trim() || "";
    const primaryContactEmail = normalizeEmail(body.primaryContactEmail || "");
    const websiteUrl = body.websiteUrl?.trim() || null;
    const notes = body.notes?.trim() || null;
    const baseSlug = slugify(organizationName);

    if (!organizationName || !primaryContactName || !primaryContactEmail) {
      return jsonError("Organization name, contact name, and contact email are required.");
    }

    if (!isValidEmail(primaryContactEmail)) {
      return jsonError("Primary contact email is invalid.");
    }

    if (!baseSlug) {
      return jsonError("Organization name must include letters or numbers.");
    }

    // The same limit as notes added on the client record.
    if (notes && notes.length > 5000) {
      return jsonError("Notes must be 5000 characters or fewer.");
    }

    const phoneEntries = parseContactPhoneEntries(body.contactPhones);
    if (!phoneEntries) {
      return jsonError("Phone numbers must be a list of contact names and numbers.");
    }

    const adminSupabase = createAdminSupabaseClient();
    const phoneValidation = await checkContactPhones(adminSupabase, null, phoneEntries);
    if (!phoneValidation.ok) {
      return NextResponse.json(
        {
          error: phoneValidation.errors.join(" "),
          errors: phoneValidation.errors,
          fieldErrors: phoneValidation.fieldErrors,
        },
        { status: 400 },
      );
    }

    const { data: existingSlugs } = await adminSupabase
      .from("organizations")
      .select("slug")
      .like("slug", `${baseSlug}%`);
    const slug = pickUniqueSlug(
      baseSlug,
      (existingSlugs || []).map((row) => (row as { slug: string }).slug),
    );

    const { data: organization, error: organizationError } = await adminSupabase
      .from("organizations")
      .insert({
        name: organizationName,
        slug,
        client_kind: "new",
        primary_contact_name: primaryContactName,
        primary_contact_email: primaryContactEmail,
        website_url: websiteUrl,
      })
      .select("id, name")
      .single();

    if (organizationError || !organization) {
      console.error("Organization creation error:", errorSummary(organizationError));
      return jsonError(
        organizationError?.message || "Unable to create the client organization.",
        400,
      );
    }

    if (notes) {
      const { error: noteError } = await adminSupabase.from("organization_notes").insert({
        organization_id: organization.id,
        author_id: context.user.id,
        body: notes,
      });
      if (noteError) {
        console.error("Organization note creation error:", errorSummary(noteError));
        // Nothing else hangs off the new client yet. Remove it and answer
        // without an organizationId, so the form keeps the note and a retry
        // doesn't create a second client.
        const { error: cleanupError } = await adminSupabase
          .from("organizations")
          .delete()
          .eq("id", organization.id);
        if (cleanupError) {
          console.error("Organization cleanup error:", errorSummary(cleanupError));
          return jsonError(
            "The client was created, but its notes and mobile numbers were not saved. Copy your notes and add them on the client's record; submitting again creates a duplicate.",
            500,
          );
        }
        return jsonError("Unable to save the notes, so the client was not created. Try again.", 500);
      }
    }

    if (phoneValidation.numbers.length > 0) {
      const saved = await replaceContactPhones(
        adminSupabase,
        organization.id,
        phoneValidation.numbers,
      );
      if (!saved.ok) {
        // The client exists; the admin can fix the numbers on its record.
        return NextResponse.json(
          { organizationId: organization.id, error: `Client created. ${saved.error}` },
          { status: 207 },
        );
      }
      after(() => welcomeContactNumbers(saved.welcome));
    }

    return NextResponse.json({ organizationId: organization.id }, { status: 201 });
  } catch (error) {
    console.error("Create client route error:", errorSummary(error));
    return jsonError("An unexpected error occurred while creating the client.", 500);
  }
}
