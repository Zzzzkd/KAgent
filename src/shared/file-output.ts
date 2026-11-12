/** A model may propose bytes and a basename, never a destination path. */
export interface FileOutputInput {
  basename: string;
  content: string;
  description: string;
}

export type FileOutputState =
  | 'awaiting_location' | 'selecting' | 'collision' | 'preparing' | 'awaiting_approval' | 'saving'
  | 'applied' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown';

/** Renderer-only view. Destination and old content must not enter model tool results. */
export interface FileOutputView {
  pendingOutputId: string;
  /** The stable receipt identity equals pendingOutputId for an output operation. */
  outputRecordId: string;
  sessionId: string;
  runId: string | null;
  version: string;
  state: FileOutputState;
  basename: string;
  description: string;
  content: string | null;
  displayTarget?: string;
  operation?: 'create' | 'modify';
  before?: string | null;
  targetId?: string;
  guidance?: string;
  canRestore: boolean;
}

export interface FileOutputActionInput {
  sessionId: string;
  pendingOutputId: string;
  version: string;
  action: 'desktop' | 'choose' | 'overwrite' | 'approve' | 'reject' | 'cancel';
}

/** History commands resolve the stored exact target in the main process. */
export interface FileOutputRecordInput {
  sessionId: string;
  outputRecordId: string;
}
