import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Unmatched texts are admin-only data (GLOSSARY.md, notes/decisions 4):
// clients can never read them, through the database or the portal.
const root = join(__dirname, "..", "..", "..");
const migrationsDir = join(root, "supabase/migrations");

function allMigrations(): string {
  return readdirSync(migrationsDir)
    .sort()
    .map((name) => readFileSync(join(migrationsDir, name), "utf8"))
    .join("\n");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("Unmatched texts are admin-only", () => {
  const sql = allMigrations();

  it("has row level security, with no grants beyond an admin read", () => {
    expect(sql).toMatch(/alter table public\.unmatched_texts enable row level security;/);
    expect(sql).toMatch(/revoke all on table public\.unmatched_texts from anon, authenticated;/);

    // The server-side service role may write; clients get only the admin read.
    const grants = (sql.match(/grant [^;]* on table public\.unmatched_texts to [^;]*;/g) ?? []).filter(
      (grant) => !/ to service_role;$/.test(grant),
    );
    expect(grants).toEqual(["grant select on table public.unmatched_texts to authenticated;"]);

    const policies = [...sql.matchAll(/create policy [^;]*?on public\.unmatched_texts[^;]*;/g)].map(
      (match) => match[0].replace(/\s+/g, " "),
    );
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatch(/for select to authenticated using \(public\.is_admin\(\)\);$/);
  });

  it("is never read by portal or client code", () => {
    const offenders = ["src/app/portal", "src/app/api/crm", "src/components"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => /unmatched_texts|UnmatchedText/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });
});
