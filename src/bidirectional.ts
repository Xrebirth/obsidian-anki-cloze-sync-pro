import type { AnkiNoteInfo } from "./anki-connect";
import {
  BLOCK_END_PATTERN,
  BLOCK_START_PATTERN,
  parseDocument,
  parseLineMarker,
  signatureHash
} from "./parser";
import { noteFieldValue } from "./sync-utils";
import type {
  BidirectionalConflictPolicy,
  ParsedFlashcard,
  PullSyncResult
} from "./types";

export const EMPTY_PULL_RESULT = (): PullSyncResult => ({
  updated: 0,
  unchanged: 0,
  conflicts: 0,
  missing: 0,
  total: 0,
  conflictNoteIds: []
});

const CONTENT_FIELDS: Record<ParsedFlashcard["kind"], string[]> = {
  cloze: ["Text"],
  basic: ["Front", "Back"],
  plain: ["Front", "Back"],
  choice: ["Question", "Options", "Explanation", "Mode"],
  "image-occlusion": ["Image", "Mask", "Answer"]
};

const SOURCE_LINK_PATTERN = /<div\b[^>]*class=["'][^"']*obsidian-source[^"']*["'][^>]*>[\s\S]*?<\/div>/gi;

function normalizedContentField(
  kind: ParsedFlashcard["kind"],
  name: string,
  value: string
): string {
  // Source links locate the Obsidian file; they are not card content and must
  // not make a rename look like an Anki-side answer edit.
  return (kind === "basic" || kind === "plain") && name === "Back"
    ? value.replace(SOURCE_LINK_PATTERN, "")
    : value;
}

/** Stable signature of only those Anki fields represented in Markdown. */
export function ankiFieldsContentSignature(
  modelName: string,
  kind: ParsedFlashcard["kind"],
  fields: Record<string, string>
): string {
  const values = CONTENT_FIELDS[kind].map((name) => [
    name,
    normalizedContentField(kind, name, fields[name] ?? "")
  ]);
  return signatureHash(JSON.stringify([modelName, kind, values]));
}

export function ankiNoteContentSignature(
  note: AnkiNoteInfo,
  kind: ParsedFlashcard["kind"]
): string {
  const fields = Object.fromEntries(
    CONTENT_FIELDS[kind].map((name) => [name, noteFieldValue(note, name) ?? ""])
  );
  return ankiFieldsContentSignature(note.modelName, kind, fields);
}

export type PullDecision = "unchanged" | "pull" | "push" | "conflict";

export interface PullDecisionInput {
  fieldsMatch: boolean;
  localHash: string;
  ankiHash: string;
  previousLocalHash?: string;
  previousAnkiHash?: string;
  previousAnkiModified?: number;
  ankiModified?: number;
  registryUpdatedAt?: number;
  conflictPolicy: BidirectionalConflictPolicy;
}

function resolveConflict(
  policy: BidirectionalConflictPolicy
): Exclude<PullDecision, "unchanged"> {
  if (policy === "anki") return "pull";
  if (policy === "obsidian") return "push";
  return "conflict";
}

/**
 * Three-way card decision. Missing snapshots are handled conservatively: an
 * old registry can still use Anki's modification time, while a card with no
 * usable history becomes a conflict instead of silently losing either edit.
 */
export function decideCardSync(input: PullDecisionInput): PullDecision {
  if (input.fieldsMatch) return "unchanged";

  const hasLocalBaseline = typeof input.previousLocalHash === "string";
  const hasAnkiBaseline = typeof input.previousAnkiHash === "string";
  const localChanged = !hasLocalBaseline || input.previousLocalHash !== input.localHash;
  let ankiChanged: boolean;
  if (hasAnkiBaseline) {
    ankiChanged = input.previousAnkiHash !== input.ankiHash;
  } else if (
    typeof input.previousAnkiModified === "number" &&
    typeof input.ankiModified === "number"
  ) {
    ankiChanged = input.ankiModified > input.previousAnkiModified;
  } else if (
    typeof input.registryUpdatedAt === "number" &&
    typeof input.ankiModified === "number"
  ) {
    ankiChanged = input.ankiModified * 1000 > input.registryUpdatedAt;
  } else {
    ankiChanged = true;
  }

  if (localChanged && ankiChanged) return resolveConflict(input.conflictPolicy);
  if (ankiChanged) return "pull";
  if (localChanged) return "push";

  // Both snapshots still point at different content. This is an unresolved
  // conflict from an earlier run, not an unchanged card.
  return resolveConflict(input.conflictPolicy);
}

/** Ensure reverse-converted content still forms exactly one safe managed card. */
export function isValidPulledCardMarkdown(
  kind: ParsedFlashcard["kind"],
  markdown: string
): boolean {
  if (!markdown.trim()) return false;
  // Pulled field text must never inject structural or card ownership markers.
  if (markdown.split("\n").some((line) =>
    BLOCK_START_PATTERN.test(line) || BLOCK_END_PATTERN.test(line) || parseLineMarker(line)
  )) {
    return false;
  }
  const wrapped = `<!-- Anki_START -->\n${markdown}\n<!-- Anki_END -->`;
  const document = parseDocument(wrapped);
  return document.deckBlocks.length === 1 &&
    !document.diagnostics.some((diagnostic) => diagnostic.severity === "error") &&
    document.cards.length === 1 &&
    document.cards[0]?.kind === kind &&
    document.cards[0].deckBlock !== null;
}

/** Obsidian choices push; applied Anki choices pull; everything else stays conflicted. */
export function unresolvedConflictNoteIds(
  noteIds: Iterable<number>,
  selections: ReadonlyMap<number, "obsidian" | "anki">,
  appliedAnkiIds: ReadonlySet<number>
): number[] {
  return [...noteIds].filter((noteId) => {
    const choice = selections.get(noteId);
    if (choice === "obsidian") return false;
    return choice !== "anki" || !appliedAnkiIds.has(noteId);
  });
}

export interface PulledCardUpdate {
  noteId: number;
  markdown: string;
}

export interface PulledCardUpdateResult {
  markdown: string;
  changed: boolean;
  appliedNoteIds: number[];
}

/**
 * Replaces only card bodies, leaving Anki_START/END, Anki-ID markers, and all
 * unrelated Markdown untouched. IDs are resolved again inside vault.process()
 * so a concurrent edit cannot make stale line numbers overwrite other text.
 */
export function applyPulledCardUpdates(
  markdown: string,
  updates: ReadonlyArray<PulledCardUpdate>
): PulledCardUpdateResult {
  if (updates.length === 0) return { markdown, changed: false, appliedNoteIds: [] };
  const document = parseDocument(markdown);
  const cardsById = new Map<number, ParsedFlashcard>();
  for (const card of document.cards) {
    if (card.deckBlock && card.ankiId !== null && !card.deletedInAnki) {
      cardsById.set(card.ankiId, card);
    }
  }

  const operations = updates.flatMap((update) => {
    const card = cardsById.get(update.noteId);
    return card ? [{ card, update }] : [];
  });
  operations.sort((a, b) => b.card.startLine - a.card.startLine);
  const lines = markdown.split("\n");
  for (const { card, update } of operations) {
    lines.splice(
      card.startLine,
      card.endLine - card.startLine + 1,
      ...update.markdown.split("\n")
    );
  }
  const result = lines.join("\n");
  return {
    markdown: result,
    changed: result !== markdown,
    appliedNoteIds: operations.map(({ update }) => update.noteId)
  };
}
