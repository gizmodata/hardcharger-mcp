// The session tag against a real hardcharger-server with instrumentation: every session the MCP
// server opens is tagged once, so the server's own tables tell an AI assistant's statements
// (session_tag->>'source' = 'mcp') from everyone else's, on read-write and enforced read-only
// sessions alike, and the live view shows the tag too.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { Connection } from "@gizmodata/hardcharger";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { SESSION_TAG } from "../../dist/connection.js";
import { type RunningServer, adminConnection, launchServer, ok, passwordSettings, stdioClient } from "./harness.ts";

/** Polls `sql` (instrumentation is written in the background) until `done` accepts its rows. */
async function eventually<T>(admin: Connection, sql: string, done: (rows: T[]) => boolean): Promise<T[]> {
  const deadline = Date.now() + 15_000;
  let rows: T[] = [];
  while (Date.now() < deadline) {
    rows = (await admin.query(sql)).toArray().map((r) => r.toJSON() as T);
    if (done(rows)) return rows;
    await new Promise((r) => setTimeout(r, 200));
  }
  return rows;
}

describe("session tag against hardcharger-server with instrumentation", () => {
  let server: RunningServer;
  let admin: Connection;
  let mcp: Client;
  let mcpReadOnly: Client;

  before(async () => {
    server = await launchServer({ args: ["--enable-instrumentation"] });
    admin = await adminConnection(server);
    mcp = await stdioClient({ ...passwordSettings(server) });
    mcpReadOnly = await stdioClient({ ...passwordSettings(server), HARDCHARGER_READ_ONLY: "true" });
  });

  after(async () => {
    await mcp?.close().catch(() => undefined);
    await mcpReadOnly?.close().catch(() => undefined);
    await admin?.close().catch(() => undefined);
    await server?.stop();
  });

  it("records every statement an MCP session runs under source=mcp, and nobody else's", async () => {
    for (let i = 0; i < 3; i++) await ok(mcp, "run_query", { sql: "SELECT 4201 AS tagged_probe" });
    await ok(mcpReadOnly, "run_query", { sql: "SELECT 4202 AS tagged_probe" });
    await admin.query("SELECT 4203 AS tagged_probe");

    type Row = { sql_text: string; source: string | null; client: string | null; client_version: string | null; n: bigint };
    const rows = await eventually<Row>(
      admin,
      `SELECT regexp_extract(sql_text, 'SELECT 420. AS tagged_probe') AS sql_text, session_tag->>'source' AS source, session_tag->>'client' AS client,
              session_tag->>'client_version' AS client_version, count(*) AS n
         FROM _hardcharger_instr.session_activity
        WHERE sql_text LIKE '%SELECT 420_ AS tagged_probe%' AND sql_text NOT LIKE '%_hardcharger_instr%'
        GROUP BY ALL ORDER BY 1`,
      (r) => r.length === 3,
    );
    assert.deepEqual(
      rows.map((r) => [r.sql_text, r.source, r.client, r.client_version, Number(r.n)]),
      [
        ["SELECT 4201 AS tagged_probe", "mcp", SESSION_TAG.client, SESSION_TAG.client_version, 3],
        ["SELECT 4202 AS tagged_probe", "mcp", SESSION_TAG.client, SESSION_TAG.client_version, 1],
        ["SELECT 4203 AS tagged_probe", null, null, null, 1],
      ],
    );

    // The README's counting query, as published.
    const bySource = (
      await admin.query(`SELECT coalesce(s.session_tag->>'source', 'other') AS source, count(*) AS statements
FROM _hardcharger_instr.sql_statements AS st
JOIN _hardcharger_instr.sessions AS s USING (session_id)
GROUP BY ALL
ORDER BY statements DESC;`)
    ).toArray().map((r) => r.toJSON() as { source: string; statements: bigint });
    assert.deepEqual(bySource.map((r) => r.source).sort(), ["mcp", "other"]);
    assert.ok(Number(bySource.find((r) => r.source === "mcp")?.statements) >= 4, JSON.stringify(bySource, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));

    // One tag statement per MCP session, not one per statement.
    const tagStatements = await eventually<{ n: bigint }>(
      admin,
      `SELECT count(*) AS n FROM _hardcharger_instr.sql_statements WHERE sql_text LIKE 'SET hardcharger.session_tag = %'`,
      (r) => Number(r[0]?.n) >= 2,
    );
    assert.equal(Number(tagStatements[0]?.n), 2);
  });

  it("shows the tag in the live view of connections", async () => {
    const rows = (
      await admin.query(
        `SELECT session_tags['source'] AS source, session_tags['client'] AS client
           FROM hardcharger_active_connections() WHERE session_tags['source'] = 'mcp'`,
      )
    ).toArray().map((r) => r.toJSON() as { source: string; client: string });
    assert.equal(rows.length, 2, JSON.stringify(rows));
    for (const r of rows) assert.deepEqual([r.source, r.client], ["mcp", SESSION_TAG.client]);
  });

  it("tags a session the server evicted for idleness on its replacement, without signing in again", async () => {
    const idle = await launchServer({ args: ["--enable-instrumentation", "--session-idle-timeout", "1"] });
    const idleAdmin = await adminConnection(idle);
    const client = await stdioClient({ ...passwordSettings(idle) });
    try {
      await ok(client, "run_query", { sql: "SELECT 4301 AS evicted_probe" });
      await new Promise((r) => setTimeout(r, 8000)); // well past the 1 s idle timeout
      await ok(client, "run_query", { sql: "SELECT 4302 AS evicted_probe" });
      const counters = await ok<{ session_replacements: number; reconnects: number }>(client, "server_info");
      assert.ok(counters.session_replacements >= 1, JSON.stringify(counters));
      assert.equal(counters.reconnects, 0, "the client's replacement session was used");
      type Row = { probe: string; source: string | null };
      const rows = await eventually<Row>(
        idleAdmin,
        `SELECT regexp_extract(sql_text, 'SELECT 430. AS evicted_probe') AS probe, session_tag->>'source' AS source
           FROM _hardcharger_instr.session_activity
          WHERE sql_text LIKE '%SELECT 430_ AS evicted_probe%' AND sql_text NOT LIKE '%_hardcharger_instr%'
          GROUP BY ALL ORDER BY 1`,
        (r) => r.length === 2 && r.every((x) => x.source !== null),
      );
      assert.deepEqual(
        rows.map((r) => [r.probe, r.source]),
        [
          ["SELECT 4301 AS evicted_probe", "mcp"],
          ["SELECT 4302 AS evicted_probe", "mcp"],
        ],
      );
      const sessions = await idleAdmin.query(
        `SELECT count(DISTINCT session_id) AS n FROM _hardcharger_instr.sql_statements WHERE sql_text LIKE '%SELECT 430_ AS evicted_probe%' AND sql_text NOT LIKE '%_hardcharger_instr%'`,
      );
      assert.equal(Number(sessions.getChild("n")?.get(0)), 2, "the second probe ran in the replacement session");
    } finally {
      await client.close().catch(() => undefined);
      await idleAdmin.close().catch(() => undefined);
      await idle.stop();
    }
  });
});
