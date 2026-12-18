import type { CandidateState } from "../../api/client";

export type FilterState = "ALL" | CandidateState;
export type QueueTab = "candidates" | "requests";
export type GovernanceTab = QueueTab | "batches" | "reviews";
