import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "@/mcp/index";
import { connectionsBySessionId, expiredSellerTokenSessions } from "@/mcp/connections";
import { oauthRouter } from "@/oauth/router";
import { type AccessTokenData, getAccessTokenData, revokeAccessToken } from "@/oauth/store";
import { loadKey } from "@/oauth/crypto";
import { parseScope } from "@/oauth/scopes";

const PORT = parseInt(process.env.APP_PORT ?? "3000", 10);

// Every OAuth endpoint is served under /oauth/* and under a bare alias (see
// router.ts); the limiter must cover both spellings or the alias is a bypass.
const OAUTH_LIMITED_PATHS = ["authorize", "token", "register", "revoke", "consent"].flatMap((p) => [
  `/oauth/${p}`,
  `/${p}`,
]);

/** Browser origins allowed to call this server cross-origin. None unless configured. */
function corsAllowedOrigins(): Set<string> {
  const origins = (process.env.CORS_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim());
  return new Set(origins.filter(Boolean));
}

function extractBearer(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  return auth.slice(7);
}

function sendUnauthorized(res: Response): void {
  const base = process.env.OAUTH_ISSUER ?? `http://localhost:${process.env.APP_PORT ?? "3000"}`;
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer realm="Shiprocket MCP", resource_metadata="${base}/.well-known/oauth-protected-resource"`
    )
    .json({ error: "unauthorized", error_description: "Valid Bearer token required" });
}

function sendSessionNotFound(res: Response): void {
  res.status(404).json({ success: false, message: "Session not found or expired" });
}

/**
 * What a session is bound to: the seller's grant, which survives refresh-token
 * rotation. Tokens minted before grants existed bind to the token itself.
 */
const grantKey = (token: string, data: AccessTokenData): string => data.grantId ?? `legacy:${token}`;

export function createHttpApp(): express.Express {
  const app = express();

  // One limiter per app so counts never leak between instances (or tests).
  const authRateLimiter = rateLimit({
    windowMs: 60_000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too_many_requests", error_description: "Rate limit exceeded, try again later" },
    validate: { xForwardedForHeader: false },
  });

  app.set("trust proxy", 1); // trust first proxy (ngrok, nginx, etc.)
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // Exact match only, so a "*" entry allows nothing. Without these headers the
  // browser blocks the caller; non-browser clients are unaffected.
  const allowedOrigins = corsAllowedOrigins();
  app.use((req, res, next) => {
    res.vary("Origin");
    const { origin } = req.headers;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, mcp-session-id, mcp-protocol-version, Authorization");
      res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, WWW-Authenticate");
    }
    if (req.method === "OPTIONS") {
      res.status(204).send();
      return;
    }
    next();
  });

  const transports = new Map<string, StreamableHTTPServerTransport>();

  function cleanupSession(sessionId: string): void {
    transports.delete(sessionId);
    expiredSellerTokenSessions.delete(sessionId);
    delete connectionsBySessionId[sessionId];
  }

  /**
   * Resolve the session a request names, but only for the grant that opened
   * it. Any other valid token gets the same 404 as an unknown session id, so
   * a guessed or leaked session id is worthless without the owner's token.
   * On success the session follows the presented token (rotation) and takes
   * its scopes, rather than keeping whatever it was created with.
   */
  function ownedTransport(
    sessionId: string,
    token: string,
    tokenData: AccessTokenData
  ): StreamableHTTPServerTransport | undefined {
    const transport = transports.get(sessionId);
    const conn = connectionsBySessionId[sessionId];
    if (!transport || !conn || conn.grantId !== grantKey(token, tokenData)) return undefined;
    conn.accessToken = token;
    conn.sellerToken = tokenData.shiprocketToken;
    conn.scopes = new Set(parseScope(tokenData.scope).scopes);
    return transport;
  }

  /** Bearer → token record, or a 401 already sent. */
  async function authenticate(req: Request, res: Response) {
    const token = extractBearer(req);
    const tokenData = token ? await getAccessTokenData(token) : undefined;
    if (!token || !tokenData) {
      sendUnauthorized(res);
      return undefined;
    }
    return { token, tokenData };
  }

  app.use(OAUTH_LIMITED_PATHS, authRateLimiter);

  app.use(oauthRouter);

  app.get("/health-check", (_req, res) => {
    res.json({ success: true, sessions: transports.size });
  });

  app.post("/mcp", async (req, res) => {
    const auth = await authenticate(req, res);
    if (!auth) return;
    const { token, tokenData } = auth;

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (sessionId) {
      const transport = ownedTransport(sessionId, token, tokenData);
      if (!transport) { sendSessionNotFound(res); return; }

      // Shiprocket expired in a previous tool call — revoke MCP tokens now and force full re-auth
      if (expiredSellerTokenSessions.has(sessionId)) {
        expiredSellerTokenSessions.delete(sessionId);
        await revokeAccessToken(token);
        sendUnauthorized(res);
        return;
      }

      await transport.handleRequest(req, res, req.body);
      return;
    }

    // New session — bind this user's grant, Shiprocket token and granted scopes to it
    const { scopes } = parseScope(tokenData.scope);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        transports.set(newSessionId, transport);
        connectionsBySessionId[newSessionId] = {
          transport,
          sellerToken: tokenData.shiprocketToken,
          accessToken: token,
          grantId: grantKey(token, tokenData),
          scopes: new Set(scopes),
        };
        transport.onclose = () => cleanupSession(newSessionId);
      },
    });

    const server = createMcpServer(scopes);
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId) {
      res.status(400).json({ success: false, message: "Missing mcp-session-id header" });
      return;
    }

    const auth = await authenticate(req, res);
    if (!auth) return;
    const { token, tokenData } = auth;

    const transport = ownedTransport(sessionId, token, tokenData);
    if (!transport) { sendSessionNotFound(res); return; }

    // Same expiry check on the SSE channel
    if (expiredSellerTokenSessions.has(sessionId)) {
      expiredSellerTokenSessions.delete(sessionId);
      await revokeAccessToken(token);
      sendUnauthorized(res);
      return;
    }

    await transport.handleRequest(req, res);
  });

  // Ending a session is as privileged as using it: owner's token only.
  app.delete("/mcp", async (req, res) => {
    const auth = await authenticate(req, res);
    if (!auth) return;

    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (sessionId) {
      const transport = ownedTransport(sessionId, auth.token, auth.tokenData);
      if (!transport) { sendSessionNotFound(res); return; }
      await transport.close();
      cleanupSession(sessionId);
    }
    res.status(200).json({ success: true });
  });

  app.use((_req, res) => {
    res.status(404).json({ success: false, message: "Not found" });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if ("status" in err && (err as { status?: number }).status === 400 && "body" in err) {
      res.status(400).json({ success: false, message: "Invalid JSON payload" });
      return;
    }
    console.error(`Request error: ${err.stack}`);
    res.status(500).json({ success: false, message: "Something went wrong" });
  });

  return app;
}

async function startHttpServer(): Promise<void> {
  if (process.env.NODE_ENV === "production" && !process.env.OAUTH_ISSUER) {
    console.error("FATAL: OAUTH_ISSUER environment variable must be set in production");
    process.exit(1);
  }

  // Resolve the token-encryption key now rather than on the first login, so a
  // misconfigured pod dies at boot instead of serving 500s to the first seller.
  try {
    loadKey();
  } catch (err) {
    console.error(`FATAL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const app = createHttpApp();

  process.on("uncaughtException", (error: Error) => {
    console.error(`Uncaught Exception: ${error.stack}`);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason: unknown) => {
    console.error(`Unhandled Rejection: ${reason}`);
  });

  return new Promise((resolve) => {
    app.listen(PORT, () => {
      console.log(`Shiprocket MCP HTTP server running on http://localhost:${PORT}`);
      resolve();
    });
  });
}

// main.ts loads this module to start the server. Tests import createHttpApp
// only, so the server is not started under Vitest.
if (!process.env.VITEST) {
  (async () => {
    try {
      await startHttpServer();
    } catch (err) {
      if (err instanceof Error) {
        console.error({ success: false, error: err.message });
      }
      process.exit(1);
    }
  })();
}
