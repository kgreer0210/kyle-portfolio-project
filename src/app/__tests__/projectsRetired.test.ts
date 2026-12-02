import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The client Projects feature is retired (ADR-0002). The public portfolio
// pages under src/app/projects are unrelated and stay.
const root = join(__dirname, "..", "..", "..");
const crmRoots = ["src/app/admin", "src/app/portal", "src/app/api", "src/components/crm"];
const retiredTables =
  /\b(?:projects|project_milestones|project_tasks|project_requests|project_updates|project_sow)\b|\bproject_id\b|sow-documents/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "__tests__" ? [] : sourceFiles(path);
    }
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("retired Projects feature", () => {
  it("has no admin, portal, API or cron code that touches project tables", () => {
    const offenders = crmRoots
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => retiredTables.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });

  it("has no portal or admin project pages", () => {
    const pages = ["src/app/admin", "src/app/portal"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .map((file) => relative(root, file))
      .filter((file) => file.includes("/projects/"));
    expect(pages).toEqual([]);
  });

  it("drops the project tables in a new migration", () => {
    const migrations = readdirSync(join(root, "supabase/migrations")).sort();
    const drop = migrations.find((name) => name.endsWith("_retire_projects.sql"));
    expect(drop).toBeDefined();
    const sql = readFileSync(join(root, "supabase/migrations", drop!), "utf8");
    for (const table of ["projects", "project_milestones", "project_tasks", "project_requests", "project_updates", "project_sow"]) {
      expect(sql).toMatch(new RegExp(`drop table if exists public\\.${table}\\b`));
    }
    expect(sql).toMatch(/alter table public\.tickets\s+drop column if exists project_id/);
  });
});
