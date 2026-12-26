import { beforeEach, describe, expect, it, vi } from "vitest";

import { PATCH as updateEndpoint } from "../../app/api/v1/webhook-endpoints/[endpointId]/route";
import { POST as rotateSecret } from "../../app/api/v1/webhook-endpoints/[endpointId]/rotate-secret/route";
import { POST as createEndpoint } from "../../app/api/v1/webhook-endpoints/route";
import { POST as createRule } from "../../app/api/v1/incident-rules/route";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const ENDPOINT_ID = "22222222-2222-4222-8222-222222222222";
const ENDPOINT = { id: ENDPOINT_ID, totalReceived: 0n, createdAt: new Date(0) };

const mocks = vi.hoisted(() => ({
  userId: "",
  findWorkspace: vi.fn(),
  write: vi.fn(),
}));

// One workspace: "owner-1" owns it, "admin-1" and "member-1" are member rows.
const MEMBERS: Record<string, string> = { "admin-1": "admin", "member-1": "member" };

function findWorkspaces(where: any) {
  if (where.id && where.id !== WORKSPACE_ID) return [];
  const allowed = where.OR.some((clause: any) => {
    if (clause.ownerId) return clause.ownerId === mocks.userId && mocks.userId === "owner-1";
    const role = MEMBERS[clause.members.some.userId];
    const wanted = clause.members.some.role?.in;
    return role !== undefined && (!wanted || wanted.includes(role));
  });
  return allowed ? [{ id: WORKSPACE_ID, name: "Demo", subscriptionTier: "pro" }] : [];
}

vi.mock("./auth-session", () => ({
  getAuthenticatedUserId: async () => mocks.userId,
}));
vi.mock("../../utils/prisma", () => {
  const inboundWebhook = {
    findFirst: async () => ({ id: ENDPOINT_ID, secretKeyEncrypted: "stored" }),
    findUniqueOrThrow: async () => ENDPOINT,
    count: async () => 0,
    update: mocks.write,
    updateMany: mocks.write,
    create: mocks.write,
  };
  const prisma = {
    workspace: {
      findMany: async ({ where }: any) => findWorkspaces(where),
      findFirst: mocks.findWorkspace,
    },
    inboundWebhook,
    incidentRule: {
      create: async () => {
        await mocks.write();
        return { id: "rule-1" };
      },
    },
    $transaction: async (work: any) => work(prisma),
  };
  return { prisma };
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ENCRYPTION_SECRET", "test-encryption-secret-with-32-bytes-or-more");
  mocks.findWorkspace.mockImplementation(async ({ where }) => findWorkspaces(where)[0] ?? null);
  mocks.write.mockResolvedValue({ ...ENDPOINT, count: 1 });
});

function request(method: string, body: unknown, workspaceId = WORKSPACE_ID) {
  return new Request(`https://signalmend.test/api?workspace_id=${workspaceId}`, {
    method,
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ endpointId: ENDPOINT_ID }) };

const writes = [
  {
    name: "create endpoint",
    ok: 201,
    call: (id?: string) =>
      createEndpoint(
        request("POST", { name: "Build", requireSignature: true, signatureHeader: "x-signature" }, id),
      ),
  },
  {
    name: "update endpoint",
    ok: 200,
    call: (id?: string) => updateEndpoint(request("PATCH", { isActive: false }, id), params),
  },
  {
    name: "rotate secret",
    ok: 200,
    call: (id?: string) => rotateSecret(request("POST", {}, id), params),
  },
  {
    name: "create incident rule",
    ok: 201,
    call: (id?: string) =>
      createRule(
        request(
          "POST",
          { name: "Errors", conditions: { all: [{ path: "a", operator: "exists" }] }, actions: {} },
          id,
        ),
      ),
  },
];

describe.each(writes)("$name", ({ call, ok }) => {
  it("refuses a plain member with 403", async () => {
    mocks.userId = "member-1";

    const response = await call();

    expect(response.status).toBe(403);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(["owner-1", "admin-1"])("allows %s", async (userId) => {
    mocks.userId = userId;

    expect((await call()).status).toBe(ok);
  });

  it("answers 404 for another workspace", async () => {
    mocks.userId = "owner-1";

    const response = await call("33333333-3333-4333-8333-333333333333");

    expect(response.status).toBe(404);
  });
});
