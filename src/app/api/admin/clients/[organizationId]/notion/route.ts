import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { parseNotionPageId } from "@/lib/notionTasks";
import { createAdminSupabaseClient } from "@/lib/supabase";

// An empty string clears the link.
const bodySchema = z.object({ notionClientUrl: z.string() });

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

/**
 * Set or clear a client's Notion Client link (admin-only data). New Ticket
 * tasks in Notion relate to this Client page.
 */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("Client not found.");
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Send the Notion Client link.");

  const input = body.notionClientUrl.trim();
  const pageId = input ? parseNotionPageId(input) : null;
  if (input && (!pageId || input.length > 2000)) {
    return jsonError("That isn't a Notion page link. Copy the link from the Client page in Notion.");
  }

  try {
    const supabase = createAdminSupabaseClient();
    const { data: organization, error: organizationError } = await supabase
      .from("organizations")
      .select("id")
      .eq("id", organizationId)
      .maybeSingle();
    if (organizationError) {
      console.error("Notion link client lookup error:", organizationError.code);
      return jsonError("Unable to load the client.", 500);
    }
    if (!organization) return jsonError("Client not found.", 404);

    // A bare page ID is stored as a link so the admin can open it.
    const url = input.startsWith("https://")
      ? input
      : `https://www.notion.so/${pageId?.replace(/-/g, "")}`;
    const { error } = pageId
      ? await supabase.from("organization_notion_links").upsert({
          organization_id: organizationId,
          notion_client_url: url,
          notion_client_page_id: pageId,
        })
      : await supabase
          .from("organization_notion_links")
          .delete()
          .eq("organization_id", organizationId);
    if (error) {
      console.error("Notion link save error:", error.code);
      return jsonError("Unable to save the Notion link.", 500);
    }

    return NextResponse.json({ notionClientUrl: pageId ? url : null });
  } catch (error) {
    console.error("Notion link save error:", error instanceof Error ? error.name : "unknown");
    return jsonError("Unable to save the Notion link.", 500);
  }
}
