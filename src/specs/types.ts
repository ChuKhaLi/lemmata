export type SpecDoc = {
  /** repo-relative posix path */
  path: string;
  specId: string;
  /** CRLF stripped; index 0 = line 1 */
  lines: string[];
};

export type PlanDoc = {
  path: string;
  specPath: string | null;
  lines: string[];
};

export interface SpecAdapter {
  name: string;
  listSpecs(root: string): Promise<SpecDoc[]>;
  listPlans(root: string): Promise<PlanDoc[]>;
}
