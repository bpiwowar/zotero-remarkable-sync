// Ink merged in Zotero from pulled strokes (issue #15).
//
// Handwriting pulled as several ink annotations (fragments) can be merged in
// Zotero into one annotation holding exactly their paths, with the fragments
// deleted. Pushing that annotation would redraw it as a uniform fineliner and
// erase the original strokes. Instead, the push recognises it — each of its
// paths is the path of a device stroke of a deleted pulled annotation — and
// adopts it as pulled: the device keeps its strokes, and the annotation takes
// them over (its source, marked `merged`, so the pull keeps it by its strokes
// rather than rebuilding the fragments).

/** A device stroke that a merged annotation may take over. */
export interface CandidateStroke {
  /** scene item id ("part1,part2") */
  id: string;
  /** its path in PDF points, as the pull builds it */
  path: number[];
  /** its colour, as the pull maps it (Zotero hex) */
  color: string;
}

/** Largest difference, in PDF points, for two coordinates to be the same. */
const TOLERANCE = 0.05;

function samePath(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!(Math.abs(a[i] - b[i]) <= TOLERANCE)) return false;
  }
  return true;
}

/**
 * The strokes an ink annotation with `paths` and `color` is made of: one
 * distinct candidate per path, of the same colour, or null if any path is not
 * one of the candidates.
 */
export function matchMergedInk(
  paths: number[][],
  color: string,
  candidates: CandidateStroke[],
): string[] | null {
  if (paths.length === 0) return null;
  const used = new Set<string>();
  const ids: string[] = [];
  for (const path of paths) {
    const hit = candidates.find(
      (c) =>
        !used.has(c.id) &&
        c.color.toLowerCase() === color.toLowerCase() &&
        samePath(c.path, path),
    );
    if (!hit) return null;
    used.add(hit.id);
    ids.push(hit.id);
  }
  return ids;
}
