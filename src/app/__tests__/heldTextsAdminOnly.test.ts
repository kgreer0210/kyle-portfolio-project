import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Held texts are admin-only data (GLOSSARY.md "Held text", ADR-0003):
// clients can never read them, through the database or the portal. A client
// sees a held text only after Kyle approves it, as the new Ticket's message.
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

describe("Held texts are admin-only", () => {
  const sql = allMigrations();

  for (const table of ["held_conversations", "held_texts", "held_answers"]) {
    it(`${table} has row level security, with no grants beyond an admin read`, () => {
      expect(sql).toContain(`alter table public.${table} enable row level security;`);
      expect(sql).toContain(`revoke all on table public.${table} from anon, authenticated;`);

      // The server-side service role may write; clients get only the admin read.
      const grants = (sql.match(new RegExp(`grant [^;]* on table public\\.${table} to [^;]*;`, "g")) ?? []).filter(
        (grant) => !/ to service_role;$/.test(grant),
      );
      expect(grants).toEqual([`grant select on table public.${table} to authenticated;`]);

      const policies = [...sql.matchAll(new RegExp(`create policy [^;]*?on public\\.${table}\\b[^;]*;`, "g"))].map(
        (match) => match[0].replace(/\s+/g, " "),
      );
      expect(policies).toHaveLength(1);
      expect(policies[0]).toMatch(/for select to authenticated using \(public\.is_admin\(\)\);$/);
    });
  }

  it("is never read by portal or client code", () => {
    const offenders = ["src/app/portal", "src/app/api/crm", "src/components"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => /held_conversations|held_texts|held_answers|HeldConversation|HeldText|HeldAnswer/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });
});
