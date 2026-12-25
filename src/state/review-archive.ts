import { copyFileSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { runArtifactPath, runDirectory } from "./paths";
import { REVIEW_ARTIFACTS, type ReviewRole } from "./reviews";

export interface ArchivedReviewArtifact {
  readonly role: ReviewRole;
  readonly artifact: string;
  readonly archive_path: string;
  readonly generation: number;
}

export interface ReviewArchiveError {
  readonly role: ReviewRole;
  readonly artifact: string;
  readonly message: string;
}

export interface ArchiveReviewArtifactsInput {
  readonly rootDir: string;
  readonly runId: string;
  readonly roles: readonly ReviewRole[];
  readonly oldGeneration: number;
}

export interface ArchiveReviewArtifactsResult {
  readonly archived: readonly ArchivedReviewArtifact[];
  readonly errors: readonly ReviewArchiveError[];
}

/**
 * Best-effort copy of superseded review artifacts into `<run>/archive/`.
 * Originals stay in place so the freshness gate can reject them until the
 * reviewer overwrites the regular artifact path. Non-regular entries (for
 * example directories or symlinks) are left untouched.
 */
export function archiveReviewArtifacts(input: ArchiveReviewArtifactsInput): ArchiveReviewArtifactsResult {
  if (input.oldGeneration < 1) return { archived: [], errors: [] };
  const archiveDir = path.join(runDirectory(input.rootDir, input.runId), "archive");
  const archived: ArchivedReviewArtifact[] = [];
  const errors: ReviewArchiveError[] = [];

  for (const role of [...new Set(input.roles)]) {
    const artifact = REVIEW_ARTIFACTS[role];
    const source = runArtifactPath(input.rootDir, input.runId, artifact);
    try {
      if (!lstatSync(source).isFile()) continue;
    } catch (error) {
      if (isNotFound(error)) continue;
      errors.push({ role, artifact, message: errorMessage(error) });
      continue;
    }

    const stem = path.basename(artifact, ".md");
    const destination = path.join(archiveDir, `${stem}.g${input.oldGeneration}.md`);
    try {
      mkdirSync(archiveDir, { recursive: true });
      copyFileSync(source, destination);
      archived.push({ role, artifact, archive_path: destination, generation: input.oldGeneration });
    } catch (error) {
      errors.push({ role, artifact, message: errorMessage(error) });
    }
  }

  return { archived, errors };
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
