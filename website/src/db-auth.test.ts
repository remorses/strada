import { env } from "cloudflare:workers";
import * as orm from "drizzle-orm";
import * as schema from "db/src/schema.ts";
import unwrapMigrationSql from "../../db/drizzle/0016_unwrap-oauth-double-encoded-json.sql?raw";
import { beforeEach, describe, expect, test } from "vitest";
import { approveDeviceCode, getAuth, getDb, verifyDeviceCode } from "./db.ts";

function splitSqlStatements(sqlText: string) {
  return sqlText
    .split("--> statement-breakpoint")
    .map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((stmt) => stmt.length > 0);
}

async function clearAuthAndAppTables() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_access_token"),
    env.DB.prepare("DELETE FROM oauth_refresh_token"),
    env.DB.prepare("DELETE FROM oauth_consent"),
    env.DB.prepare("DELETE FROM oauth_client_resource"),
    env.DB.prepare("DELETE FROM oauth_client"),
    env.DB.prepare("DELETE FROM oauth_resource"),
    env.DB.prepare("DELETE FROM oauth_client_assertion"),
    env.DB.prepare("DELETE FROM device_code"),
    env.DB.prepare("DELETE FROM jwks"),
    env.DB.prepare("DELETE FROM verification"),
    env.DB.prepare("DELETE FROM account"),
    env.DB.prepare("DELETE FROM session"),
    env.DB.prepare("DELETE FROM org_member"),
    env.DB.prepare("DELETE FROM project"),
    env.DB.prepare("DELETE FROM database"),
    env.DB.prepare("DELETE FROM org"),
    env.DB.prepare("DELETE FROM user"),
  ]);
}

async function seedUserAndSession(id: string, token: string) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(id, `User ${id}`, `${id}@example.com`, 1, now, now),
    env.DB.prepare(
      "INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(`sess-${id}`, id, token, now + 60 * 60 * 1000, now, now),
  ]);
}

beforeEach(async () => {
  await clearAuthAndAppTables();
});

describe("native D1 driver and Better Auth 1.7.32 relations-v2", () => {
  test("native D1 preserves meta.changes write counts and handles empty batched findFirst", async () => {
    const db = getDb();
    await seedUserAndSession("u1", "tok-1");
    await seedUserAndSession("u2", "tok-2");

    const updateOne = await db
      .update(schema.user)
      .set({ name: "Updated One" })
      .where(orm.eq(schema.user.id, "u1"));
    expect(updateOne.meta.changes).toBe(1);

    const updateMissing = await db
      .update(schema.user)
      .set({ name: "Nobody" })
      .where(orm.eq(schema.user.id, "missing"));
    expect(updateMissing.meta.changes).toBe(0);

    const [missingUser, foundUser] = await db.batch([
      db.query.user.findFirst({ where: { id: "missing-user" } }),
      db.query.user.findFirst({
        where: { id: "u1" },
        with: { sessions: true },
      }),
    ]);

    expect(missingUser).toBeUndefined();
    expect(foundUser?.name).toBe("Updated One");
    expect(foundUser?.createdAt).toBeInstanceOf(Date);
    expect(foundUser?.sessions[0]?.expiresAt).toBeInstanceOf(Date);

    const deleteTwo = await db
      .delete(schema.session)
      .where(orm.inArray(schema.session.id, ["sess-u1", "sess-u2"]));
    expect(deleteTwo.meta.changes).toBe(2);
  });

  test("official relations-v2 adapter joins session+user and returns accurate bulk write counts", async () => {
    await seedUserAndSession("u1", "session-token-1");
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("sess-u1-extra", "u1", "session-token-2", now + 60_000, now, now).run();

    const auth = getAuth();
    const session = await auth.api.getSession({
      headers: new Headers({ authorization: "Bearer session-token-1" }),
    });
    expect(session?.user.id).toBe("u1");
    expect(session?.user.createdAt).toBeInstanceOf(Date);
    expect(session?.session.expiresAt).toBeInstanceOf(Date);

    const ctx = await auth.$context;
    const updatedCount = await ctx.adapter.updateMany({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
      update: { ipAddress: "127.0.0.1" },
    });
    expect(updatedCount).toBe(2);

    const deletedCount = await ctx.adapter.deleteMany({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
    });
    expect(deletedCount).toBe(2);
  });

  test("device authorization validates client_id and redeems an approved code only once under concurrency", async () => {
    await seedUserAndSession("u1", "browser-session-token");
    const auth = getAuth();

    const rejected = await auth.handler(
      new Request("http://localhost/api/auth/device/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "untrusted-client" }),
      }),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: "invalid_client" });

    const codeRes = await auth.handler(
      new Request("http://localhost/api/auth/device/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "strada-cli" }),
      }),
    );
    expect(codeRes.status).toBe(200);
    const codeData: { device_code: string; user_code: string } = await codeRes.json();
    expect(codeData.device_code).toBeTruthy();
    expect(codeData.user_code).toBeTruthy();

    const authedRequest = new Request("http://localhost/device", {
      headers: { authorization: "Bearer browser-session-token" },
    });
    const verified = await verifyDeviceCode(authedRequest, codeData.user_code);
    expect(verified?.status).toBe("pending");
    await approveDeviceCode(authedRequest, codeData.user_code);

    // Clear last_polled_at so immediate redemption does not hit slow_down.
    await env.DB.prepare("UPDATE device_code SET last_polled_at = NULL").run();

    const redeem = () =>
      auth.handler(
        new Request("http://localhost/api/auth/device/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: codeData.device_code,
            client_id: "strada-cli",
          }),
        }),
      );

    const [r1, r2] = await Promise.all([redeem(), redeem()]);
    const bodies = await Promise.all([
      r1.json<{ access_token?: string; error?: string }>(),
      r2.json<{ access_token?: string; error?: string }>(),
    ]);

    const successes = bodies.filter((b) => Boolean(b.access_token));
    const failures = bodies.filter((b) => Boolean(b.error));
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
  });

  test("OAuth JSON metadata writes single-encoded objects, supports refresh rotation, and preserves shared CIMD client grants on user deletion", async () => {
    await seedUserAndSession("user-a", "tok-a");
    await seedUserAndSession("user-b", "tok-b");
    const auth = getAuth();
    const ctx = await auth.$context;
    const db = getDb();

    const sharedClientId = "https://cursor.example/.well-known/oauth-client";
    const createdClient = await ctx.adapter.create({
      model: "oauthClient",
      data: {
        clientId: sharedClientId,
        clientDiscoveryId: "cimd",
        userId: "user-a",
        redirectUris: ["http://127.0.0.1:8765/callback"],
        scopes: ["openid", "mcp"],
        metadata: { source: "cimd", nested: { ok: true } },
      },
    });
    expect(createdClient).toMatchObject({
      clientId: sharedClientId,
      redirectUris: ["http://127.0.0.1:8765/callback"],
      metadata: { source: "cimd", nested: { ok: true } },
    });

    // Confirm SQLite stored single-encoded JSON (not double-encoded string).
    const rawMeta = await env.DB.prepare(
      "SELECT json_type(metadata) AS meta_type, json_type(redirect_uris) AS uris_type FROM oauth_client WHERE client_id = ?",
    ).bind(sharedClientId).first<{ meta_type: string; uris_type: string }>();
    expect(rawMeta).toEqual({ meta_type: "object", uris_type: "array" });

    // Create refresh/access tokens and consents for both users on the shared client.
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const rtA: { id: string } = await ctx.adapter.create({
      model: "oauthRefreshToken",
      data: {
        token: "rt-a",
        clientId: sharedClientId,
        sessionId: "sess-user-a",
        userId: "user-a",
        scopes: ["openid"],
        expiresAt,
        confirmation: { jkt: "thumbprint-a" },
      },
    });
    const rtB: { id: string } = await ctx.adapter.create({
      model: "oauthRefreshToken",
      data: {
        token: "rt-b",
        clientId: sharedClientId,
        sessionId: "sess-user-b",
        userId: "user-b",
        scopes: ["openid"],
        expiresAt,
        confirmation: { jkt: "thumbprint-b" },
      },
    });

    // Test real OAuth refresh token conditional claim (incrementOne with revoked = null).
    const rotatedAt = new Date();
    const claimRefresh = () =>
      ctx.adapter.incrementOne?.({
        model: "oauthRefreshToken",
        where: [
          { field: "id", value: rtA.id },
          { field: "revoked", operator: "eq", value: null },
        ],
        increment: {},
        set: {
          revoked: rotatedAt,
          rotatedAt,
          rotationReplayResponse: JSON.stringify({ access_token: "next" }),
        },
      });
    const [claim1, claim2] = await Promise.all([claimRefresh(), claimRefresh()]);
    const claimed = [claim1, claim2].filter(Boolean);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ id: rtA.id });
    expect(await claimRefresh()).toBeNull();

    const joinedRt = await db.query.oauthRefreshToken.findFirst({
      where: { id: rtA.id },
      with: { oauthClient: true, session: true, user: true },
    });
    expect(joinedRt?.oauthClient?.clientId).toBe(sharedClientId);
    expect(joinedRt?.rotatedAt).toBeInstanceOf(Date);
    expect(joinedRt?.revoked).toBeInstanceOf(Date);
    expect(joinedRt?.confirmation).toEqual({ jkt: "thumbprint-a" });

    await ctx.adapter.create({
      model: "oauthAccessToken",
      data: {
        token: "at-a",
        clientId: sharedClientId,
        sessionId: "sess-user-a",
        userId: "user-a",
        refreshId: rtA.id,
        scopes: ["openid"],
        expiresAt,
      },
    });
    await ctx.adapter.create({
      model: "oauthAccessToken",
      data: {
        token: "at-b",
        clientId: sharedClientId,
        sessionId: "sess-user-b",
        userId: "user-b",
        refreshId: rtB.id,
        scopes: ["openid"],
        expiresAt,
      },
    });
    await ctx.adapter.create({
      model: "oauthConsent",
      data: { clientId: sharedClientId, userId: "user-a", scopes: ["openid"] },
    });
    await ctx.adapter.create({
      model: "oauthConsent",
      data: { clientId: sharedClientId, userId: "user-b", scopes: ["openid"] },
    });

    // Direct deletion of user-a must be rejected by NO ACTION FKs (shared client protection).
    let deleteError: Error | null = null;
    try {
      await db.delete(schema.user).where(orm.eq(schema.user.id, "user-a"));
    } catch (err) {
      deleteError = err instanceof Error ? err : new Error(String(err));
    }
    expect(deleteError).toBeInstanceOf(Error);
    const causeMsg = deleteError?.cause instanceof Error ? deleteError.cause.message : "";
    expect(`${deleteError?.message} ${causeMsg}`).toMatch(/FOREIGN KEY/i);

    // Revoking user-a grants in FK order and detaching shared client ownership preserves user-b.
    await db.batch([
      db.delete(schema.oauthAccessToken).where(orm.eq(schema.oauthAccessToken.userId, "user-a")),
      db.delete(schema.oauthRefreshToken).where(orm.eq(schema.oauthRefreshToken.userId, "user-a")),
      db.delete(schema.oauthConsent).where(orm.eq(schema.oauthConsent.userId, "user-a")),
      db.update(schema.oauthClient).set({ userId: null }).where(orm.eq(schema.oauthClient.userId, "user-a")),
      db.delete(schema.user).where(orm.eq(schema.user.id, "user-a")),
    ]);

    const survivingClient = await db.query.oauthClient.findFirst({
      where: { clientId: sharedClientId },
    });
    const survivingUserBRefresh = await db.query.oauthRefreshToken.findMany({
      where: { userId: "user-b" },
    });
    const survivingUserBAccess = await db.query.oauthAccessToken.findMany({
      where: { userId: "user-b" },
    });
    const survivingUserBConsent = await db.query.oauthConsent.findMany({
      where: { userId: "user-b" },
    });

    expect(survivingClient?.userId).toBeNull();
    expect(survivingUserBRefresh).toHaveLength(1);
    expect(survivingUserBAccess).toHaveLength(1);
    expect(survivingUserBConsent).toHaveLength(1);
  });

  test("real 0016 migration SQL fixes legacy fork 1.1.0 double-encoded objects on D1 without touching valid or malformed rows", async () => {
    const now = Date.now();
    const doubleEncoded = JSON.stringify(JSON.stringify({ legacy: true }));
    const singleEncoded = JSON.stringify({ current: true });
    const malformedRaw = "not-valid-json{";

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("c-legacy", "https://legacy.example/client", '["http://127.0.0.1/cb"]', doubleEncoded, now, now),
      env.DB.prepare(
        "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("c-clean", "https://clean.example/client", '["http://127.0.0.1/cb"]', singleEncoded, now, now),
      env.DB.prepare(
        "INSERT INTO oauth_client (id, client_id, redirect_uris, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("c-malformed", "https://malformed.example/client", '["http://127.0.0.1/cb"]', malformedRaw, now, now),
    ]);

    const statements = splitSqlStatements(unwrapMigrationSql);
    expect(statements).toHaveLength(6);
    for (const sql of statements) {
      await env.DB.prepare(sql).run();
    }

    const db = getDb();
    const legacyRow = await db.query.oauthClient.findFirst({ where: { id: "c-legacy" } });
    const cleanRow = await db.query.oauthClient.findFirst({ where: { id: "c-clean" } });
    const rawMalformed = await env.DB.prepare(
      "SELECT metadata FROM oauth_client WHERE id = 'c-malformed'",
    ).first<{ metadata: string }>();
    expect(legacyRow?.metadata).toEqual({ legacy: true });
    expect(cleanRow?.metadata).toEqual({ current: true });
    expect(rawMalformed?.metadata).toBe(malformedRaw);
  });
});
