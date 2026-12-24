import type { Config } from '../config.js';
import { referenceRel } from '../conformance/reference.js';
import { hashFile } from '../lock/hash.js';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { linkedRules, linkRel, loadLink, readLinkText } from './link.js';

const casesRel = (id: string): string => `.lemmata/conformance/${id}.cases.json`;
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

export type LinkPlan = {
  /** Why nothing may be locked; --allow-changes cannot approve these. */
  problems: string[];
  writes: { rel: string; text: string }[];
  /** Links added or changed, for the reader to approve. */
  approvals: string[];
};

/**
 * What locking does to links. drafts: rules whose drafted link is accepted; alsoDrafted: whether the same accept brings
 * a rule's cases or reference; lockFiles: hashes of the prior lock; refusal: why a rule cannot have a link, or null
 * (unknown, superseded, another suite). Only a new or edited link is checked: one whose code has changed since is
 * verify's to report, and must not keep anybody from locking something else.
 */
export async function planLinks(
  root: string,
  config: Config,
  drafts: string[],
  alsoDrafted: (id: string, what: 'cases' | 'reference') => boolean,
  lockFiles: Readonly<Record<string, string>>,
  refusal: (id: string) => string | null,
): Promise<LinkPlan> {
  const plan: LinkPlan = { problems: [], writes: [], approvals: [] };
  const locked = await linkedRules(root, 'locked');
  for (const id of [...new Set([...drafts, ...locked])].sort()) {
    const drafted = drafts.includes(id);
    const rel = linkRel(id, 'locked');
    const edited = !drafted && lockFiles[rel] !== (await hashFile(path.join(root, rel)));
    if (!drafted && !edited) continue;
    const at = linkRel(id, drafted ? 'draft' : 'locked');
    const why = refusal(id);
    if (why !== null) {
      if (drafted) plan.problems.push(`${at}: ${why}`);
      continue;
    }
    if (!alsoDrafted(id, 'cases') && !(await exists(path.join(root, casesRel(id))))) {
      plan.problems.push(`${at}: ${id} has no case set; draft one with \`lemmata proof draft --rule ${id}\``);
      continue;
    }
    if (!alsoDrafted(id, 'reference') && !(await exists(path.join(root, referenceRel(id, 'locked'))))) {
      plan.problems.push(`${at}: ${id} has a link but no reference function to compare with; draft one with \`lemmata proof draft --rule ${id}\``);
      continue;
    }
    const read = await loadLink(root, id, drafted ? 'draft' : 'locked', config);
    if (read && 'problems' in read && read.link.length > 0) {
      plan.problems.push(...read.link);
      continue;
    }
    const text = (await readLinkText(root, id, drafted ? 'draft' : 'locked'))!;
    const before = await readLinkText(root, id, 'locked');
    if (!drafted || text === before) continue;
    plan.writes.push({ rel, text });
    plan.approvals.push(`proof: ${id} link ${before === null ? 'added' : 'changed'}`);
  }
  // With its link gone nothing uses the cases of a rule without sites, and nobody would notice.
  for (const rel of Object.keys(lockFiles)) {
    const id = /^\.lemmata\/conformance\/(.+)\.link\.ts$/.exec(rel)?.[1];
    if (id === undefined || drafts.includes(id) || locked.includes(id) || refusal(id) !== null || config.conformance?.rules[id]?.length) continue;
    const left: string[] = [];
    for (const f of [casesRel(id), referenceRel(id, 'locked')]) if (await exists(path.join(root, f))) left.push(f);
    if (left.length > 0) plan.problems.push(`${id} has no link any more and no sites, so nothing uses ${left.join(' and ')}; remove ${left.length === 1 ? 'it' : 'them'} too, or put the link back`);
  }
  return plan;
}
