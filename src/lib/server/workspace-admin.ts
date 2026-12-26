import { NextResponse } from "next/server";

import { prisma } from "../../utils/prisma";

/**
 * For routes that change a workspace. Returns a 403 response unless the user
 * owns the workspace or is one of its admins, otherwise null.
 */
export async function requireWorkspaceAdmin(
  userId: string,
  workspaceId: string,
): Promise<NextResponse | null> {
  const workspace = await prisma.workspace.findFirst({
    where: {
      id: workspaceId,
      OR: [
        { ownerId: userId },
        { members: { some: { userId, role: { in: ["owner", "admin"] } } } },
      ],
    },
    select: { id: true },
  });
  return workspace
    ? null
    : NextResponse.json(
        { error: "Workspace owner or administrator access is required." },
        { status: 403 },
      );
}
