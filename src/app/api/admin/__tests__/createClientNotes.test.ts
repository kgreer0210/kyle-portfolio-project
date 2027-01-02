import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Synthetic values only.
const ADMIN = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";
const NOTE = "Pays late; ask for a deposit.";

type Row = Record<string, unknown>;
type DbError = { code: string; message: string; details?: string };

/** An in-memory stand-in for the tables client creation touches. */
const db = vi.hoisted(() => ({
  organizations: [] as Array<Record<string, unknown>>,
  notes: [] as Array<Record<string, unknown>>,
  noteError: null as { code: string; message: string; details?: string } | null,
  deleteError: null as { code: string; message: string } | null,
  phoneSaves: 0,
  created: 0,
}));

function organizationsTable() {
  return {
    select: () => ({
      like: async () => ({ data: db.organizations.map(({ slug }) => ({ slug })), error: null }),
    }),
    insert: (row: Row) => ({
      select: () => ({
        single: async () => {
          db.created += 1;
          const saved = { id: `org-${db.created}`, ...row };
          db.organizations.push(saved);
          return { data: { id: saved.id, name: row.name }, error: null };
        },
      }),
    }),
    delete: () => ({
      eq: async (column: string, value: unknown) => {
        if (db.deleteError) return { error: db.deleteError };
        db.organizations = db.organizations.filter((row) => row[column] !== value);
        return { error: null };
      },
    }),
  };
}

const client = {
  from: (table: string) => {
    if (table === "organizations") return organizationsTable();
    if (table === "organization_notes") {
      return {
        insert: async (row: Row) => {
          if (db.noteError) return { error: db.noteError };
          db.notes.push(row);
          return { error: null };
        },
      };
    }
    if (table === "contact_phone_numbers") {
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) };
    }
    throw new Error(`unexpected table ${table}`);
  },
  rpc: async () => {
    db.phoneSaves += 1;
    return { data: [], error: null };
  },
};

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => ({
    user: { id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" },
    profile: { role: "admin" },
    supabase: {},
  }),
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => client }));
vi.mock("@/lib/ticketDesk/production", () => ({ welcomeContactNumbers: vi.fn() }));

import { POST as postClient } from "@/app/api/admin/clients/route";

function create(extra: Row = {}) {
  return postClient(
    new NextRequest("http://example.test/api/admin/clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        organizationName: "Acme",
        primaryContactName: "Jane Doe",
        primaryContactEmail: "jane@example.test",
        ...extra,
      }),
    }),
  );
}

const noteFailure: DbError = { code: "XX000", message: "insert failed", details: NOTE };
let logged: unknown[][];

beforeEach(() => {
  Object.assign(db, {
    organizations: [],
    notes: [],
    noteError: null,
    deleteError: null,
    phoneSaves: 0,
    created: 0,
  });
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    logged.push(args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/admin/clients notes", () => {
  it("saves the note as a private admin note, never on the organization", async () => {
    const response = await create({ notes: `  ${NOTE}  ` });

    expect(response.status).toBe(201);
    expect(db.organizations).toHaveLength(1);
    expect(db.organizations[0]).not.toHaveProperty("notes");
    expect(db.notes).toEqual([{ organization_id: "org-1", author_id: ADMIN, body: NOTE }]);
  });

  it("saves no note when the field is blank", async () => {
    const response = await create({ notes: "   " });

    expect(response.status).toBe(201);
    expect(db.organizations[0]).not.toHaveProperty("notes");
    expect(db.notes).toEqual([]);
  });

  it("refuses a note over 5000 characters before creating anything", async () => {
    const response = await create({ notes: "x".repeat(5001) });

    expect(response.status).toBe(400);
    expect(db.organizations).toEqual([]);
  });

  it("removes the new client when the note fails, so a retry makes no duplicate", async () => {
    db.noteError = noteFailure;
    const contactPhones = [{ contactName: "Jane Doe", phone: "4785550123" }];

    const failed = await create({ notes: NOTE, contactPhones });
    const payload = (await failed.json()) as { error?: string; organizationId?: string };

    expect(failed.status).toBe(500);
    // No organizationId: the form stays put and keeps what was typed.
    expect(payload.organizationId).toBeUndefined();
    expect(payload.error).toMatch(/note/i);
    expect(db.organizations).toEqual([]);
    expect(db.phoneSaves).toBe(0);
    expect(JSON.stringify(logged)).toContain("XX000");
    expect(JSON.stringify(logged)).not.toContain(NOTE);

    db.noteError = null;
    const retried = await create({ notes: NOTE, contactPhones });

    expect(retried.status).toBe(201);
    expect(db.organizations.map((row) => row.slug)).toEqual(["acme"]);
    expect(db.notes).toHaveLength(1);
    expect(db.phoneSaves).toBe(1);
  });

  it("keeps the note on screen and says the client exists when cleanup fails too", async () => {
    db.noteError = noteFailure;
    db.deleteError = { code: "XX001", message: "delete failed" };

    const response = await create({ notes: NOTE });
    const payload = (await response.json()) as { error?: string; organizationId?: string };

    expect(response.status).toBe(500);
    expect(payload.organizationId).toBeUndefined();
    expect(payload.error).toMatch(/client was created/i);
    expect(JSON.stringify(logged)).toContain("XX001");
  });
});
