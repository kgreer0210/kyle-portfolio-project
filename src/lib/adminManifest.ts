import type { MetadataRoute } from "next";

/** The admin quick-add screen for Logged tickets. */
export const quickAddPath = "/admin/tickets/new";

/** Linked only from admin pages (src/app/admin/layout.tsx). */
export const adminManifestPath = "/admin.webmanifest";

/**
 * Kyle's installable admin web app. Installing it on Android adds "KYGR" to
 * the share sheet; sharing text opens the quick-add screen. GET keeps the
 * shared text in the query string, which the login redirect preserves.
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
    action: quickAddPath,
    method: "GET",
    params: { title: "title", text: "text", url: "url" },
  },
};
