export type AddCardKind =
  | "cloze"
  | "qa"
  | "code"
  | "choice-single"
  | "choice-multiple";

export interface ChoiceOptionDraft {
  text: string;
  correct: boolean;
}

export interface AddCardDraft {
  clozeText: string;
  question: string;
  answer: string;
  explanation: string;
  options: ChoiceOptionDraft[];
}

/** Builds the Markdown body (without the Anki_START/END wrapper) for a card. */
export function buildCardMarkdown(kind: AddCardKind, draft: AddCardDraft): string {
  switch (kind) {
    case "cloze":
      return draft.clozeText.trim();
    case "qa":
      return `Q: ${draft.question.trim()}\nA: ${draft.answer.trim()}`;
    case "code": {
      const answer = draft.answer.trim();
      // A code fence must start on its own line to be parsed as a fence; when
      // the answer begins with a fence, put AC: on a separate line.
      const answerBlock = answer.startsWith("```")
        ? `AC:\n${answer}`
        : `AC: ${answer}`;
      return `QC: ${draft.question.trim()}\n${answerBlock}`;
    }
    case "choice-single":
    case "choice-multiple": {
      const marker = kind === "choice-single" ? "QS" : "QM";
      const optionLines = draft.options
        .filter((option) => option.text.trim().length > 0)
        .map((option) => `- [${option.correct ? "-" : " "}] ${option.text.trim()}`);
      const explanation = draft.explanation.trim()
        ? `\nE: ${draft.explanation.trim()}`
        : "";
      return `${marker}: ${draft.question.trim()}\n${optionLines.join("\n")}${explanation}`;
    }
  }
}
