// The session tag for an ordinary user (not an administrator) on a server with access control
// and instrumentation: the user's SET hardcharger.session_tag is accepted and recorded.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { Connection } from "@gizmodata/hardcharger";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { type RunningServer, adminConnection, launchServer, ok, stdioClient } from "./harness.ts";

describe("session tag for an ordinary user (access control + instrumentation)", () => {
  let server: RunningServer;
  let admin: Connection;
  let mcp: Client;
  const stderr: string[] = [];

  before(async () => {
    const store = join(mkdtempSync(join(tmpdir(), "hardcharger-mcp-rbac-")), "rbac.duckdb");
    server = await launchServer({ args: ["--enable-instrumentation", "--rbac-store-uri", `duckdb:${store}`] });
    admin = await adminConnection(server);
    await admin.execute("CREATE USER ann WITH PASSWORD 'ann-Pass-123456'");
    mcp = await stdioClient(
      { HARDCHARGER_URI: server.uri, HARDCHARGER_USERNAME: "ann", HARDCHARGER_PASSWORD: "ann-Pass-123456" },
      stderr,
    );
  });

  after(async () => {
    await mcp?.close().catch(() => undefined);
    await admin?.close().catch(() => undefined);
    await server?.stop();
  });

  it("records the tag on the user's session", async () => {
    await ok(mcp, "run_query", { sql: "SELECT 4401 AS user_probe" });
    const deadline = Date.now() + 15_000;
    let rows: Record<string, unknown>[] = [];
    while (Date.now() < deadline) {
      rows = (
        await admin.query(
          `SELECT username, session_tag->>'source' AS source FROM _hardcharger_instr.session_activity
            WHERE sql_text LIKE '%SELECT 4401 AS user_probe%' AND sql_text NOT LIKE '%_hardcharger_instr%'`,
        )
      ).toArray().map((r) => r.toJSON());
      if (rows.length > 0 && rows[0]?.source !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.deepEqual(rows.map((r) => [r.username, r.source]), [["ann", "mcp"]], stderr.join(""));
    assert.ok(!stderr.join("").includes("session tag not recorded"), stderr.join(""));
  });
});
