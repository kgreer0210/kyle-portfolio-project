import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The Inbox's text conversations are admin-only data (spec #184): clients
// can never read them, through the database or the portal.
const root = join(__dirname, "..", "..", "..");
const migrationsDir = join(root, "supabase/migrations");
const tables = ["text_conversations", "text_conversation_messages"] as const;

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

describe("text conversations are admin-only", () => {
  const sql = allMigrations();

  it.each(tables)("%s has row level security, with no grants beyond an admin read", (table) => {
    expect(sql).toContain(`alter table public.${table} enable row level security;`);
    expect(sql).toContain(`revoke all on table public.${table} from anon, authenticated;`);

    // The server-side service role may write; clients get only the admin read.
    const grants = (sql.match(new RegExp(`grant [^;]* on table public\\.${table} to [^;]*;`, "g")) ?? []).filter(
      (grant) => !/ to service_role;$/.test(grant),
    );
    expect(grants).toEqual([`grant select on table public.${table} to authenticated;`]);

    const policies = [
      ...sql.matchAll(new RegExp(`create policy [^;]*?on public\\.${table}\\s[^;]*;`, "g")),
    ].map((match) => match[0].replace(/\s+/g, " "));
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatch(/for select to authenticated using \(public\.is_admin\(\)\);$/);
  });

  it("is never read by portal or client code", () => {
    const offenders = ["src/app/portal", "src/app/api/crm", "src/components"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => /text_conversation|ConversationMessage/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });
});
