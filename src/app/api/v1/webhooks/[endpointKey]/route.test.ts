import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeRedis } from "../../../../../test/fake-redis";
import { encryptSecret } from "../../../../../utils/crypto";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  findEndpoint: vi.fn(),
  updateEndpoint: vi.fn(),
  createAuditLog: vi.fn(),
  processWebhook: vi.fn(),
  reserveUsage: vi.fn(),
  redis: undefined as unknown,
}));

vi.mock("../../../../../utils/prisma", () => ({
  prisma: {
    inboundWebhook: { findUnique: mocks.findEndpoint, update: mocks.updateEndpoint },
    auditLog: { create: mocks.createAuditLog },
  },
}));
vi.mock("../../../../../utils/redis", () => ({
  getRedisClient: () => mocks.redis,
}));
vi.mock("../../../../../lib/server/tenantRls", () => ({
  withTenantContext: async () => ({ id: "tenant-1" }),
}));
vi.mock("../../../../../lib/server/webhook-processor", () => ({
  processWebhookInline: mocks.processWebhook,
}));
vi.mock("../../../../../middleware/quotaEnforcer", () => ({
  getWebhookCriticality: () => false,
  reserveMonthlyUsage: mocks.reserveUsage,
}));

const ENDPOINT = {
  id: "endpoint-1",
  endpointKey: "key-1",
  name: "Build alerts",
  isActive: true,
  requireSignature: false,
  signatureHeader: "x-signature",
  secretKeyEncrypted: null as string | null,
  workspaceId: "workspace-1",
  workspace: { subscriptionTier: "free", tenantId: "tenant-1" },
};

let redis: ReturnType<typeof createFakeRedis>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("ENCRYPTION_SECRET", "test-encryption-secret-with-32-bytes-or-more");
  redis = createFakeRedis();
  mocks.redis = redis;
  mocks.findEndpoint.mockResolvedValue(ENDPOINT);
  mocks.reserveUsage.mockResolvedValue({ allowed: true });
});

function send(body: string, headers: Record<string, string> = {}) {
  return POST(
    new Request("https://signalmend.test/api/v1/webhooks/key-1", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
    { params: Promise.resolve({ endpointKey: "key-1" }) },
  );
}

describe("webhook route", () => {
  it("accepts a very large array that is still under the body limit", async () => {
    const body = JSON.stringify(new Array(500_001).fill(0));

    const response = await send(body);

    expect(response.status).toBe(200);
  });

  it("answers 409 while the first attempt is still running", async () => {
    let finish = () => {};
    mocks.processWebhook.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    const first = send('{"a":1}');
    await vi.waitFor(() => expect(mocks.processWebhook).toHaveBeenCalled());

    const second = await send('{"a":1}');
    finish();

    expect(second.status).toBe(409);
    expect(second.headers.get("retry-after")).toBe("10");
    expect((await first).status).toBe(200);
  });

  it("answers 202 duplicate once the event has been processed", async () => {
    await send('{"a":1}');

    const response = await send('{"a":1}');

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "duplicate" });
    expect(mocks.processWebhook).toHaveBeenCalledTimes(1);
  });

  it("answers 409 when the lock disappears before it can be read", async () => {
    vi.spyOn(redis, "set").mockResolvedValueOnce(null);

    const response = await send('{"a":1}');

    expect(response.status).toBe(409);
  });

  it("checks quota again on retry after the reservation threw", async () => {
    mocks.reserveUsage.mockRejectedValueOnce(new Error("database is down"));

    const failed = await send('{"a":1}');
    const retried = await send('{"a":1}');

    expect(failed.status).toBe(503);
    expect(retried.status).toBe(200);
    expect(mocks.reserveUsage).toHaveBeenCalledTimes(2);
  });

  it("does not charge a retry twice after the reservation was confirmed", async () => {
    mocks.processWebhook.mockRejectedValueOnce(new Error("Slack is down"));

    const failed = await send('{"a":1}');
    const retried = await send('{"a":1}');

    expect(failed.status).toBe(500);
    expect(retried.status).toBe(200);
    expect(mocks.reserveUsage).toHaveBeenCalledTimes(1);
  });

  it("keeps a confirmed reservation when releasing the lock fails too", async () => {
    mocks.processWebhook.mockImplementationOnce(async () => {
      vi.spyOn(redis, "eval").mockRejectedValueOnce(new Error("Redis is down"));
      throw new Error("Slack is down");
    });

    const failed = await send('{"a":1}');
    const retried = await send('{"a":1}');

    expect(failed.status).toBe(503);
    expect(retried.status).toBe(200);
    expect(mocks.reserveUsage).toHaveBeenCalledTimes(1);
  });

  it("rejects a content type other than JSON", async () => {
    const response = await send('{"a":1}', { "content-type": "text/plain" });

    expect(response.status).toBe(400);
  });

  it("rejects invalid JSON", async () => {
    const response = await send("{not json");

    expect(response.status).toBe(400);
  });

  it.each([
    ["declares", "{}", { "content-length": "1048577" }],
    ["sends", `"${"x".repeat(1_048_576)}"`, {}],
  ])("answers 413 when the sender %s more than 1 MB", async (_name, body, headers) => {
    const response = await send(body, headers as Record<string, string>);

    expect(response.status).toBe(413);
    expect(mocks.findEndpoint).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", null],
    ["inactive", { ...ENDPOINT, isActive: false }],
  ])("answers 404 for an %s endpoint", async (_name, endpoint) => {
    mocks.findEndpoint.mockResolvedValue(endpoint);

    const response = await send('{"a":1}');

    expect(response.status).toBe(404);
  });

  it("answers 429 above the free tier rate limit", async () => {
    redis.store.set("webhook:rate:workspace-1", "30");

    const response = await send('{"a":1}');

    expect(response.status).toBe(429);
    expect(mocks.processWebhook).not.toHaveBeenCalled();
  });

  it("releases both locks when the quota is used up", async () => {
    mocks.reserveUsage.mockResolvedValue({ allowed: false, denial: "monthly_quota" });

    const response = await send('{"a":1}');

    expect(response.status).toBe(429);
    expect([...redis.store.keys()]).toEqual(["webhook:rate:workspace-1"]);
  });

  it("releases the processing lock and answers 500 when processing fails", async () => {
    mocks.processWebhook.mockRejectedValue(new Error("Slack is down"));

    const response = await send('{"a":1}');

    expect(response.status).toBe(500);
    expect([...redis.store.keys()].filter((key) => key.includes("idempotency"))).toEqual([]);
  });

  it("processes an event and marks it as processed", async () => {
    const response = await send('{"a":1}');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "processed" });
    expect(mocks.processWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-1", payload: { a: 1 } }),
    );
    expect([...redis.store.values()]).toContain("processed");
  });
});

describe("webhook route with a required signature", () => {
  const SECRET = "endpoint-signing-secret";
  const BODY = '{"a":1}';
  const signature = createHmac("sha256", SECRET).update(BODY).digest("hex");

  beforeEach(() => {
    mocks.findEndpoint.mockResolvedValue({
      ...ENDPOINT,
      requireSignature: true,
      secretKeyEncrypted: encryptSecret(SECRET),
    });
  });

  it.each([
    ["no", {}],
    ["a wrong", { "x-signature": "0".repeat(64) }],
  ])("answers 401 for %s signature and records it", async (_name, headers) => {
    const response = await send(BODY, headers as Record<string, string>);

    expect(response.status).toBe(401);
    expect(mocks.processWebhook).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "security_rejection" }),
    });
  });

  it.each([signature, `sha256=${signature}`])("accepts %s", async (value) => {
    const response = await send(BODY, { "x-signature": value });

    expect(response.status).toBe(200);
  });
});
