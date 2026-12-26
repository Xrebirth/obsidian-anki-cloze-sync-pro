import { App, Modal, sanitizeHTMLToDom } from "obsidian";
import type { SyncPreview } from "./types";
import { diffMarkdownConflict, type ConflictDiffLine } from "./text-diff";

export class SyncPreviewModal extends Modal {
  constructor(app: App, private readonly preview: SyncPreview) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("anki-sync-preview");
    contentEl.createEl("h2", { text: "Anki 同步预览" });
    contentEl.createEl("p", { text: this.preview.filePath, cls: "anki-sync-preview-path" });

    if (!this.preview.enabled) {
      contentEl.createEl("p", { text: "此笔记已被排除同步或位于忽略列表中。" });
      return;
    }

    const summary = contentEl.createDiv({ cls: "anki-sync-preview-grid" });
    for (const [label, value] of [
      ["新增", this.preview.created],
      ["更新", this.preview.updated],
      ["不变", this.preview.unchanged],
      ["移除", this.preview.removed]
    ] as const) {
      const item = summary.createDiv({ cls: "anki-sync-preview-stat" });
      item.createEl("strong", { text: String(value) });
      item.createSpan({ text: label });
    }
    const meta = contentEl.createDiv({ cls: "anki-sync-preview-meta" });
    meta.createSpan({ cls: "anki-sync-pill", text: `牌组：${this.preview.deckName}` });
    if (this.preview.tags.length === 0) {
      meta.createSpan({ cls: "anki-sync-pill anki-sync-pill--muted", text: "无标签" });
    } else {
      for (const tag of this.preview.tags) {
        meta.createSpan({ cls: "anki-sync-pill", text: `#${tag}` });
      }
    }

    if (this.preview.diagnostics.length > 0) {
      contentEl.createEl("h3", { text: "诊断" });
      const list = contentEl.createEl("ul", { cls: "anki-sync-diagnostics" });
      for (const diagnostic of this.preview.diagnostics) {
        const line = diagnostic.line ? `第 ${diagnostic.line} 行：` : "";
        list.createEl("li", {
          text: `${line}${diagnostic.message}`,
          cls: `anki-sync-diagnostic-${diagnostic.severity}`
        });
      }
    }

    if (this.preview.cards.length > 0) {
      contentEl.createEl("h3", { text: "卡片内容" });
      for (const [index, card] of this.preview.cards.entries()) {
        const details = contentEl.createEl("details", { cls: "anki-sync-card-preview" });
        const status = card.status === "create" ? "新增" : card.status === "update" ? "更新" : "不变";
        details.createEl("summary", {
          text: `${index + 1}. 第 ${card.line} 行｜${card.kind.toUpperCase()}｜${status}`
        });
        const columns = details.createDiv({ cls: "anki-sync-card-preview-columns" });
        const front = columns.createDiv();
        front.createEl("strong", { text: "正面" });
        front
          .createDiv({ cls: "anki-sync-card-preview-content" })
          .append(sanitizeHTMLToDom(card.frontHtml));
        const back = columns.createDiv();
        back.createEl("strong", { text: "背面" });
        back
          .createDiv({ cls: "anki-sync-card-preview-content" })
          .append(sanitizeHTMLToDom(card.backHtml));
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export type ConflictResolutionChoice = "obsidian" | "anki";

export interface ConflictResolutionItem {
  noteId: number;
  kind: string;
  line: number;
  obsidianHtml: string;
  ankiHtml: string;
  obsidianMarkdown: string;
  ankiMarkdown: string;
  /** Set when the Anki version cannot be safely converted back to Markdown. */
  ankiError?: string;
}

/** Resolves each selected card; unselected cards remain safely conflicted. */
export function chooseConflictResolutions(
  app: App,
  filePath: string,
  items: ConflictResolutionItem[]
): Promise<Map<number, ConflictResolutionChoice>> {
  return new Promise((resolve) => {
    let settled = false;
    const selections = new Map<number, ConflictResolutionChoice>();
    const choiceButtons = new Map<string, HTMLButtonElement>();
    let applyButton: HTMLButtonElement | null = null;

    const finish = (value: Map<number, ConflictResolutionChoice>, modal: Modal): void => {
      if (settled) return;
      settled = true;
      resolve(value);
      modal.close();
    };

    class ConflictResolutionModal extends Modal {
      onOpen(): void {
        this.modalEl.addClass("anki-sync-conflict-modal");
        const { contentEl } = this;
        contentEl.addClass("anki-sync-conflict-resolver");
        contentEl.createEl("h2", { text: "解决同步冲突" });
        contentEl.createEl("p", {
          text: `检测到 ${items.length} 张卡片在 Obsidian 与 Anki 中都被修改。请逐张选择要保留的版本。`
        });
        contentEl.createEl("p", { text: filePath, cls: "anki-sync-preview-path" });

        const refresh = (): void => {
          for (const item of items) {
            const selected = selections.get(item.noteId);
            const card = contentEl.querySelector(`[data-conflict-id="${item.noteId}"]`);
            card?.classList.toggle("is-using-obsidian", selected === "obsidian");
            card?.classList.toggle("is-using-anki", selected === "anki");
            for (const choice of ["obsidian", "anki"] as const) {
              const button = choiceButtons.get(`${item.noteId}:${choice}`);
              button?.classList.toggle("mod-cta", selected === choice);
              button?.setAttribute("aria-pressed", String(selected === choice));
            }
          }
          if (applyButton) {
            applyButton.disabled = selections.size === 0;
            applyButton.setText(`应用选择（${selections.size}/${items.length}）`);
          }
        };

        const select = (noteId: number, choice: ConflictResolutionChoice): void => {
          selections.set(noteId, choice);
          refresh();
        };

        const renderDiffLine = (container: HTMLElement, line: ConflictDiffLine): void => {
          const row = container.createDiv({ cls: `anki-sync-diff-line anki-sync-diff-line--${line.type}` });
          row.createSpan({ cls: "anki-sync-diff-line-number", text: String(line.lineNumber) });
          const content = row.createSpan({ cls: "anki-sync-diff-line-content" });
          if (!line.text && line.type !== "same") {
            content.createSpan({ cls: "anki-sync-diff-empty", text: "（空行）" });
            return;
          }
          const start = Math.max(0, Math.min(line.changeStart ?? 0, line.text.length));
          const end = Math.max(start, Math.min(line.changeEnd ?? start, line.text.length));
          if (line.type !== "same" && end > start) {
            content.createSpan({ text: line.text.slice(0, start) });
            content.createEl("mark", {
              cls: `anki-sync-diff-inline anki-sync-diff-inline--${line.type}`,
              text: line.text.slice(start, end)
            });
            content.createSpan({ text: line.text.slice(end) });
          } else {
            content.createSpan({ text: line.text || "\u00a0" });
          }
        };

        const renderSide = (
          container: HTMLElement,
          item: ConflictResolutionItem,
          choice: ConflictResolutionChoice,
          title: string,
          html: string,
          diffLines: ConflictDiffLine[]
        ): void => {
          const side = container.createDiv({ cls: `anki-sync-conflict-side anki-sync-conflict-side--${choice}` });
          const heading = side.createDiv({ cls: "anki-sync-conflict-side-heading" });
          heading.createEl("strong", { text: title });
          const button = heading.createEl("button", {
            text: choice === "obsidian" ? "使用 Obsidian" : "使用 Anki",
            attr: { "aria-pressed": "false" }
          });
          if (choice === "anki" && item.ankiError) {
            button.disabled = true;
            button.setAttribute("title", item.ankiError);
          }
          button.addEventListener("click", () => select(item.noteId, choice));
          choiceButtons.set(`${item.noteId}:${choice}`, button);
          side.createDiv({ cls: "anki-sync-conflict-preview" }).append(sanitizeHTMLToDom(html));
          const source = side.createEl("details", {
            cls: "anki-sync-conflict-source",
            attr: { open: "open" }
          });
          source.createEl("summary", { text: "冲突内容高亮（Markdown）" });
          const diff = source.createDiv({ cls: "anki-sync-diff-view" });
          for (const line of diffLines) renderDiffLine(diff, line);
        };

        items.forEach((item, index) => {
          const card = contentEl.createDiv({
            cls: "anki-sync-conflict-card",
            attr: { "data-conflict-id": String(item.noteId) }
          });
          card.createEl("h3", {
            text: `${index + 1}. 第 ${item.line} 行｜${item.kind.toUpperCase()}｜Anki-ID ${item.noteId}`
          });
          if (item.ankiError) {
            card.createEl("p", {
              text: `Anki 版本暂不可选：${item.ankiError}`,
              cls: "anki-sync-conflict-error"
            });
          }
          const diff = diffMarkdownConflict(item.obsidianMarkdown, item.ankiMarkdown);
          const legend = card.createDiv({ cls: "anki-sync-diff-legend" });
          legend.createSpan({
            cls: "anki-sync-diff-badge anki-sync-diff-badge--removed",
            text: `Obsidian 删除/旧内容 −${diff.removedLines}`
          });
          legend.createSpan({
            cls: "anki-sync-diff-badge anki-sync-diff-badge--added",
            text: `Anki 新增/新内容 +${diff.addedLines}`
          });
          legend.createSpan({
            cls: "anki-sync-diff-legend-hint",
            text: diff.addedLines + diff.removedLines > 0
              ? "整行底色标出改动行，深色标记标出具体修改文字。"
              : "Markdown 文本相同，差异仅在 HTML 渲染格式。"
          });
          const columns = card.createDiv({ cls: "anki-sync-conflict-columns" });
          renderSide(columns, item, "obsidian", "Obsidian 版本", item.obsidianHtml, diff.obsidianLines);
          renderSide(columns, item, "anki", "Anki 版本", item.ankiHtml, diff.ankiLines);
        });

        const bulk = contentEl.createDiv({ cls: "anki-sync-conflict-bulk" });
        bulk.createSpan({ text: "批量选择：" });
        bulk.createEl("button", { text: "全部使用 Obsidian" }).addEventListener("click", () => {
          for (const item of items) selections.set(item.noteId, "obsidian");
          refresh();
        });
        bulk.createEl("button", { text: "全部使用 Anki" }).addEventListener("click", () => {
          for (const item of items) {
            if (!item.ankiError) selections.set(item.noteId, "anki");
          }
          refresh();
        });

        contentEl.createEl("p", {
          text: "未选择的卡片会继续保持冲突，不会被同步覆盖。",
          cls: "anki-sync-conflict-hint"
        });
        const buttons = contentEl.createDiv({ cls: "modal-button-container anki-sync-conflict-actions" });
        buttons.createEl("button", { text: "取消，全部保留冲突" }).addEventListener("click", () => {
          finish(new Map(), this);
        });
        applyButton = buttons.createEl("button", { text: `应用选择（0/${items.length}）`, cls: "mod-cta" });
        applyButton.addEventListener("click", () => finish(new Map(selections), this));
        refresh();
      }

      onClose(): void {
        this.contentEl.empty();
        if (!settled) {
          settled = true;
          resolve(new Map());
        }
      }
    }

    new ConflictResolutionModal(app).open();
  });
}

export function confirmDestructiveAction(
  app: App,
  title: string,
  message: string,
  confirmLabel: string
): Promise<boolean> {
  return new Promise((resolve) => {
    let resolved = false;
    class DestructiveConfirmModal extends Modal {
      onOpen(): void {
        this.contentEl.createEl("h2", { text: title });
        this.contentEl.createEl("p", { text: message });
        const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
        buttons.createEl("button", { text: "取消" }).addEventListener("click", () => {
          resolved = true;
          resolve(false);
          this.close();
        });
        const confirmButton = buttons.createEl("button", {
          text: confirmLabel,
          cls: "mod-warning"
        });
        confirmButton.addEventListener("click", () => {
          resolved = true;
          resolve(true);
          this.close();
        });
      }

      onClose(): void {
        this.contentEl.empty();
        if (!resolved) resolve(false);
      }
    }
    new DestructiveConfirmModal(app).open();
  });
}
