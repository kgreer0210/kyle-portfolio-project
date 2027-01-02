import type { NextRequest } from "next/server";
import { z } from "zod";

/** Database row IDs are UUIDs; anything else never reaches a query. */
export const rowId = z.uuid();

/** The client texts an Inbox page showed (`SeenTexts`). Absent from a tab opened before it shipped; the desk refuses that. */
export const seenTexts = z
  .object({ throughId: rowId, textCount: z.number().int().min(1).max(2_147_483_647) })
  .nullish();

/** Parse a JSON request body against `schema`; malformed or null JSON fails. */
export async function parseJsonBody<T extends z.ZodType>(
  request: NextRequest | Request,
  schema: T,
): Promise<z.infer<T> | null> {
  const raw = await request.json().catch(() => undefined);
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** True when `value` is a valid row ID. */
export function isRowId(value: unknown): value is string {
  return rowId.safeParse(value).success;
}
