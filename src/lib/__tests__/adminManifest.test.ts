import { describe, expect, it } from "vitest";
import { adminManifest, adminManifestPath, quickAddPath } from "@/lib/adminManifest";
import { sharedTextFromParams } from "@/lib/loggedTicketSuggestion";

describe("admin web-app manifest", () => {
  it("shares text to the quick-add screen with GET, so it survives the login redirect", () => {
    expect(adminManifest.share_target).toEqual({
      action: quickAddPath,
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });
    expect(quickAddPath).toBe("/admin/tickets/new");
  });

  it("names the share params the quick-add screen reads", () => {
    const params = adminManifest.share_target!.params;
    const shared = sharedTextFromParams({
      [params.title!]: "Message from Sam",
      [params.text!]: "Can you swap the hero photo?",
    });
    expect(shared).toBe("Message from Sam\n\nCan you swap the hero photo?");
  });

  it("is installable: a name, standalone display, start URL and square 192 and 512 icons", () => {
    expect(adminManifest).toMatchObject({ short_name: "KYGR", display: "standalone", start_url: "/admin" });
    expect(adminManifest.icons?.map((icon) => icon.sizes)).toEqual(
      expect.arrayContaining(["192x192", "512x512"]),
    );
    expect(adminManifestPath).toBe("/admin.webmanifest");
  });
});
