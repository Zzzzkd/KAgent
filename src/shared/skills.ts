/** Local skills are text context only. They never grant tools or filesystem access. */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  version: string;
  contentHash: string;
  source: 'builtin' | 'imported';
  fileCount: number;
  totalBytes: number;
}
export interface SkillReference { path: string; content: string }
export interface SkillContent extends SkillSummary { body: string; references: SkillReference[] }
export interface SessionSkillSelection { sessionId: string; skillIds: string[] }
export interface SetSessionSkillInput { sessionId: string; skillId: string; enabled: boolean }
