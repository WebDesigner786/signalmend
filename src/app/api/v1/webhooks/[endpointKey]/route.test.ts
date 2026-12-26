import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeRedis } from "../../../../../test/fake-redis";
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
});
