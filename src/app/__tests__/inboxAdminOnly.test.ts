import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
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

// A query on either table, through any Supabase client.
const conversationQuery = /\.from\(\s*["'`]text_conversation(s|_messages)["'`]\s*\)/;

const extensions = [".ts", ".tsx", "/index.ts", "/index.tsx"];

/** A local import's file, or null for a package. */
function resolveImport(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = join(root, "src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = join(dirname(from), specifier);
  else return null;
  if (/\.(ts|tsx)$/.test(base)) return base;
  for (const extension of extensions) {
    try {
      if (statSync(base + extension).isFile()) return base + extension;
    } catch {
      // Try the next one.
    }
  }
  return null;
}

/** Every local module the entry files load, themselves included. */
function importGraph(entries: string[]): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    // `import type` / `export type` are erased at build time and load nothing.
    const specifiers = [
      ...[...source.matchAll(/\b(?:import|export)\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/g)]
        .filter((match) => !match[1])
        .map((match) => match[2]),
      ...[...source.matchAll(/\bimport\s*(?:\(\s*)?["']([^"']+)["']/g)].map((match) => match[1]),
    ];
    for (const specifier of specifiers) {
      const resolved = resolveImport(file, specifier);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }
  return [...seen];
}

// The one module the portal loads that may query a conversation table: its
// admin mode does, and its client mode never does (proven with a recording
// client in src/lib/__tests__/ticketChatData.test.ts).
const audienceGatedLoaders = ["src/lib/ticketChatData.ts"];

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

  it("is never queried by anything the portal's pages load, except the audience-gated Ticket chat loader", () => {
    const pages = sourceFiles(join(root, "src/app/portal"));
    expect(pages.length).toBeGreaterThan(0);
    const offenders = importGraph(pages)
      .filter((file) => conversationQuery.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders.filter((file) => !audienceGatedLoaders.includes(file))).toEqual([]);
  });

  it("is never queried by browser code", () => {
    const offenders = sourceFiles(join(root, "src"))
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return /^\s*["']use client["']/.test(source) && /text_conversation|ConversationMessage/.test(source);
      })
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });

  it("follows imports into src/lib (the guard itself works)", () => {
    const graph = importGraph([join(root, "src/app/admin/inbox/page.tsx")]).map((file) => relative(root, file));
    expect(graph).toContain("src/lib/inbox.ts");
    expect(conversationQuery.test(readFileSync(join(root, "src/lib/inbox.ts"), "utf8"))).toBe(true);
  });
});
