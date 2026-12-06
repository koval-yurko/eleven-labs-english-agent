import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * The skill's only database access. The service-role key passes RLS, so ownership is enforced here:
 * every read goes through `ownedRows`, which always filters `owner_id`, and starts with `select`, so
 * the skill cannot write. No other file in the skill touches the client. `scripts/check.ts` asserts both.
 */

/** Tables the skill reads. Each has an `owner_id` column. */
export type OwnedTable = "lessons" | "lesson_sessions" | "livekit_turn_ledger";

export interface Db {
  from(table: OwnedTable): { select(columns: string): { eq(column: "owner_id", value: string): unknown } };
}

export function supabaseFromEnv(env: NodeJS.ProcessEnv = process.env): Db {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed (services/api/.env).");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) as unknown as Db;
}

/**
 * `select columns from table where owner_id = owner`, as a query builder the caller can narrow
 * further (`.eq`, `.in`, `.order`, `.is`). Refuses an empty owner rather than reading every learner.
 */
export function ownedRows(db: Db, table: OwnedTable, owner: string, columns: string) {
  if (!owner.trim()) throw new Error(`ownedRows(${table}): no owner, refusing to read every learner's rows`);
  // The builder type of supabase-js is too deep to name here; the caller awaits it as a query.
  return db.from(table).select(columns).eq("owner_id", owner) as ReturnType<ReturnType<SupabaseClient["from"]>["select"]>;
}
