import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, expectTypeOf, it } from "vitest";
import { getPrimaryOrganizationMembership } from "@/lib/auth";
import type { OrganizationSummary } from "@/types/crm";

// Notes about a client are admin-only (organization_notes). The retired
// organizations.notes column is readable by members and must stay unused.
const root = join(__dirname, "..", "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("client notes stay out of client-reachable code", () => {
  it("does not select notes in the membership query", async () => {
    let selected = "";
    const builder = {
      select: (columns: string) => {
        selected = columns;
        return builder;
      },
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => ({ data: null, error: null }),
    };
    const supabase = { from: () => builder } as unknown as SupabaseClient;

    await getPrimaryOrganizationMembership("user-1", supabase);

    expect(selected).toContain("organizations(id, name");
    expect(selected).not.toMatch(/\bnotes\b|\*/);
    expectTypeOf<OrganizationSummary>().not.toHaveProperty("notes");
  });

  it("never reads organization notes from portal or client code", () => {
    const offenders = ["src/app/portal", "src/app/api/crm", "src/components"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => /organization_notes|getOrganizationActivity/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));

    expect(offenders).toEqual([]);
  });
});
