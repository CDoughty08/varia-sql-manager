/** The main window's workspace roots: SQL Workbench (default) and SSIS Studio. */
export const workspaceIds = ['sql', 'ssis'] as const
export type WorkspaceId = typeof workspaceIds[number]
export const defaultWorkspace: WorkspaceId = 'sql'
export const isWorkspaceId = (value: unknown): value is WorkspaceId => value === 'sql' || value === 'ssis'
