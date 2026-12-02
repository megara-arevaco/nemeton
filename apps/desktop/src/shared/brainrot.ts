export interface BrainrotAssessment {
  score: 1 | 2 | 3 | 4 | 5 | null;
  mode: string | null;
  summary: string;
}

export type BrainrotResult = BrainrotAssessment | "missing-key" | "invalid-key" | null;
