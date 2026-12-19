// What a client sees at `initialize` and `tools/list` for a set of configurations: the session
// instructions and the advertised tools. test/unit/surface.test.ts compares it with
// test/unit/fixtures/surface-2.7.0.json, recorded from release 2.7.0, so a change to what
// configured-connection (non-broker) mode advertises can't slip in unnoticed. To record it again
// (only for a deliberate change): `node test/helpers/surface.ts > test/unit/fixtures/surface-<v>.json`.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { BrokerClient, BrokeredRegistry } from "../../dist/broker.js";
import { parseConfig } from "../../dist/connection.js";
import { ConnectionRegistry } from "../../dist/registry.js";
import { createServer, type ServerContext } from "../../dist/server.js";

const BASE = {
  HARDCHARGER_URI: "hardcharger://db.test.invalid",
  HARDCHARGER_USERNAME: "u",
  HARDCHARGER_PASSWORD: "p",
};
const MULTI = {
  HARDCHARGER_CONNECTIONS: "staging",
  HARDCHARGER_STAGING_URI: "hardcharger://staging.test.invalid",
  HARDCHARGER_STAGING_TOKEN: "t",
};
const SESSION = { key: "k", label: "ann", createdAt: new Date(0), lastUsedAt: new Date(0) };

/** Configured-connection (non-broker) cases: name, environment, transport, per-user session. */
export const CONFIGURED_CASES: Array<{ name: string; env: Record<string, string>; transport: "stdio" | "http"; perUser: boolean }> = [
  { name: "stdio single", env: BASE, transport: "stdio", perUser: false },
  { name: "stdio single, writes and SSO", env: { ...BASE, HARDCHARGER_ALLOW_WRITES: "true", HARDCHARGER_ENABLE_SSO: "true" }, transport: "stdio", perUser: false },
  { name: "stdio read-only", env: { ...BASE, HARDCHARGER_READ_ONLY: "true" }, transport: "stdio", perUser: false },
  { name: "stdio multi", env: { ...BASE, ...MULTI }, transport: "stdio", perUser: false },
  { name: "http shared multi", env: { ...BASE, ...MULTI }, transport: "http", perUser: false },
  { name: "http per-user single, writes", env: { ...BASE, HARDCHARGER_ALLOW_WRITES: "true" }, transport: "http", perUser: true },
];

export interface Surface {
  instructions: string | undefined;
  tools: unknown[];
}

/** Instructions and tools/list of a server built for `ctx`, through a real MCP client. */
export async function surfaceOf(ctx: ServerContext): Promise<Surface> {
  const server = createServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "surface", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    return { instructions: client.getInstructions(), tools: (await client.listTools()).tools };
  } finally {
    await client.close();
    await server.close();
  }
}

export async function configuredSurface(c: (typeof CONFIGURED_CASES)[number]): Promise<Surface> {
  const config = parseConfig(c.env);
  const registry = new ConnectionRegistry(config, () => undefined);
  return surfaceOf({ registry, config, transport: c.transport, session: c.perUser ? SESSION : undefined });
}

/** Broker mode with a broker that sends `listBody` as its connection list (and 404 for anything else). */
export async function brokeredSurface(listBody: unknown, env: Record<string, string> = {}): Promise<Surface> {
  const config = parseConfig({
    HARDCHARGER_MCP_PUBLIC_URL: "https://mcp.test.invalid/mcp",
    HARDCHARGER_MCP_OAUTH_ISSUER: "https://idp.test.invalid",
    HARDCHARGER_MCP_BROKER_URL: "https://broker.test.invalid/mcp-broker",
    HARDCHARGER_MCP_BROKER_TOKEN: "broker-credential",
    ...env,
  });
  const fetchImpl = (async (input: string | URL | Request) =>
    String(input).endsWith("/connections")
      ? new Response(JSON.stringify(listBody), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
  const registry = new BrokeredRegistry(config, new BrokerClient(config.broker!, { fetch: fetchImpl }), () => undefined);
  registry.setSubjectToken("caller");
  await registry.refresh();
  return surfaceOf({ registry, config, transport: "http", session: SESSION });
}

/** The broker list of the recorded broker case: one server, none of the AI-context fields. */
export const BROKER_LIST = {
  connections: [{ id: "c-1", name: "analytics", label: "Org / Analytics", uri: "hardcharger://analytics.test.invalid", allow_writes: false }],
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const out: Record<string, Surface> = {};
  for (const c of CONFIGURED_CASES) out[c.name] = await configuredSurface(c);
  out["broker, list without AI context"] = await brokeredSurface(BROKER_LIST);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
