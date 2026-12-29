/** Client-side validator mirroring `crates/void-pdf-core/src/pdf_ops/range.rs`. */
export function validateSplitRange(input: string, totalPages: number): { valid: boolean; error: string | null; pages: number[] } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { valid: false, error: "Enter page numbers like 1-3, 5", pages: [] };
  }
  if (totalPages <= 0) {
    return { valid: false, error: "Document has no pages", pages: [] };
  }

  const pages: number[] = [];
  for (const raw of trimmed.split(",")) {
    const token = raw.trim();
    if (!token) {
      return { valid: false, error: "Remove empty comma entry", pages: [] };
    }
    const parts = token.split("-");
    if (parts.length > 2) {
      return { valid: false, error: `Invalid range "${token}"`, pages: [] };
    }
    const parseNum = (s: string): number | null => {
      const t = s.trim();
      if (!/^\d+$/.test(t)) return null;
      const n = Number.parseInt(t, 10);
      return Number.isSafeInteger(n) && n >= 1 ? n : null;
    };
    const start = parseNum(parts[0]);
    const end = parts.length === 2 ? parseNum(parts[1]) : start;
    if (start === null || end === null) {
      return { valid: false, error: `Invalid page number in "${token}"`, pages: [] };
    }
    if (start > end) {
      return { valid: false, error: `Range "${token}" starts after it ends`, pages: [] };
    }
    if (end > totalPages) {
      return { valid: false, error: `Page ${end} exceeds ${totalPages}`, pages: [] };
    }
    for (let p = start; p <= end; p += 1) {
      pages.push(p);
    }
  }
  return { valid: pages.length > 0, error: null, pages };
}

/** Moves an item in a merge list up or down without mutating the original array. */
export function moveMergeItem<T>(items: T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) {
    return items;
  }
  const next = items.slice();
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}
