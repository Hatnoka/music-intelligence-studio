import { ForbiddenException } from '@nestjs/common';
import { ProjectMemberRole, WorkspaceMemberRole } from '@prisma/client';

export const ALLOWED_PROJECT_TYPES = [
  'PIANO_TRANSCRIPTION',
  'PIANO_ARRANGEMENT',
  'MUSIC_COMPOSITION',
  'MUSIC_ANALYSIS',
  'GENERAL',
] as const;

export type ProjectTypeCode = (typeof ALLOWED_PROJECT_TYPES)[number];

export type ProjectPermission =
  | 'project.create'
  | 'project.read'
  | 'project.update'
  | 'project.archive'
  | 'project.restore'
  | 'project.delete'
  | 'project.manage_members'
  | 'project.transfer_ownership';

const WORKSPACE_CEILING_PERMISSIONS: Record<WorkspaceMemberRole, ReadonlySet<ProjectPermission>> = {
  OWNER: new Set<ProjectPermission>([
    'project.create',
    'project.read',
    'project.update',
    'project.archive',
    'project.restore',
    'project.delete',
    'project.manage_members',
    'project.transfer_ownership',
  ]),
  ADMIN: new Set<ProjectPermission>([
    'project.create',
    'project.read',
    'project.update',
    'project.archive',
    'project.restore',
    'project.delete',
    'project.manage_members',
    'project.transfer_ownership',
  ]),
  EDITOR: new Set<ProjectPermission>([
    'project.create',
    'project.read',
    'project.update',
    'project.archive',
    'project.restore',
    'project.delete',
    'project.manage_members',
    'project.transfer_ownership',
  ]),
  MEMBER: new Set<ProjectPermission>(['project.read', 'project.update']),
  VIEWER: new Set<ProjectPermission>(['project.read']),
};

/**
 * Computes effective project permissions as the intersection of the user's
 * Workspace Role ceiling and their Project-level membership role.
 *
 * Guarantees:
 * - Workspace OWNER/ADMIN can manage projects in their workspace.
 * - Workspace EDITOR/MEMBER do NOT automatically get edit rights on projects
 *   they are not explicitly assigned to.
 * - A Project Member can NEVER exceed their Workspace Role ceiling (e.g., a
 *   Workspace VIEWER can never edit or manage any project).
 */
export function resolveEffectiveProjectPermissions(
  workspaceRole: WorkspaceMemberRole,
  projectRole: ProjectMemberRole | null,
): ProjectPermission[] {
  const ceiling = WORKSPACE_CEILING_PERMISSIONS[workspaceRole];
  const granted = new Set<ProjectPermission>();

  if (workspaceRole === WorkspaceMemberRole.OWNER) {
    for (const p of ceiling) granted.add(p);
    return [...granted];
  }

  if (workspaceRole === WorkspaceMemberRole.ADMIN) {
    granted.add('project.create');
    granted.add('project.read');
    granted.add('project.update');
    granted.add('project.archive');
    granted.add('project.restore');
    granted.add('project.delete');
    granted.add('project.manage_members');
    if (projectRole === ProjectMemberRole.OWNER) {
      granted.add('project.transfer_ownership');
    }
    return [...granted];
  }

  // Non-admin workspace roles: base read access; edit/manage requires explicit Project membership
  if (workspaceRole === WorkspaceMemberRole.EDITOR) {
    granted.add('project.create');
  }
  granted.add('project.read');

  if (projectRole === ProjectMemberRole.OWNER) {
    for (const p of ceiling) granted.add(p);
  } else if (projectRole === ProjectMemberRole.EDITOR) {
    if (ceiling.has('project.update')) granted.add('project.update');
  }

  return [...granted];
}

export function assertProjectPermission(
  workspaceRole: WorkspaceMemberRole,
  projectRole: ProjectMemberRole | null,
  required: ProjectPermission,
): void {
  const effective = resolveEffectiveProjectPermissions(workspaceRole, projectRole);
  if (!effective.includes(required)) {
    throw new ForbiddenException({
      errorCode: 'INSUFFICIENT_PROJECT_PERMISSION',
      message: `Missing required project permission: ${required}`,
    });
  }
}

export function canCreateProjectInWorkspace(workspaceRole: WorkspaceMemberRole): boolean {
  return WORKSPACE_CEILING_PERMISSIONS[workspaceRole].has('project.create');
}

/**
 * Ensures a user's assigned Project role never exceeds their Workspace Role ceiling.
 */
export function assertProjectRoleWithinWorkspaceCeiling(
  targetWorkspaceRole: WorkspaceMemberRole,
  assignedProjectRole: ProjectMemberRole,
): void {
  if (
    targetWorkspaceRole === WorkspaceMemberRole.VIEWER &&
    assignedProjectRole !== ProjectMemberRole.VIEWER
  ) {
    throw new ForbiddenException({
      errorCode: 'PROJECT_ROLE_EXCEEDS_WORKSPACE_CEILING',
      message: 'A Workspace VIEWER can only be assigned the Project VIEWER role.',
    });
  }

  if (
    targetWorkspaceRole === WorkspaceMemberRole.MEMBER &&
    assignedProjectRole === ProjectMemberRole.OWNER
  ) {
    throw new ForbiddenException({
      errorCode: 'PROJECT_ROLE_EXCEEDS_WORKSPACE_CEILING',
      message: 'A Workspace MEMBER cannot be assigned the Project OWNER role.',
    });
  }
}
