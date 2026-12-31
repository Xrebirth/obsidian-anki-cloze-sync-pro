import assert from "node:assert";
import test from "node:test";
import { buildCardMarkdown } from "../src/add-card-markdown";
import { parseDocument } from "../src/parser";

function wrap(markdown: string): string {
  return `<!-- Anki_START -->\n${markdown}\n<!-- Anki_END -->`;
}

function parseOne(markdown: string): ReturnType<typeof parseDocument>["cards"][number] {
  const document = parseDocument(wrap(markdown));
  assert.equal(document.cards.length, 1);
  assert.equal(document.diagnostics.length, 0);
  return document.cards[0] as ReturnType<typeof parseDocument>["cards"][number];
}

test("cloze draft parses as a single cloze card", () => {
  const markdown = buildCardMarkdown("cloze", {
    clozeText: "法国首都是 {{c1::巴黎}}。",
    question: "",
    answer: "",
    explanation: "",
    options: []
  });
  assert.equal(parseOne(markdown).kind, "cloze");
});

test("qa draft parses as a plain card", () => {
  const markdown = buildCardMarkdown("qa", {
    clozeText: "",
    question: "什么是存储器映射？",
    answer: "把地址空间按功能划分。",
    explanation: "",
    options: []
  });
  assert.equal(parseOne(markdown).kind, "plain");
});

test("code draft parses as a basic card", () => {
  const markdown = buildCardMarkdown("code", {
    clozeText: "",
    question: "写一个 for 循环",
    answer: "```js\nfor (let i = 0; i < 3; i += 1) {}\n```",
    explanation: "",
    options: []
  });
  assert.equal(parseOne(markdown).kind, "basic");
});

test("choice-single draft parses as a single-choice card", () => {
  const markdown = buildCardMarkdown("choice-single", {
    clozeText: "",
    question: "HTTP 的默认端口是？",
    answer: "",
    explanation: "80 是 HTTP 端口",
    options: [
      { text: "21", correct: false },
      { text: "80", correct: true },
      { text: "443", correct: false }
    ]
  });
  const card = parseOne(markdown);
  assert.equal(card.kind, "choice");
  if (card.kind === "choice") {
    assert.equal(card.mode, "single");
    assert.equal(card.options.filter((option) => option.correct).length, 1);
  }
});

test("choice-multiple draft parses as a multiple-choice card", () => {
  const markdown = buildCardMarkdown("choice-multiple", {
    clozeText: "",
    question: "哪些是基本类型？",
    answer: "",
    explanation: "",
    options: [
      { text: "string", correct: true },
      { text: "number", correct: true },
      { text: "Object", correct: false }
    ]
  });
  const card = parseOne(markdown);
  assert.equal(card.kind, "choice");
  if (card.kind === "choice") {
    assert.equal(card.mode, "multiple");
    assert.equal(card.options.filter((option) => option.correct).length, 2);
  }
});
