// Connection broker: per-user connections and sign-in tokens for the hosted HTTP transport.
//
// With HARDCHARGER_MCP_BROKER_URL, this server holds no Hardcharger credentials of its own. A
// broker (a control plane such as GizmoData Cloud) knows which Hardcharger servers each person
// may reach and mints short-lived sign-in tokens for them; the client exchanges such a token
// (Chargewire token_exchange), so every statement runs as the person who asked, under that
// person's grants. The protocol is in docs/connection-broker.md.
//
// The caller's OAuth access token is never forwarded as a credential (MCP forbids token
// passthrough). Each broker request authenticates this server with its own credential and
// presents the caller's token as an RFC 8693 subject token, which the broker verifies and
// maps to a person. Only the broker decides what that person may reach.

import { z } from "zod";

import { oneLine } from "./ai-context.js";

import {
  type BrokerConfig,
  type ConnectionConfig,
  type ConnectionHooks,
  type McpConfig,
  type TokenSource,
  parseHardchargerUri,
} from "./connection.js";
import type { IntrospectionResult } from "./oauth.js";
import { ConnectionRegistry } from "./registry.js";

/** RFC 8693 token type of the caller's OAuth access token. */
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** A minted token is reused until this share of its lifetime has passed. */
const TOKEN_REUSE_FRACTION = 0.8;

/** Connection names the tools accept (the same rule as configured connections). */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const connectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  label: z.string().nullish(),
  uri: z.string().min(1),
  default_catalog: z.string().nullish(),
  default_schema: z.string().nullish(),
  allow_writes: z.boolean().default(false),
  /**
   * Whether this connection requires a server-enforced read-only session. Absent or null: the MCP
   * server's own HARDCHARGER_READ_ONLY. `false` never lifts that setting (it is a floor).
   */
  read_only: z.boolean().nullish(),
  /**
   * Whether the broker holds AI context (business notes) for this connection. A hint only: a
   * value that isn't a boolean is ignored, never a reason to skip the entry.
   */
  has_context: z.boolean().nullish().catch(undefined),
});

const listSchema = z.object({
  connections: z.array(z.unknown()),
  /** Shown to the caller when the list is empty (e.g. how to create a server). */
  message: z.string().nullish(),
  /**
   * AI context for the session's instructions (the administrators' notes for the organizations
   * behind the listed connections). Optional; anything but a string is ignored.
   */
  instructions: z.string().nullish().catch(undefined),
  /**
   * The same notes per organization, each to be shown as its own part. When present it is used
   * instead of `instructions`; entries that don't fit are skipped.
   */
  instruction_levels: z.array(z.unknown()).nullish().catch(undefined),
});

const instructionLevelSchema = z.object({
  organization_id: z.string().nullish(),
  name: z.string(),
  text: z.string(),
});

/** Longest broker text shown outside a block (a description, a message, an error). */
const MAX_DISPLAY_CHARS = 300;

const contextSchema = z.object({
  levels: z
    .array(z.object({ scope: z.string(), name: z.string().nullish(), text: z.string().nullish() }))
    .nullish()
    .catch(undefined),
  text: z.string().nullish(),
  size_bytes: z.number().nullish().catch(undefined),
});

/** One connection's AI context as the broker composed it, top level first. */
export interface BrokeredContext {
  /** One entry per level with a note, top level first (empty when the broker sent none). */
  levels: Array<{ scope: string; name: string; text: string }>;
  /** The composed markdown; empty when no level has a note. Used only when `levels` is empty. */
  text: string;
}

const introspectionSchema = z.object({
  active: z.boolean(),
  sub: z.string().nullish(),
  email: z.string().nullish(),
  name: z.string().nullish(),
});

const tokenSchema = z.object({
  token: z.string().min(1),
  expires_in: z.number().positive(),
});

export type BrokeredConnection = z.infer<typeof connectionSchema>;

/** A broker request that failed; `message` is safe to show the caller. */
export class BrokerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

export interface BrokerHooks {
  /** Test hook: the fetch implementation. */
  fetch?: typeof fetch;
  /** Test hook: clock (ms). */
  now?: () => number;
  /** Test hook: opens each connection's client. */
  connect?: ConnectionHooks["connect"];
}

/** The broker's error text from a JSON body (`error_description`, `message` or a string `detail`). */
function brokerDetail(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  for (const key of ["error_description", "message", "detail"]) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim() !== "") return oneLine(value, MAX_DISPLAY_CHARS) || undefined;
  }
  return undefined;
}

/** Talks to the broker's two endpoints. Stateless; one instance serves every caller. */
export class BrokerClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly config: BrokerConfig,
    hooks: BrokerHooks = {},
  ) {
    this.fetchImpl = hooks.fetch ?? fetch;
  }

  /** The servers the caller may reach. */
  async listConnections(subjectToken: string): Promise<{
    connections: unknown[];
    message?: string;
    instructions?: string;
    instructionLevels?: Array<{ name: string; text: string }>;
  }> {
    const body = listSchema.safeParse(await this.post("/connections", subjectToken));
    if (!body.success) throw new BrokerError("The connection broker answered the connection list with an unexpected body.");
    return {
      connections: body.data.connections,
      message: body.data.message ? oneLine(body.data.message, MAX_DISPLAY_CHARS) || undefined : undefined,
      instructions: body.data.instructions ?? undefined,
      instructionLevels: body.data.instruction_levels?.flatMap((raw) => {
        const level = instructionLevelSchema.safeParse(raw);
        return level.success ? [{ name: level.data.name, text: level.data.text }] : [];
      }),
    };
  }

  /**
   * The AI context of one server for the caller, or `null` when this broker doesn't offer AI
   * context (it answers 404 or 405 on the endpoint): the feature is optional for a broker.
   */
  async context(subjectToken: string, connectionId: string): Promise<BrokeredContext | null> {
    let raw: unknown;
    try {
      raw = await this.post(`/connections/${encodeURIComponent(connectionId)}/context`, subjectToken);
    } catch (err) {
      if (err instanceof BrokerError && (err.status === 404 || err.status === 405)) return null;
      throw err;
    }
    const body = contextSchema.safeParse(raw);
    if (!body.success) throw new BrokerError("The connection broker answered the context request with an unexpected body.");
    return {
      levels: (body.data.levels ?? []).map((l) => ({ scope: l.scope, name: l.name ?? "", text: l.text ?? "" })),
      text: body.data.text ?? "",
    };
  }

  /**
   * Whether the caller's access token is active, and whose it is: the broker verifies the tokens of
   * the provider it trusts, opaque ones included, so this server needs no provider credentials.
   */
  async introspect(subjectToken: string): Promise<IntrospectionResult> {
    const body = introspectionSchema.safeParse(await this.post("/introspect", subjectToken));
    if (!body.success) throw new BrokerError("The connection broker answered the token check with an unexpected body.");
    const { active, sub, email, name } = body.data;
    return { active, sub: sub ?? undefined, email: email ?? undefined, name: name ?? undefined };
  }

  /** A sign-in token for the caller on one server, and its lifetime in seconds. */
  async issueToken(subjectToken: string, connectionId: string): Promise<{ token: string; expiresIn: number }> {
    const body = tokenSchema.safeParse(
      await this.post(`/connections/${encodeURIComponent(connectionId)}/token`, subjectToken),
    );
    if (!body.success) throw new BrokerError("The connection broker answered the token request with an unexpected body.");
    return { token: body.data.token, expiresIn: body.data.expires_in };
  }

  private async post(path: string, subjectToken: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.config.url}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.credential}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ subject_token: subjectToken, subject_token_type: ACCESS_TOKEN_TYPE }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? `no answer within ${this.config.timeoutMs} ms` : "unreachable";
      throw new BrokerError(`The connection broker is ${reason}; try again shortly.`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.ok) return body;
    const detail = brokerDetail(body);
    if (res.status === 401) {
      // The broker refused this server's own credential (or found the caller's token invalid).
      throw new BrokerError(
        detail ?? "The connection broker refused this request; reconnect the connector, or ask the administrator to check this server's broker credential.",
        401,
      );
    }
    throw new BrokerError(detail ?? `The connection broker answered HTTP ${res.status}.`, res.status);
  }
}

/** Sign-in tokens for one caller on one server, minted by the broker and reused for most of their life. */
class BrokeredTokenSource implements TokenSource {
  private cached: { token: string; reuseUntil: number } | undefined;
  /** When the last token handed out expires (ms). */
  private expiresAt = 0;
  private inFlight: Promise<string> | undefined;
  private readonly issued = new Set<string>();

  constructor(
    private readonly registry: BrokeredRegistry,
    private readonly connectionId: string,
  ) {}

  async token(): Promise<string> {
    const now = this.registry.now();
    if (this.cached && now < this.cached.reuseUntil) return this.cached.token;
    this.inFlight ??= this.registry.broker
      .issueToken(this.registry.subjectToken(), this.connectionId)
      .then(({ token, expiresIn }) => {
        this.cached = { token, reuseUntil: this.registry.now() + expiresIn * 1000 * TOKEN_REUSE_FRACTION };
        this.expiresAt = Math.max(this.expiresAt, this.registry.now() + expiresIn * 1000);
        this.issued.add(token);
        return token;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  secrets(): string[] {
    return [...this.issued];
  }

  secretsExpireAt(): number {
    return this.expiresAt;
  }
}

/**
 * One caller's connections, as the broker lists them. Refreshed on a request when the list is
 * older than HARDCHARGER_MCP_BROKER_CACHE_SECONDS (and by list_connections at once); servers
 * the broker no longer lists are closed. Each connection signs in with a token the broker
 * mints for this caller.
 */
export class BrokeredRegistry extends ConnectionRegistry {
  private callerToken = "";
  private listedAt: number | undefined;
  private refreshing: Promise<void> | undefined;
  private lastProblem: string | undefined;
  private emptyMessage: string | undefined;
  /** The broker's AI context for the session's instructions, from the list in use. */
  private brokerInstructions: string | undefined;
  /** The same per organization, when the broker sends them that way. */
  private brokerInstructionLevels: Array<{ name: string; text: string }> | undefined;
  /**
   * Per connection id: the fingerprint of the notes last given to the model in this session (none
   * yet when unset), and when the broker was last asked for them.
   */
  private readonly contextSeen = new Map<string, { fingerprint?: string; checkedAt: number }>();
  private readonly clock: () => number;

  constructor(
    config: McpConfig,
    readonly broker: BrokerClient,
    log: (message: string) => void,
    hooks: Pick<BrokerHooks, "now" | "connect"> = {},
  ) {
    super(config, log, {
      connections: [],
      allowEmpty: true,
      connectionHooks: hooks.connect ? { connect: hooks.connect } : undefined,
    });
    this.clock = hooks.now ?? (() => Date.now());
  }

  override now(): number {
    return this.clock();
  }

  /** The caller's current OAuth access token (verified by the transport), presented to the broker. */
  subjectToken(): string {
    return this.callerToken;
  }

  /** Records the token of the request being served: the newest one the client sent. */
  setSubjectToken(token: string): void {
    this.callerToken = token;
  }

  /** Asks the broker again when the list is stale (or always, with `force`). Never throws. */
  async refresh({ force = false }: { force?: boolean } = {}): Promise<void> {
    const ttl = (this.config.broker?.cacheSeconds ?? 0) * 1000;
    if (!force && this.listedAt !== undefined && this.now() - this.listedAt < ttl) return;
    this.refreshing ??= this.load().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  private async load(): Promise<void> {
    let listed: Awaited<ReturnType<BrokerClient["listConnections"]>>;
    try {
      listed = await this.broker.listConnections(this.callerToken);
    } catch (err) {
      this.lastProblem = err instanceof Error ? err.message : String(err);
      this.log(`[hardcharger-mcp] connection broker: ${this.redact(this.lastProblem)}`);
      const status = err instanceof BrokerError ? err.status : undefined;
      const refused = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
      const ttl = (this.config.broker?.cacheSeconds ?? 0) * 1000;
      if (refused) {
        // The broker said no (a revoked sign-in, a suspended account): the caller reaches nothing now.
        this.listedAt = this.now();
        this.emptyMessage = undefined;
        this.brokerInstructions = undefined;
        this.brokerInstructionLevels = undefined;
        await this.replaceConnections([]);
      } else if (this.listedAt === undefined || this.now() - this.listedAt >= ttl) {
        // It could not say (unreachable, 5xx, a body that isn't a list): the last list stands only
        // while it is fresh, so no setting it carried (read_only, allow_writes) outlives the cache
        // period. The broker's problem is the answer until it lists again.
        if (this.names().length > 0) this.log("[hardcharger-mcp] connection broker: the last list is out of date; closing its connections");
        this.brokerInstructions = undefined;
        this.brokerInstructionLevels = undefined;
        await this.replaceConnections([]);
      }
      return;
    }
    const configs: ConnectionConfig[] = [];
    const seen = new Set<string>();
    for (const raw of listed.connections) {
      const parsed = connectionSchema.safeParse(raw);
      if (!parsed.success) {
        this.log("[hardcharger-mcp] connection broker: skipped a connection with an unexpected shape");
        continue;
      }
      const c = parsed.data;
      if (!NAME_PATTERN.test(c.name) || seen.has(c.name.toLowerCase())) {
        this.log(`[hardcharger-mcp] connection broker: skipped connection ${JSON.stringify(c.name)} (invalid or repeated name)`);
        continue;
      }
      let target;
      try {
        target = parseHardchargerUri(`connection ${c.name}`, c.uri);
      } catch (err) {
        this.log(`[hardcharger-mcp] connection broker: skipped ${c.name}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      seen.add(c.name.toLowerCase());
      configs.push({
        name: c.name,
        ...target,
        tlsSkipVerify: false,
        defaultCatalog: c.default_catalog ?? undefined,
        defaultSchema: c.default_schema ?? undefined,
        queryTimeoutSeconds: this.config.queryTimeoutSeconds,
        resumeTimeoutSeconds: this.config.resumeTimeoutSeconds,
        id: c.id,
        label: c.label ? oneLine(c.label, MAX_DISPLAY_CHARS) || undefined : undefined,
        allowWrites: c.allow_writes,
        // HARDCHARGER_READ_ONLY is a floor: the broker can require read-only, never lift it.
        readOnly: this.config.readOnly || c.read_only === true,
        hasContext: c.has_context ?? undefined,
        tokenSource: new BrokeredTokenSource(this, c.id),
      });
    }
    this.lastProblem = undefined;
    this.emptyMessage = listed.message;
    this.brokerInstructions = listed.instructions?.trim() ? listed.instructions : undefined;
    this.brokerInstructionLevels = listed.instructionLevels;
    this.listedAt = this.now();
    await this.replaceConnections(configs);
  }

  /** The AI context the broker sent with the list in use, for the session's instructions. */
  instructions(): string | undefined {
    return this.brokerInstructions;
  }

  /** The same per organization (`instruction_levels`), when the broker sent it. */
  instructionLevels(): Array<{ name: string; text: string }> | undefined {
    return this.brokerInstructionLevels;
  }

  /** Whether the list in use says any connection has AI context. */
  anyHasContext(): boolean {
    return this.names().some((n) => this.configFor(n).hasContext === true);
  }

  /** What this session has given the model of a connection's notes (by broker id). */
  contextState(id: string): { fingerprint?: string; checkedAt: number } | undefined {
    return this.contextSeen.get(id);
  }

  /**
   * A new conversation started (the client initialized): the model has none of the notes earlier
   * conversations were given.
   */
  forgetDeliveredContext(): void {
    this.contextSeen.clear();
  }

  /** Records that the broker was asked for a connection's notes now, and what the model has been given. */
  recordContext(id: string, fingerprint: string | undefined): void {
    this.contextSeen.set(id, { fingerprint, checkedAt: this.now() });
  }

  /**
   * The AI context of a listed connection (by name; default: the current one), asked of the broker
   * now. `null`: this broker doesn't offer AI context. Never connects to the server itself, so it
   * never wakes a stopped one.
   */
  async context(name?: string): Promise<{ connection: string; context: BrokeredContext | null }> {
    const c = this.get(name).config;
    if (c.id === undefined) throw new Error(`Connection "${c.name}" has no broker id.`);
    return { connection: c.name, context: await this.broker.context(this.callerToken, c.id) };
  }

  /** The broker's own words when it listed nothing, or why it could not be asked. */
  status(): string | undefined {
    if (this.lastProblem !== undefined) return this.lastProblem;
    if (this.names().length === 0) return this.noConnectionsMessage();
    return undefined;
  }

  protected override noConnectionsMessage(): string {
    if (this.lastProblem !== undefined) return this.lastProblem;
    return this.emptyMessage ?? "You have no Hardcharger servers to connect to.";
  }

  override secrets(): Array<string | undefined> {
    return [...super.secrets(), this.callerToken];
  }
}
