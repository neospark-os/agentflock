import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Plan §3.7's `coordinator.rubric: default` names a rubric; this is the
// one place its actual content is resolved from disk, by convention
// (`.agentflock/rubrics/<name>.md` in the group's own repo -- the plan
// never pinned down a more elaborate schema than a named string, so a
// plain markdown/text file is the simplest thing that lets the content
// genuinely vary and be hashed). Missing on purpose is NOT an error --
// a group can legitimately run with no rubric file at all -- but it is
// still a distinct, honestly-labelled content string (never silently
// treated the same as "rubric: default" with real guidance behind it),
// so its hash still changes if a rubric file is later added or removed.
export function loadRubricContent(repoRoot: string, rubricName: string): string {
  const path = join(repoRoot, '.agentflock', 'rubrics', `${rubricName}.md`);
  if (existsSync(path)) return readFileSync(path, 'utf8');
  return `(no rubric file found at .agentflock/rubrics/${rubricName}.md)`;
}

export function hashRubricContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
