import { adminManifest } from "@/lib/adminManifest";

export const dynamic = "force-static";

/** The admin web-app manifest (with the Logged-ticket share target). */
export function GET() {
  return new Response(JSON.stringify(adminManifest), {
    headers: { "Content-Type": "application/manifest+json" },
  });
}
