import assert from "node:assert/strict";
import test from "node:test";
import { diffMarkdownConflict } from "../src/text-diff";

test("identical Markdown has no highlighted changes", () => {
  const diff = diffMarkdownConflict("Q: Same\nA: Same", "Q: Same\nA: Same");
  assert.equal(diff.addedLines, 0);
  assert.equal(diff.removedLines, 0);
  assert.ok(diff.obsidianLines.every((line) => line.type === "same"));
  assert.ok(diff.ankiLines.every((line) => line.type === "same"));
});

test("a replaced line highlights only the changed inline text", () => {
  const diff = diffMarkdownConflict("Q: Capital?\nA: Paris\nSame", "Q: Capital?\nA: Lyon\nSame");
  const removed = diff.obsidianLines.find((line) => line.type === "removed");
  const added = diff.ankiLines.find((line) => line.type === "added");
  assert.equal(removed?.text.slice(removed.changeStart, removed.changeEnd), "Paris");
  assert.equal(added?.text.slice(added.changeStart, added.changeEnd), "Lyon");
  assert.equal(diff.obsidianLines[2]?.type, "same");
  assert.equal(diff.ankiLines[2]?.type, "same");
});

test("an inserted Anki line is highlighted with correct line numbers", () => {
  const diff = diffMarkdownConflict("one\nthree", "one\ntwo\nthree");
  assert.deepEqual(diff.obsidianLines.map((line) => line.type), ["same", "same"]);
  assert.deepEqual(diff.ankiLines.map((line) => line.type), ["same", "added", "same"]);
  assert.equal(diff.ankiLines[1]?.text, "two");
  assert.equal(diff.obsidianLines[1]?.lineNumber, 2);
  assert.equal(diff.ankiLines[2]?.lineNumber, 3);
});

test("a removed Obsidian line is highlighted without inventing Anki content", () => {
  const diff = diffMarkdownConflict("one\ntwo\nthree", "one\nthree");
  assert.deepEqual(diff.obsidianLines.map((line) => line.type), ["same", "removed", "same"]);
  assert.deepEqual(diff.ankiLines.map((line) => line.type), ["same", "same"]);
  assert.equal(diff.obsidianLines[1]?.text, "two");
  assert.equal(diff.removedLines, 1);
  assert.equal(diff.addedLines, 0);
});

test("multiple replaced lines retain surrounding context and pair inline ranges", () => {
  const diff = diffMarkdownConflict(
    "before\nQ: old question\nA: old answer\nafter",
    "before\nQ: new question\nA: old answer edited\nafter"
  );
  assert.equal(diff.obsidianLines[0]?.text, "before");
  assert.equal(diff.obsidianLines.at(-1)?.text, "after");
  assert.equal(diff.obsidianLines[1]?.text.slice(3, 6), "old");
  assert.equal(diff.ankiLines[1]?.text.slice(3, 6), "new");
  const oldAnswer = diff.obsidianLines[2];
  const newAnswer = diff.ankiLines[2];
  assert.equal(oldAnswer?.changeStart, oldAnswer?.changeEnd);
  assert.equal(newAnswer?.text.slice(newAnswer.changeStart, newAnswer.changeEnd), " edited");
});

test("inline highlights never split an emoji surrogate pair", () => {
  const diff = diffMarkdownConflict("A: 😀", "A: 😁");
  const removed = diff.obsidianLines[0];
  const added = diff.ankiLines[0];
  assert.equal(removed?.text.slice(removed.changeStart, removed.changeEnd), "😀");
  assert.equal(added?.text.slice(added.changeStart, added.changeEnd), "😁");
});

test("large card diffs use bounded fallback while preserving common context", () => {
  const before = Array.from({ length: 600 }, (_, index) => `line ${index}`);
  const after = [...before];
  before[300] = "Obsidian version";
  after[300] = "Anki version";
  const diff = diffMarkdownConflict(before.join("\n"), after.join("\n"));
  assert.equal(diff.obsidianLines[0]?.text, "line 0");
  assert.equal(diff.obsidianLines.at(-1)?.text, "line 599");
  assert.equal(diff.obsidianLines.find((line) => line.type === "removed")?.text, "Obsidian version");
  assert.equal(diff.ankiLines.find((line) => line.type === "added")?.text, "Anki version");
});
