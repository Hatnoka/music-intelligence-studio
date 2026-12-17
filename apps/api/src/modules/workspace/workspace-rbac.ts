import { ForbiddenException } from '@nestjs/common';
import { WorkspaceMemberRole } from '@prisma/client';

export type WorkspacePermission =
  | 'workspace.read'
  | 'workspace.update'
  | 'workspace.archive'
  | 'workspace.restore'
  | 'workspace.transfer_ownership'
  | 'workspace.members.read'
  | 'workspace.members.manage'
  | 'workspace.invitations.read'
  | 'workspace.invitations.manage';

const ROLE_PERMISSIONS: Record<WorkspaceMemberRole, ReadonlySet<WorkspacePermission>> = {
  OWNER: new Set<WorkspacePermission>([
    'workspace.read',
    'workspace.update',
    'workspace.archive',
    'workspace.restore',
    'workspace.transfer_ownership',
    'workspace.members.read',
    'workspace.members.manage',
    'workspace.invitations.read',
    'workspace.invitations.manage',
  ]),
  ADMIN: new Set<WorkspacePermission>([
    'workspace.read',
    'workspace.update',
    'workspace.members.read',
    'workspace.members.manage',
    'workspace.invitations.read',
    'workspace.invitations.manage',
  ]),
  EDITOR: new Set<WorkspacePermission>(['workspace.read', 'workspace.members.read']),
  MEMBER: new Set<WorkspacePermission>(['workspace.read', 'workspace.members.read']),
  VIEWER: new Set<WorkspacePermission>(['workspace.read', 'workspace.members.read']),
};

const ROLE_RANK: Record<WorkspaceMemberRole, number> = {
  OWNER: 5,
  ADMIN: 4,
  EDITOR: 3,
  MEMBER: 2,
  VIEWER: 1,
};

export function rolesWithPermission(permission: WorkspacePermission): WorkspaceMemberRole[] {
  return (Object.keys(ROLE_PERMISSIONS) as WorkspaceMemberRole[]).filter((role) =>
    ROLE_PERMISSIONS[role].has(permission),
  );
}

export function getPermissionsForRole(role: WorkspaceMemberRole): WorkspacePermission[] {
  return [...ROLE_PERMISSIONS[role]];
}

/**
 * Enforces strict role hierarchy so ADMIN can never assign OWNER or escalate
 * above their own authority, and can never modify/remove an OWNER or peer ADMIN.
 */
export function assertCanAssignRole(
  actorRole: WorkspaceMemberRole,
  targetRole: WorkspaceMemberRole,
): void {
  if (targetRole === WorkspaceMemberRole.OWNER) {
    throw new ForbiddenException({
      errorCode: 'OWNER_ROLE_RESTRICTED',
      message: 'OWNER role can only be granted via atomic ownership transfer.',
    });
  }

  if (ROLE_RANK[targetRole] >= ROLE_RANK[actorRole]) {
    throw new ForbiddenException({
      errorCode: 'ROLE_ESCALATION_DENIED',
      message: `Role ${actorRole} cannot assign role ${targetRole}.`,
    });
  }
}

export function assertCanManageTargetMember(
  actorRole: WorkspaceMemberRole,
  targetCurrentRole: WorkspaceMemberRole,
): void {
  if (targetCurrentRole === WorkspaceMemberRole.OWNER) {
    throw new ForbiddenException({
      errorCode: 'OWNER_PROTECTED',
      message: 'Workspace OWNER cannot be modified or removed by another member.',
    });
  }

  if (ROLE_RANK[targetCurrentRole] >= ROLE_RANK[actorRole]) {
    throw new ForbiddenException({
      errorCode: 'INSUFFICIENT_ROLE_HIERARCHY',
      message: `Role ${actorRole} cannot manage a member with role ${targetCurrentRole}.`,
    });
  }
}
