/** Display metadata only. A scope ID is never a standalone permission ticket. */
export interface DirectoryScopeView {
  scopeId: string;
  sessionId: string;
  revision: number;
  kind: 'workspace' | 'user_directory';
  access: 'read' | 'read_write';
  state: 'active' | 'revoked' | 'expired';
  displayRoot: string;
  validity: 'project' | 'application';
  exclusions: string[];
}

/** Main process chooses the path with a native directory picker. */
export interface GrantDirectoryInput {
  sessionId: string;
  access: 'read' | 'read_write';
}

/** Changes can only shrink the named scope at its current revision. */
export interface NarrowDirectoryInput {
  sessionId: string;
  scopeId: string;
  expectedRevision: number;
  action: 'downgrade' | 'revoke';
}
