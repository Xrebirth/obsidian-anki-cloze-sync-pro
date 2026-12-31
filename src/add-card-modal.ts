import { App, Editor, Modal, Notice, Setting } from "obsidian";
import { openImageOcclusionCreator } from "./image-occlusion";
import {
  buildCardMarkdown,
  type AddCardKind,
  type ChoiceOptionDraft
} from "./add-card-markdown";

const KIND_LABELS: Record<AddCardKind | "image-occlusion", string> = {
  cloze: "填空题（cloze）",
  qa: "问答（Q&A）",
  code: "代码练习（code）",
  "choice-single": "单选题（MCQ）",
  "choice-multiple": "多选题（MCQ）",
  "image-occlusion": "图像遮挡（image occlusion）"
};

/** Opens a GUI for creating a new Anki card and inserting it as an Anki block. */
export function openAddCardModal(app: App, editor: Editor): void {
  new AddCardModal(app, editor).open();
}

class AddCardModal extends Modal {
  private kind: AddCardKind = "cloze";
  private clozeText = "";
  private question = "";
  private answer = "";
  private explanation = "";
  private options: ChoiceOptionDraft[] = [
    { text: "", correct: true },
    { text: "", correct: false }
  ];
  private formContainer!: HTMLElement;

  constructor(app: App, private readonly editor: Editor) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.empty();
    this.contentEl.addClass("anki-add-card-modal");
    this.contentEl.createEl("h2", { text: "添加 Anki 卡片" });

    this.formContainer = this.contentEl.createDiv({ cls: "anki-add-card-form" });

    new Setting(this.contentEl)
      .setName("卡片类型")
      .setDesc("选择要添加的卡片类型。")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("cloze", KIND_LABELS.cloze)
          .addOption("qa", KIND_LABELS.qa)
          .addOption("code", KIND_LABELS.code)
          .addOption("choice-single", KIND_LABELS["choice-single"])
          .addOption("choice-multiple", KIND_LABELS["choice-multiple"])
          .addOption("image-occlusion", KIND_LABELS["image-occlusion"])
          .setValue("cloze")
          .onChange((value) => {
            if (value === "image-occlusion") {
              this.close();
              openImageOcclusionCreator(this.app, this.editor);
              return;
            }
            this.kind = value as AddCardKind;
            this.renderForm();
          });
      });

    this.renderForm();

    new Setting(this.contentEl)
      .addButton((button) => {
        button.setButtonText("插入卡片").setCta().onClick(() => this.insert());
      })
      .addButton((button) => {
        button.setButtonText("取消").onClick(() => this.close());
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private renderForm(): void {
    this.formContainer.empty();

    if (this.kind === "cloze") {
      new Setting(this.formContainer)
        .setName("填空内容")
        .setDesc("用 {{c1::答案}} 标记填空，可加提示 {{c1::答案::提示}}。")
        .addTextArea((text) => {
          text
            .setPlaceholder("法国首都是 {{c1::巴黎}}。")
            .setValue(this.clozeText)
            .onChange((value) => {
              this.clozeText = value;
            });
        });
      return;
    }

    if (this.kind === "choice-single" || this.kind === "choice-multiple") {
      new Setting(this.formContainer)
        .setName("题目")
        .addTextArea((text) => {
          text
            .setPlaceholder("下列哪个……")
            .setValue(this.question)
            .onChange((value) => {
              this.question = value;
            });
        });
      this.renderOptions();
      new Setting(this.formContainer)
        .setName("解析（可选）")
        .addTextArea((text) => {
          text
            .setPlaceholder("答案解析")
            .setValue(this.explanation)
            .onChange((value) => {
              this.explanation = value;
            });
        });
      return;
    }

    // qa / code
    const isCode = this.kind === "code";
    new Setting(this.formContainer)
      .setName("问题")
      .addTextArea((text) => {
        text
          .setPlaceholder(isCode ? "题目（可包含代码）" : "问题")
          .setValue(this.question)
          .onChange((value) => {
            this.question = value;
          });
      });
    new Setting(this.formContainer)
      .setName("答案")
      .addTextArea((text) => {
        text
          .setPlaceholder(isCode ? "答案（可包含代码）" : "答案")
          .setValue(this.answer)
          .onChange((value) => {
            this.answer = value;
          });
      });
  }

  private renderOptions(): void {
    const container = this.formContainer.createDiv({ cls: "anki-add-card-options" });
    container.createEl("div", {
      cls: "anki-add-card-options-label",
      text: "选项（勾选为正确答案）"
    });
    this.options.forEach((option, index) => {
      const row = container.createDiv({ cls: "anki-add-card-option-row" });
      const checkbox = row.createEl("input", { type: "checkbox" });
      checkbox.checked = option.correct;
      checkbox.addEventListener("change", () => {
        option.correct = checkbox.checked;
      });
      const input = row.createEl("input", {
        type: "text",
        placeholder: `选项 ${index + 1}`
      });
      input.value = option.text;
      input.addEventListener("input", () => {
        option.text = input.value;
      });
      const remove = row.createEl("button", { text: "删除" });
      remove.addEventListener("click", () => {
        this.options.splice(index, 1);
        this.renderForm();
      });
    });
    const add = container.createEl("button", { text: "添加选项" });
    add.addEventListener("click", () => {
      this.options.push({ text: "", correct: false });
      this.renderForm();
    });
  }

  private buildMarkdown(): string {
    return buildCardMarkdown(this.kind, {
      clozeText: this.clozeText,
      question: this.question,
      answer: this.answer,
      explanation: this.explanation,
      options: this.options
    });
  }

  private insert(): void {
    const markdown = this.buildMarkdown().trim();
    if (!markdown) {
      new Notice("请先填写卡片内容。");
      return;
    }
    if (
      (this.kind === "choice-single" || this.kind === "choice-multiple") &&
      this.options.filter((option) => option.text.trim()).length < 2
    ) {
      new Notice("选择题至少需要两个选项。");
      return;
    }
    const block = `<!-- Anki_START -->\n${markdown}\n<!-- Anki_END -->`;
    const cursor = this.editor.getCursor();
    const lineText = this.editor.getLine(cursor.line);
    const atBlankStart = cursor.ch === 0 || lineText.slice(0, cursor.ch).trim() === "";
    const text = `${atBlankStart ? "" : "\n"}${block}\n`;
    this.editor.replaceRange(text, cursor);
    this.close();
  }
}
