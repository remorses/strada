// Safe local-only check for D1 SQLite migrations, shared CIMD client FK policy,
// and SQLite double-encoded OAuth JSON written by better-auth-drizzle-adapter < 1.2.0.
// Runs only against an ephemeral in-memory SQLite database. Never accesses remote D1.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../drizzle");

// Columns declared as Better Auth `type: "json"` with Drizzle `{ mode: "json" }`.
// Fork 1.1.0 had `supportsJSON: false` on SQLite so objects were double-encoded.
// Array columns (`string[]`) had `supportsArrays: true` and need no conversion.
export const OAUTH_JSON_COLUMNS = [
  { table: "oauth_client", column: "metadata" },
  { table: "oauth_resource", column: "custom_claims" },
  { table: "oauth_resource", column: "metadata" },
  { table: "oauth_client_resource", column: "metadata" },
  { table: "oauth_refresh_token", column: "confirmation" },
  { table: "oauth_access_token", column: "confirmation" },
] as const;

function buildDoubleEncodedPredicate(column: string) {
  return `CASE WHEN \`${column}\` IS NOT NULL AND json_valid(\`${column}\`) = 1 THEN CASE WHEN json_type(\`${column}\`) = 'text' AND json_valid(json_extract(\`${column}\`, '$')) = 1 THEN json_type(json_extract(\`${column}\`, '$')) = 'object' ELSE 0 END ELSE 0 END = 1`;
}

export function buildInspectDoubleEncodedSql(table: string, column: string) {
  return `SELECT count(*) AS count FROM \`${table}\` WHERE ${buildDoubleEncodedPredicate(column)}`;
}

export function buildUnwrapDoubleEncodedSql(table: string, column: string) {
  return `UPDATE \`${table}\` SET \`${column}\` = json_extract(\`${column}\`, '$') WHERE ${buildDoubleEncodedPredicate(column)}`;
}

function applyMigrationFile(db: DatabaseSync, filePath: string) {
  const sqlText = readFileSync(filePath, "utf8");
  db.exec(sqlText);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Migration check failed: ${message}`);
}

function runCheck() {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  assert(files.length >= 16, `expected >= 16 migrations, got ${files.length}`);

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const beforeRebuild = files.filter((name) => name < "0015_");
  const rebuild0015 = files.filter((name) => name.startsWith("0015_"));
  const unwrap0016AndLater = files.filter((name) => name >= "0016_");
  assert(rebuild0015.length === 1, `expected 0015 migration, got ${JSON.stringify(rebuild0015)}`);
  assert(unwrap0016AndLater.length >= 1, "expected 0016 migration");

  console.log(`Applying ${beforeRebuild.length} migrations before 0015...`);
  for (const name of beforeRebuild) {
    applyMigrationFile(db, path.join(MIGRATIONS_DIR, name));
  }

  console.log("Seeding populated OAuth + double-encoded JSON + malformed edge-case fixtures...");
  const now = Date.now();
  const clientId = "https://cursor.example/.well-known/oauth-client";
  const resourceId = "https://strada.sh/mcp";
  const doubleEncodedObj = JSON.stringify(JSON.stringify({ source: "cimd", v: 1, msg: 'a\n"b\\c' }));
  const singleEncodedObj = JSON.stringify({ already: "single" });
  const encodedPlainString = JSON.stringify("plain-string");
  const encodedArrayString = JSON.stringify(JSON.stringify(["keep-as-text"]));
  const malformedRaw = "not-valid-json{";
  const malformedInner = JSON.stringify("{not valid json");
  const scopesArray = JSON.stringify(["openid", "mcp"]);

  db.prepare(
    "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("user-a", "Alice", "alice@example.com", 1, now, now);
  db.prepare(
    "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("user-b", "Bob", "bob@example.com", 1, now, now);

  db.prepare(
    "INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("sess-a", "user-a", "tok-a", now + 60_000, now, now);
  db.prepare(
    "INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("sess-b", "user-b", "tok-b", now + 60_000, now, now);

  db.prepare(
    "INSERT INTO oauth_client (id, client_id, client_discovery_id, user_id, redirect_uris, scopes, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "oc-1",
    clientId,
    "cimd",
    "user-a",
    JSON.stringify(["http://127.0.0.1:8765/callback"]),
    scopesArray,
    doubleEncodedObj,
    now,
    now,
  );
  db.prepare(
    "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "oc-2",
    "https://other.example/.well-known/oauth-client",
    JSON.stringify(["http://127.0.0.1:8765/callback"]),
    encodedPlainString,
    now,
    now,
  );
  db.prepare(
    "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "oc-malformed-raw",
    "https://malformed-raw.example/.well-known/oauth-client",
    JSON.stringify(["http://127.0.0.1:8765/callback"]),
    malformedRaw,
    now,
    now,
  );
  db.prepare(
    "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "oc-malformed-inner",
    "https://malformed-inner.example/.well-known/oauth-client",
    JSON.stringify(["http://127.0.0.1:8765/callback"]),
    malformedInner,
    now,
    now,
  );

  db.prepare(
    "INSERT INTO oauth_resource (id, identifier, name, allowed_scopes, custom_claims, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("or-1", resourceId, "Strada MCP", scopesArray, doubleEncodedObj, singleEncodedObj, now, now);

  db.prepare(
    "INSERT INTO oauth_client_resource (id, client_id, resource_id, metadata, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run("ocr-1", clientId, resourceId, encodedArrayString, now);

  db.prepare(
    "INSERT INTO oauth_refresh_token (id, token, client_id, session_id, user_id, confirmation, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("rt-a", "refresh-a", clientId, "sess-a", "user-a", doubleEncodedObj, scopesArray, now);
  db.prepare(
    "INSERT INTO oauth_refresh_token (id, token, client_id, session_id, user_id, confirmation, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("rt-b", "refresh-b", clientId, "sess-b", "user-b", singleEncodedObj, scopesArray, now);

  db.prepare(
    "INSERT INTO oauth_access_token (id, token, client_id, session_id, user_id, refresh_id, confirmation, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("at-a", "access-a", clientId, "sess-a", "user-a", "rt-a", doubleEncodedObj, scopesArray, now);
  db.prepare(
    "INSERT INTO oauth_access_token (id, token, client_id, session_id, user_id, refresh_id, confirmation, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("at-b", "access-b", clientId, "sess-b", "user-b", "rt-b", null, scopesArray, now);

  db.prepare(
    "INSERT INTO oauth_consent (id, client_id, user_id, scopes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("con-a", clientId, "user-a", scopesArray, now, now);
  db.prepare(
    "INSERT INTO oauth_consent (id, client_id, user_id, scopes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("con-b", clientId, "user-b", scopesArray, now, now);

  console.log("Applying 0015 FK rebuild migration on populated DB...");
  for (const name of rebuild0015) {
    applyMigrationFile(db, path.join(MIGRATIONS_DIR, name));
  }

  const fkViolations = db.prepare("PRAGMA foreign_key_check;").all();
  assert(fkViolations.length === 0, `foreign_key_check failed: ${JSON.stringify(fkViolations)}`);

  for (const [table, expectedCount] of [
    ["oauth_client", 4],
    ["oauth_client_resource", 1],
    ["oauth_refresh_token", 2],
    ["oauth_access_token", 2],
    ["oauth_consent", 2],
  ] as const) {
    const row = db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
    assert(row.count === expectedCount, `${table} expected ${expectedCount} rows, got ${row.count}`);
  }
  console.log("Populated rows survived 0015 rebuild with zero FK violations.");

  const expectedFks: Record<string, Array<{ from: string; table: string; on_delete: string }>> = {
    oauth_client: [{ from: "user_id", table: "user", on_delete: "NO ACTION" }],
    oauth_client_resource: [
      { from: "client_id", table: "oauth_client", on_delete: "CASCADE" },
      { from: "resource_id", table: "oauth_resource", on_delete: "CASCADE" },
    ],
    oauth_refresh_token: [
      { from: "client_id", table: "oauth_client", on_delete: "NO ACTION" },
      { from: "session_id", table: "session", on_delete: "SET NULL" },
      { from: "user_id", table: "user", on_delete: "NO ACTION" },
    ],
    oauth_access_token: [
      { from: "client_id", table: "oauth_client", on_delete: "NO ACTION" },
      { from: "session_id", table: "session", on_delete: "SET NULL" },
      { from: "user_id", table: "user", on_delete: "NO ACTION" },
      { from: "refresh_id", table: "oauth_refresh_token", on_delete: "NO ACTION" },
    ],
    oauth_consent: [
      { from: "client_id", table: "oauth_client", on_delete: "NO ACTION" },
      { from: "user_id", table: "user", on_delete: "NO ACTION" },
    ],
  };

  for (const [table, expected] of Object.entries(expectedFks)) {
    const actual = db.prepare(`PRAGMA foreign_key_list(\`${table}\`)`).all() as Array<{
      from: string;
      table: string;
      on_delete: string;
    }>;
    for (const exp of expected) {
      const match = actual.find(
        (fk) => fk.from === exp.from && fk.table === exp.table && fk.on_delete === exp.on_delete,
      );
      assert(match, `${table}.${exp.from} -> ${exp.table} expected ON DELETE ${exp.on_delete}, got ${JSON.stringify(actual)}`);
    }
  }
  console.log("Shared CIMD client FK policy verified via PRAGMA foreign_key_list.");

  console.log("Checking SQLite double-encoded JSON detection before 0016...");
  const beforeCounts = OAUTH_JSON_COLUMNS.map(({ table, column }) => {
    const row = db.prepare(buildInspectDoubleEncodedSql(table, column)).get() as { count: number };
    return { target: `${table}.${column}`, count: row.count };
  });
  assert(
    JSON.stringify(beforeCounts) ===
      JSON.stringify([
        { target: "oauth_client.metadata", count: 1 },
        { target: "oauth_resource.custom_claims", count: 1 },
        { target: "oauth_resource.metadata", count: 0 },
        { target: "oauth_client_resource.metadata", count: 0 },
        { target: "oauth_refresh_token.confirmation", count: 1 },
        { target: "oauth_access_token.confirmation", count: 1 },
      ]),
    `unexpected double-encoded JSON detection counts: ${JSON.stringify(beforeCounts)}`,
  );

  console.log(`Applying ${unwrap0016AndLater.length} migration(s) from 0016 onward...`);
  for (const name of unwrap0016AndLater) {
    applyMigrationFile(db, path.join(MIGRATIONS_DIR, name));
  }

  for (const { table, column } of OAUTH_JSON_COLUMNS) {
    const after = db.prepare(buildInspectDoubleEncodedSql(table, column)).get() as { count: number };
    assert(after.count === 0, `${table}.${column} still has ${after.count} double-encoded rows after 0016`);
    const rerun = db.prepare(buildUnwrapDoubleEncodedSql(table, column)).run();
    assert(rerun.changes === 0, `${table}.${column} unwrap was not idempotent (changes=${rerun.changes})`);
  }

  const oc1 = db.prepare("SELECT metadata FROM oauth_client WHERE id = 'oc-1'").get() as { metadata: string };
  const oc2 = db.prepare("SELECT metadata FROM oauth_client WHERE id = 'oc-2'").get() as { metadata: string };
  const ocMalRaw = db.prepare("SELECT metadata FROM oauth_client WHERE id = 'oc-malformed-raw'").get() as { metadata: string };
  const ocMalInner = db.prepare("SELECT metadata FROM oauth_client WHERE id = 'oc-malformed-inner'").get() as { metadata: string };
  const ocr1 = db.prepare("SELECT metadata FROM oauth_client_resource WHERE id = 'ocr-1'").get() as { metadata: string };
  const or1 = db.prepare("SELECT custom_claims, metadata FROM oauth_resource WHERE id = 'or-1'").get() as {
    custom_claims: string;
    metadata: string;
  };
  assert(JSON.parse(oc1.metadata).msg === 'a\n"b\\c', "oc-1 escaped JSON object was not unwrapped cleanly");
  assert(oc2.metadata === encodedPlainString, "plain JSON string was unexpectedly modified");
  assert(ocMalRaw.metadata === malformedRaw, "malformed raw text was unexpectedly modified");
  assert(ocMalInner.metadata === malformedInner, "malformed inner JSON text was unexpectedly modified");
  assert(ocr1.metadata === encodedArrayString, "encoded JSON array string was unexpectedly modified");
  assert(JSON.parse(or1.custom_claims).v === 1, "or-1 custom_claims was not unwrapped");
  assert(or1.metadata === singleEncodedObj, "single-encoded object was unexpectedly modified");
  console.log("0016 double-encoded JSON unwrap verified (idempotent, objects only, malformed text safe).");

  db.close();
}

runCheck();
