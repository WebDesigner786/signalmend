import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SlackApiError } from "../../integrations/slack";
import { createFakeRedis } from "../../test/fake-redis";
import type { JsonValue } from "../../utils/redis";
import { IncidentLockBusyError, processWebhookInline } from "./webhook-processor";

const mocks = vi.hoisted(() => ({
  findRules: vi.fn(),
  findIncident: vi.fn(),
  createIncident: vi.fn(),
  updateIncident: vi.fn(),
  createAuditLog: vi.fn(),
  findAuditLog: vi.fn(),
  findIntegrations: vi.fn(),
  sendAlert: vi.fn(),
  redis: undefined as unknown,
}));

vi.mock("../../utils/prisma", () => {
  const prisma = {
    incidentRule: { findMany: mocks.findRules },
    incident: {
      findFirst: mocks.findIncident,
      create: mocks.createIncident,
      update: mocks.updateIncident,
    },
    auditLog: { create: mocks.createAuditLog, findFirst: mocks.findAuditLog },
    integration: { findMany: mocks.findIntegrations },
    // Supports both forms: a list of queries and an interactive callback.
    $transaction: async (work: unknown) =>
      typeof work === "function" ? work(prisma) : Promise.all(work as unknown[]),
  };
  return { prisma };
});
vi.mock("../../utils/redis", () => ({
  getRedisClient: () => mocks.redis,
}));
vi.mock("../../integrations/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../integrations/slack")>()),
  sendIncidentAlert: mocks.sendAlert,
}));

const INCIDENT = { id: "incident-1" };
const ALWAYS = { path: "status", operator: "exists" };

let redis: ReturnType<typeof createFakeRedis>;

function rule(id: string, conditions: unknown) {
  return { id, name: id, conditions, actions: {}, severity: null };
}

function run(payload: JsonValue) {
  return processWebhookInline({
    eventId: "event-1",
    endpointId: "endpoint-1",
    endpointKey: "key-1",
    endpointName: "Build alerts",
    workspaceId: "workspace-1",
    receivedAt: "2026-01-15T10:00:00.000Z",
    rawBody: "",
    payload,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  redis = createFakeRedis();
  mocks.redis = redis;
  mocks.findRules.mockResolvedValue([rule("rule-1", { all: [ALWAYS] })]);
  mocks.findIncident.mockResolvedValue(null);
  mocks.createIncident.mockResolvedValue(INCIDENT);
  mocks.findIntegrations.mockResolvedValue([]);
});

describe("rule matching", () => {
  const both = {
    all: [{ path: "env", operator: "eq", value: "prod" }],
    any: [{ path: "level", operator: "eq", value: "error" }],
  };

  it("needs both groups to hold when a rule has all and any", async () => {
    mocks.findRules.mockResolvedValue([rule("rule-1", both)]);

    await run({ env: "prod", level: "debug" });

    expect(mocks.createIncident).not.toHaveBeenCalled();
  });

  it("matches when both all and any hold", async () => {
    mocks.findRules.mockResolvedValue([rule("rule-1", both)]);

    await run({ env: "prod", level: "error" });

    expect(mocks.createIncident).toHaveBeenCalledTimes(1);
  });

  it("uses the first matching rule in priority order", async () => {
    mocks.findRules.mockResolvedValue([
      rule("skipped", { all: [{ path: "missing", operator: "exists" }] }),
      rule("first", { all: [ALWAYS] }),
      rule("second", { all: [ALWAYS] }),
    ]);

    await run({ status: "down" });

    expect(mocks.findRules).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ priority: "asc" }, { createdAt: "asc" }] }),
    );
    expect(mocks.createIncident).toHaveBeenCalledTimes(1);
    expect(mocks.createIncident).toHaveBeenCalledWith({
      data: expect.objectContaining({ incidentRuleId: "first" }),
    });
  });

  it.each(["constructor", "__proto__", "status.constructor"])(
    "does not find inherited properties at %s",
    async (path) => {
      mocks.findRules.mockResolvedValue([rule("rule-1", { all: [{ path, operator: "exists" }] })]);

      await run({ status: {} });

      expect(mocks.createIncident).not.toHaveBeenCalled();
    },
  );
});

describe("duplicate incidents", () => {
  it("creates one incident and counts the repeat", async () => {
    await run({ status: "down" });
    mocks.findIncident.mockResolvedValue(INCIDENT);

    await run({ status: "down" });

    expect(mocks.createIncident).toHaveBeenCalledTimes(1);
    expect(mocks.updateIncident).toHaveBeenCalledTimes(1);
  });

  it("fails when another request holds the lock and no incident exists yet", async () => {
    vi.spyOn(redis, "set").mockResolvedValueOnce(null);

    await expect(run({ status: "down" })).rejects.toBeInstanceOf(IncidentLockBusyError);
    expect(mocks.createIncident).not.toHaveBeenCalled();
  });

  it("counts a duplicate found through the unique constraint", async () => {
    // Nothing exists at the three early checks, then the insert collides.
    mocks.findIncident
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(INCIDENT);
    mocks.createIncident.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );

    await run({ status: "down" });

    expect(mocks.updateIncident).toHaveBeenCalledWith({
      where: { id: "incident-1" },
      data: {
        duplicateCount: { increment: 1 },
        lastSeenAt: new Date("2026-01-15T10:00:00.000Z"),
      },
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "duplicate_incident_suppressed" }),
    });
  });
});

describe("Slack dispatch", () => {
  const INTEGRATION = { id: "integration-1" };
  const REFERENCE = { channelId: "C1", messageTimestamp: "1.1" };

  it("posts one alert when two events for an incident overlap", async () => {
    mocks.findIncident.mockResolvedValue(INCIDENT);
    mocks.findIntegrations.mockResolvedValue([INTEGRATION]);
    mocks.sendAlert.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(REFERENCE), 10)),
    );

    const results = await Promise.allSettled([run({ status: "down" }), run({ status: "down" })]);

    // The second request cannot know yet whether the alert arrives, so it has to retry.
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    expect(redis.store.size).toBe(0);
  });

  it("reports no success when the overlapping Slack send fails", async () => {
    mocks.findIncident.mockResolvedValue(INCIDENT);
    mocks.findIntegrations.mockResolvedValue([INTEGRATION]);
    mocks.sendAlert.mockImplementation(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new SlackApiError("rate limited", true)), 10),
        ),
    );

    const results = await Promise.allSettled([run({ status: "down" }), run({ status: "down" })]);

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(redis.store.size).toBe(0);
  });

  it("throws a retryable Slack error so the sender retries", async () => {
    mocks.findIntegrations.mockResolvedValue([INTEGRATION]);
    mocks.sendAlert.mockRejectedValue(new SlackApiError("rate limited", true));

    await expect(run({ status: "down" })).rejects.toThrow("rate limited");
    expect([...redis.store.keys()]).toEqual([]);
  });

  it("records a non-retryable Slack error and succeeds", async () => {
    mocks.findIntegrations.mockResolvedValue([INTEGRATION]);
    mocks.sendAlert.mockRejectedValue(new SlackApiError("channel_not_found", false));

    await expect(run({ status: "down" })).resolves.toBeUndefined();
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "integration_dispatch_failed" }),
    });
  });
});
