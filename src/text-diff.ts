export type ConflictDiffLineType = "same" | "removed" | "added";

export interface ConflictDiffLine {
  type: ConflictDiffLineType;
  text: string;
  lineNumber: number;
  /** Inline changed UTF-16 range within a replaced line. */
  changeStart?: number;
  changeEnd?: number;
}

export interface MarkdownConflictDiff {
  obsidianLines: ConflictDiffLine[];
  ankiLines: ConflictDiffLine[];
  addedLines: number;
  removedLines: number;
}

interface DiffOperation {
  type: ConflictDiffLineType;
  text: string;
  beforeLine: number | null;
  afterLine: number | null;
}

function sameOperation(text: string, beforeLine: number, afterLine: number): DiffOperation {
  return { type: "same", text, beforeLine, afterLine };
}

/** LCS is precise for normal cards; very large edits use a bounded fallback. */
function lineOperations(before: string[], after: string[]): DiffOperation[] {
  const maxMatrixCells = 250_000;
  if (before.length * after.length > maxMatrixCells) {
    let prefix = 0;
    while (
      prefix < before.length &&
      prefix < after.length &&
      before[prefix] === after[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < before.length - prefix &&
      suffix < after.length - prefix &&
      before[before.length - suffix - 1] === after[after.length - suffix - 1]
    ) {
      suffix += 1;
    }
    const operations: DiffOperation[] = [];
    for (let index = 0; index < prefix; index += 1) {
      operations.push(sameOperation(before[index] as string, index + 1, index + 1));
    }
    for (let index = prefix; index < before.length - suffix; index += 1) {
      operations.push({ type: "removed", text: before[index] as string, beforeLine: index + 1, afterLine: null });
    }
    for (let index = prefix; index < after.length - suffix; index += 1) {
      operations.push({ type: "added", text: after[index] as string, beforeLine: null, afterLine: index + 1 });
    }
    for (let index = 0; index < suffix; index += 1) {
      const beforeIndex = before.length - suffix + index;
      const afterIndex = after.length - suffix + index;
      operations.push(sameOperation(
        before[beforeIndex] as string,
        beforeIndex + 1,
        afterIndex + 1
      ));
    }
    return operations;
  }

  const rows = Array.from(
    { length: before.length + 1 },
    () => new Uint32Array(after.length + 1)
  );
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      rows[i]![j] = before[i] === after[j]
        ? rows[i + 1]![j + 1]! + 1
        : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!);
    }
  }

  const operations: DiffOperation[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      operations.push(sameOperation(before[i] as string, i + 1, j + 1));
      i += 1;
      j += 1;
    } else if (rows[i + 1]![j]! >= rows[i]![j + 1]!) {
      operations.push({ type: "removed", text: before[i] as string, beforeLine: i + 1, afterLine: null });
      i += 1;
    } else {
      operations.push({ type: "added", text: after[j] as string, beforeLine: null, afterLine: j + 1 });
      j += 1;
    }
  }
  while (i < before.length) {
    operations.push({ type: "removed", text: before[i] as string, beforeLine: i + 1, afterLine: null });
    i += 1;
  }
  while (j < after.length) {
    operations.push({ type: "added", text: after[j] as string, beforeLine: null, afterLine: j + 1 });
    j += 1;
  }
  return operations;
}

function inlineChangeRange(
  before: string,
  after: string
): { beforeStart: number; beforeEnd: number; afterStart: number; afterEnd: number } {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  // Do not split a surrogate pair when the changed character is an emoji or
  // another supplementary Unicode character.
  if (
    prefix > 0 &&
    prefix < before.length &&
    /[\uD800-\uDBFF]/.test(before.charAt(prefix - 1)) &&
    /[\uDC00-\uDFFF]/.test(before.charAt(prefix))
  ) {
    prefix -= 1;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) {
    suffix += 1;
  }
  while (suffix > 0) {
    const beforeSuffixStart = before.length - suffix;
    const afterSuffixStart = after.length - suffix;
    const splitsBefore = /[\uDC00-\uDFFF]/.test(before.charAt(beforeSuffixStart)) &&
      /[\uD800-\uDBFF]/.test(before.charAt(beforeSuffixStart - 1));
    const splitsAfter = /[\uDC00-\uDFFF]/.test(after.charAt(afterSuffixStart)) &&
      /[\uD800-\uDBFF]/.test(after.charAt(afterSuffixStart - 1));
    if (!splitsBefore && !splitsAfter) break;
    suffix -= 1;
  }
  return {
    beforeStart: prefix,
    beforeEnd: before.length - suffix,
    afterStart: prefix,
    afterEnd: after.length - suffix
  };
}

export function diffMarkdownConflict(before: string, after: string): MarkdownConflictDiff {
  const operations = lineOperations(before.split("\n"), after.split("\n"));
  const obsidianLines: ConflictDiffLine[] = [];
  const ankiLines: ConflictDiffLine[] = [];
  let pendingRemoved: DiffOperation[] = [];
  let pendingAdded: DiffOperation[] = [];

  const flushChanges = (): void => {
    const count = Math.max(pendingRemoved.length, pendingAdded.length);
    for (let index = 0; index < count; index += 1) {
      const removed = pendingRemoved[index];
      const added = pendingAdded[index];
      const inline = removed && added
        ? inlineChangeRange(removed.text, added.text)
        : undefined;
      if (removed) {
        obsidianLines.push({
          type: "removed",
          text: removed.text,
          lineNumber: removed.beforeLine as number,
          changeStart: inline?.beforeStart ?? 0,
          changeEnd: inline?.beforeEnd ?? removed.text.length
        });
      }
      if (added) {
        ankiLines.push({
          type: "added",
          text: added.text,
          lineNumber: added.afterLine as number,
          changeStart: inline?.afterStart ?? 0,
          changeEnd: inline?.afterEnd ?? added.text.length
        });
      }
    }
    pendingRemoved = [];
    pendingAdded = [];
  };

  for (const operation of operations) {
    if (operation.type === "same") {
      flushChanges();
      obsidianLines.push({
        type: "same",
        text: operation.text,
        lineNumber: operation.beforeLine as number
      });
      ankiLines.push({
        type: "same",
        text: operation.text,
        lineNumber: operation.afterLine as number
      });
    } else if (operation.type === "removed") {
      pendingRemoved.push(operation);
    } else {
      pendingAdded.push(operation);
    }
  }
  flushChanges();
  return {
    obsidianLines,
    ankiLines,
    addedLines: ankiLines.filter((line) => line.type === "added").length,
    removedLines: obsidianLines.filter((line) => line.type === "removed").length
  };
}
