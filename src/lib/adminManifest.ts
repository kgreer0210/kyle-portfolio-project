import type { MetadataRoute } from "next";

/** The admin quick-add screen for Logged tickets. */
export const quickAddPath = "/admin/tickets/new";

/** Linked only from admin pages (src/app/admin/layout.tsx). */
export const adminManifestPath = "/admin.webmanifest";

/** Receives shares (POST) and hands them to the quick-add screen. */
export const shareTargetPath = "/api/share-target";

/**
 * Kyle's installable admin web app. Installing it on Android adds "KYGR" to
 * the share sheet; sharing text opens the quick-add screen. The share is a
 * POST, so the client's text never lands in a URL, browser history or log:
 * `/api/share-target` passes it on through short-lived cookies and an
 * opaque reference that survives sign-in (src/lib/sharedTextHandoff.ts).
 * Static: no env vars or Supabase (it is served to anyone who asks; the
 * pages it points at are admin-only).
 */
export const adminManifest: MetadataRoute.Manifest = {
  id: "/admin",
  name: "KYGR Solutions Workspace",
  short_name: "KYGR",
  description: "Kyle's KYGR Solutions workspace.",
  start_url: "/admin",
  // "/" so the login screen stays inside the app when a session expires.
  scope: "/",
  display: "standalone",
  background_color: "#040f16",
  theme_color: "#040f16",
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
  share_target: {
    action: shareTargetPath,
    method: "POST",
    enctype: "application/x-www-form-urlencoded",
    params: { title: "title", text: "text", url: "url" },
  },
};
