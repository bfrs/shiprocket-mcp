import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpApp } from "./http";
import { issueTokens, rotateTokens } from "@/oauth/store";
import { connectionsBySessionId } from "@/mcp/connections";

const MCP_ACCEPT = "application/json, text/event-stream";
const seller = (n: number) => ({ clientId: `sr_client_${n}`, shiprocketToken: `seller-${n}.jwt`, scope: "seller:read" });

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const toolsList = { jsonrpc: "2.0", id: 2, method: "tools/list" };

async function openSession(app: ReturnType<typeof createHttpApp>, token: string): Promise<string> {
  const res = await request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", MCP_ACCEPT)
    .send(initialize);
  expect(res.status).toBe(200);
  const sessionId = res.headers["mcp-session-id"];
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

const call = (app: ReturnType<typeof createHttpApp>, sessionId: string, token?: string) => {
  const req = request(app)
    .post("/mcp")
    .set("Accept", MCP_ACCEPT)
    .set("mcp-session-id", sessionId)
    .set("mcp-protocol-version", "2025-03-26");
  return (token ? req.set("Authorization", `Bearer ${token}`) : req).send(toolsList);
};

describe("OAuth rate limiting", () => {
  it.each(["/oauth/authorize", "/authorize", "/token", "/register", "/consent", "/revoke"])(
    "throttles %s, including the bare aliases",
    async (path) => {
      const app = createHttpApp();
      let last = 0;
      for (let i = 0; i < 21; i++) {
        last = (await request(app).post(path).type("form").send({})).status;
      }
      expect(last).toBe(429);
    }
  );
});

describe("MCP session ownership", () => {
  beforeEach(() => {
    for (const id of Object.keys(connectionsBySessionId)) delete connectionsBySessionId[id];
  });

  it("serves the session to the token that opened it", async () => {
    const app = createHttpApp();
    const { accessToken } = await issueTokens(seller(1));
    const sessionId = await openSession(app, accessToken);
    expect((await call(app, sessionId, accessToken)).status).toBe(200);
  });

  it("refuses another seller's valid token on the session, and keeps the victim's credentials", async () => {
    const app = createHttpApp();
    const victim = await issueTokens(seller(1));
    const attacker = await issueTokens(seller(2));
    const sessionId = await openSession(app, victim.accessToken);

    expect((await call(app, sessionId, attacker.accessToken)).status).toBe(404);

    const sse = await request(app)
      .get("/mcp")
      .set("Authorization", `Bearer ${attacker.accessToken}`)
      .set("mcp-session-id", sessionId);
    expect(sse.status).toBe(404);

    const conn = connectionsBySessionId[sessionId];
    expect(conn.accessToken).toBe(victim.accessToken);
    expect(conn.sellerToken).toBe("seller-1.jwt");
    expect((await call(app, sessionId, victim.accessToken)).status).toBe(200);
  });

  it("keeps the session working after the owner refreshes their token", async () => {
    const app = createHttpApp();
    const first = await issueTokens(seller(1));
    const sessionId = await openSession(app, first.accessToken);
    const rotated = await rotateTokens(first.refreshToken);

    expect((await call(app, sessionId, rotated!.accessToken)).status).toBe(200);
    expect(connectionsBySessionId[sessionId].accessToken).toBe(rotated!.accessToken);
  });

  it("DELETE /mcp needs the owner's token", async () => {
    const app = createHttpApp();
    const owner = await issueTokens(seller(1));
    const other = await issueTokens(seller(2));
    const sessionId = await openSession(app, owner.accessToken);

    const anonymous = await request(app).delete("/mcp").set("mcp-session-id", sessionId);
    expect(anonymous.status).toBe(401);

    const foreign = await request(app)
      .delete("/mcp")
      .set("Authorization", `Bearer ${other.accessToken}`)
      .set("mcp-session-id", sessionId);
    expect(foreign.status).toBe(404);
    expect(connectionsBySessionId[sessionId]).toBeDefined();

    const own = await request(app)
      .delete("/mcp")
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("mcp-session-id", sessionId);
    expect(own.status).toBe(200);
    expect(connectionsBySessionId[sessionId]).toBeUndefined();
  });
});

describe("CORS origin allow-list", () => {
  const LISTED = "https://app.example.com";
  const ALLOW_ORIGIN = "access-control-allow-origin";

  afterEach(() => vi.unstubAllEnvs());

  const appAllowing = (origins: string) => {
    vi.stubEnv("CORS_ALLOWED_ORIGINS", origins);
    return createHttpApp();
  };

  it("echoes a listed origin, never a wildcard or credentials", async () => {
    const app = appAllowing(`https://other.example.com, ${LISTED}`);
    const res = await request(app).get("/health-check").set("Origin", LISTED);
    expect(res.headers[ALLOW_ORIGIN]).toBe(LISTED);
    expect(res.headers["access-control-expose-headers"]).toContain("mcp-session-id");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(res.headers.vary).toContain("Origin");
  });

  it.each([
    "https://evil.example",
    "https://app.example.com.evil.example",
    "http://app.example.com",
    "https://app.example.com:8443",
    "null",
  ])("sends no CORS headers to unlisted origin %s", async (origin) => {
    const res = await request(appAllowing(LISTED)).get("/health-check").set("Origin", origin);
    expect(res.status).toBe(200);
    expect(res.headers[ALLOW_ORIGIN]).toBeUndefined();
    expect(res.headers.vary).toContain("Origin");
  });

  it.each(["", "*"])("allows no origin when the list is %j", async (origins) => {
    const res = await request(appAllowing(origins)).get("/health-check").set("Origin", LISTED);
    expect(res.headers[ALLOW_ORIGIN]).toBeUndefined();
  });

  it("serves clients that send no Origin", async () => {
    const res = await request(appAllowing(LISTED)).get("/health-check");
    expect(res.status).toBe(200);
    expect(res.headers[ALLOW_ORIGIN]).toBeUndefined();
  });

  it("answers preflight with permissions only for a listed origin", async () => {
    const app = appAllowing(LISTED);
    const preflight = (origin: string) =>
      request(app).options("/mcp").set("Origin", origin).set("Access-Control-Request-Method", "POST");

    const listed = await preflight(LISTED);
    expect(listed.status).toBe(204);
    expect(listed.headers[ALLOW_ORIGIN]).toBe(LISTED);
    expect(listed.headers["access-control-allow-methods"]).toContain("POST");
    expect(listed.headers["access-control-allow-headers"]).toContain("Authorization");

    const unlisted = await preflight("https://evil.example");
    expect(unlisted.status).toBe(204);
    expect(unlisted.headers[ALLOW_ORIGIN]).toBeUndefined();
    expect(unlisted.headers["access-control-allow-methods"]).toBeUndefined();
  });
});
