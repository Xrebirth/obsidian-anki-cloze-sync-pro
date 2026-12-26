import assert from "node:assert/strict";
import test from "node:test";
import {
  ankiFieldsContentSignature,
  applyPulledCardUpdates,
  decideCardSync,
  isValidPulledCardMarkdown,
  unresolvedConflictNoteIds,
  type PullDecisionInput
} from "../src/bidirectional";
import { parseDocument } from "../src/parser";

function decision(overrides: Partial<PullDecisionInput> = {}) {
  return decideCardSync({
    fieldsMatch: false,
    localHash: "local-current",
    ankiHash: "anki-current",
    previousLocalHash: "local-base",
    previousAnkiHash: "anki-base",
    conflictPolicy: "skip",
    ...overrides
  });
}

test("matching rendered fields are unchanged even without sync snapshots", () => {
  assert.equal(decision({
    fieldsMatch: true,
    previousLocalHash: undefined,
    previousAnkiHash: undefined
  }), "unchanged");
});

test("only Anki changed pulls into Obsidian", () => {
  assert.equal(decision({
    localHash: "local-base",
    ankiHash: "anki-new"
  }), "pull");
});

test("only Obsidian changed pushes to Anki", () => {
  assert.equal(decision({
    localHash: "local-new",
    ankiHash: "anki-base"
  }), "push");
});

test("simultaneous edits honor all conflict policies", () => {
  const edits = { localHash: "local-new", ankiHash: "anki-new" };
  assert.equal(decision(edits), "conflict");
  assert.equal(decision({ ...edits, conflictPolicy: "obsidian" }), "push");
  assert.equal(decision({ ...edits, conflictPolicy: "anki" }), "pull");
});

test("old registries use Anki modification time for the first reverse sync", () => {
  assert.equal(decision({
    localHash: "local-base",
    previousAnkiHash: undefined,
    registryUpdatedAt: 100_000,
    ankiModified: 101
  }), "pull");
  assert.equal(decision({
    localHash: "local-new",
    previousAnkiHash: undefined,
    registryUpdatedAt: 100_000,
    ankiModified: 99
  }), "push");
});

test("cards without usable history conflict instead of losing data", () => {
  assert.equal(decision({
    previousLocalHash: undefined,
    previousAnkiHash: undefined,
    registryUpdatedAt: undefined,
    ankiModified: undefined
  }), "conflict");
});

test("an unresolved conflict remains conflicted on subsequent runs", () => {
  assert.equal(decision({
    previousLocalHash: "local-current",
    previousAnkiHash: "anki-current"
  }), "conflict");
});

test("Anki content hashes ignore the generated Obsidian source link", () => {
  const base = { Front: "Question", Back: "<p>Answer</p>" };
  const withSource = {
    ...base,
    Back: '<p>Answer</p><div class="obsidian-source"><a href="obsidian://open?vault=V&file=Note.md">Open</a></div>'
  };
  assert.equal(
    ankiFieldsContentSignature("Obsidian Q&A", "plain", base),
    ankiFieldsContentSignature("Obsidian Q&A", "plain", withSource)
  );
  assert.notEqual(
    ankiFieldsContentSignature("Obsidian Q&A", "plain", base),
    ankiFieldsContentSignature("Obsidian Q&A", "plain", { ...base, Front: "Edited" })
  );
});

test("pull updates multiple card bodies from bottom to top and preserves surrounding Markdown", () => {
  const source = [
    "# Questions",
    "Before",
    "<!-- Anki_START -->",
    "Q: old question",
    "A: old answer",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 101 -->",
    "",
    "Between",
    "<!-- Anki_START -->",
    "Old {{c1::cloze}}.",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 202 -->",
    "After"
  ].join("\n");
  const update = applyPulledCardUpdates(source, [
    { noteId: 101, markdown: "Q: new question\n\nMore detail\nA: new **answer**" },
    { noteId: 202, markdown: "New {{c1::cloze}} and {{c2::second}}." }
  ]);
  assert.equal(update.changed, true);
  assert.deepEqual(update.appliedNoteIds.sort((a, b) => a - b), [101, 202]);
  assert.equal(update.markdown, [
    "# Questions",
    "Before",
    "<!-- Anki_START -->",
    "Q: new question",
    "",
    "More detail",
    "A: new **answer**",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 101 -->",
    "",
    "Between",
    "<!-- Anki_START -->",
    "New {{c1::cloze}} and {{c2::second}}.",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 202 -->",
    "After"
  ].join("\n"));
  const cards = parseDocument(update.markdown).cards;
  assert.equal(cards[0]?.kind, "plain");
  assert.equal(cards[0]?.ankiId, 101);
  assert.equal(cards[1]?.kind, "cloze");
  assert.equal(cards[1]?.ankiId, 202);
});

test("pull updates choice options, correctness, and explanation", () => {
  const source = [
    "<!-- Anki_START -->",
    "QS: Old?",
    "- [-] Yes",
    "- [ ] No",
    "E: Old explanation",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 303 -->"
  ].join("\n");
  const update = applyPulledCardUpdates(source, [{
    noteId: 303,
    markdown: "QM: New?\n- [-] A\n- [-] B\n- [ ] C\nE: New explanation"
  }]);
  const card = parseDocument(update.markdown).cards[0];
  assert.equal(card?.kind, "choice");
  if (card?.kind !== "choice") return;
  assert.equal(card.mode, "multiple");
  assert.deepEqual(card.options.map((option) => option.correct), [true, true, false]);
  assert.equal(card.explanationMarkdown, "New explanation");
  assert.equal(card.ankiId, 303);
});

test("pull updates image masks and answer without changing the embed or marker", () => {
  const source = [
    "<!-- Anki_START -->",
    "IO: ![[diagram.png]]",
    "<!-- MASK: 1,2,3,4 -->",
    "A: Old",
    "<!-- Anki_END -->",
    "<!-- Anki-ID: 404 -->"
  ].join("\n");
  const update = applyPulledCardUpdates(source, [{
    noteId: 404,
    markdown: "IO: ![[diagram.png]]\n<!-- MASK: 10,20,30,40 -->\n<!-- MASK: 50,50,10,10 -->\nA: New"
  }]);
  const card = parseDocument(update.markdown).cards[0];
  assert.equal(card?.kind, "image-occlusion");
  if (card?.kind !== "image-occlusion") return;
  assert.equal(card.imageMarkdown, "![[diagram.png]]");
  assert.deepEqual(card.masks[1], { x: 50, y: 50, width: 10, height: 10 });
  assert.equal(card.answerMarkdown, "New");
  assert.equal(card.ankiId, 404);
});

test("reverse Markdown validation accepts one valid card and rejects marker injection", () => {
  assert.equal(isValidPulledCardMarkdown("plain", "Q: Safe\nA: **Answer**"), true);
  assert.equal(isValidPulledCardMarkdown(
    "plain",
    "Q: Unsafe\nA: Answer\n<!-- Anki_END -->\n<!-- Anki-ID: 999 -->"
  ), false);
  assert.equal(isValidPulledCardMarkdown(
    "plain",
    "Q: Unsafe\nA: Answer\n<!-- Anki-ID: 999 -->"
  ), false);
});

test("reverse Markdown validation rejects a different or ambiguous card type", () => {
  assert.equal(isValidPulledCardMarkdown("choice", "Q: Not a choice\nA: Answer"), false);
  assert.equal(isValidPulledCardMarkdown(
    "plain",
    "Q: First\nA: One\nQ: Second\nA: Two"
  ), false);
});

test("conflict selections keep only unselected or failed Anki pulls unresolved", () => {
  const selections = new Map<number, "obsidian" | "anki">([
    [101, "obsidian"],
    [202, "anki"],
    [303, "anki"]
  ]);
  assert.deepEqual(
    unresolvedConflictNoteIds([101, 202, 303, 404], selections, new Set([202])),
    [303, 404]
  );
});

test("cancelling the conflict resolver leaves every conflict untouched", () => {
  const selections = new Map<number, "obsidian" | "anki">();
  assert.deepEqual(unresolvedConflictNoteIds([101, 202], selections, new Set()), [101, 202]);
});

test("stale pull IDs are ignored and never replace unrelated text", () => {
  const source = "Ordinary note\n<!-- Anki_START -->\nQ: Q\nA: A\n<!-- Anki_END -->\n<!-- Anki-ID: 505 -->";
  const update = applyPulledCardUpdates(source, [{ noteId: 999, markdown: "Q: Bad\nA: Bad" }]);
  assert.deepEqual(update, { markdown: source, changed: false, appliedNoteIds: [] });
});
