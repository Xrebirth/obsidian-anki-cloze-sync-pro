import { ItemView, Notice, type WorkspaceLeaf } from "obsidian";
import { openAddCardModal } from "./add-card-modal";
import type AnkiFlashcardSyncPlugin from "./main";

export const ANKI_SYNC_SIDEBAR_VIEW_TYPE = "anki-flashcard-sync-sidebar";

export class AnkiSyncSidebarView extends ItemView {
  private unsubscribeProgress?: () => void;
  private testingConnection = false;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: AnkiFlashcardSyncPlugin
  ) {
    super(leaf);
  }

  getViewType(): string {
    return ANKI_SYNC_SIDEBAR_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Anki 同步";
  }

  getIcon(): string {
    return "refresh-cw";
  }

  async onOpen(): Promise<void> {
    this.unsubscribeProgress = this.plugin.subscribeSyncProgress(() => this.render());
    this.render();
  }

  async onClose(): Promise<void> {
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = undefined;
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("anki-sync-sidebar");
    contentEl.createEl("h3", { text: "Anki Flashcard Sync Pro" });

    const progress = this.plugin.getSyncProgress();
    const status = contentEl.createDiv({ cls: "anki-sync-sidebar-status" });
    status.createSpan({
      cls: `anki-sync-sidebar-status-dot${progress.active ? " is-active" : ""}`,
      attr: { "aria-hidden": "true" }
    });
    status.createSpan({ text: progress.stage || "就绪" });
    if (progress.total > 0) {
      status.createSpan({
        cls: "anki-sync-sidebar-count",
        text: `${progress.completed}/${progress.total}`
      });
    }

    if (progress.active || progress.total > 0) {
      const meter = contentEl.createEl("progress", { cls: "anki-sync-sidebar-progress" });
      meter.max = Math.max(progress.total, 1);
      if (progress.total > 0) meter.value = Math.min(progress.completed, progress.total);
      else meter.removeAttribute("value");
      if (progress.currentFile) {
        contentEl.createDiv({ cls: "anki-sync-sidebar-current", text: progress.currentFile });
      }
    }

    const actions = contentEl.createDiv({ cls: "anki-sync-sidebar-actions" });
    const addCardButton = actions.createEl("button", {
      text: "添加 Anki 卡片",
      cls: "mod-cta"
    });
    addCardButton.addEventListener("click", () => {
      const editor = this.plugin.app.workspace.activeEditor?.editor;
      if (!editor) {
        new Notice("请先打开一个 Markdown 笔记。");
        return;
      }
      openAddCardModal(this.plugin.app, editor);
    });
    this.addSyncButton(actions, "双向同步当前笔记", true, progress.active, () =>
      this.plugin.syncBidirectionalActiveFile()
    );
    this.addSyncButton(actions, "双向同步整个 Vault", false, progress.active, () =>
      this.plugin.syncVault(true)
    );
    this.addSyncButton(actions, "单向同步当前笔记到 Anki", false, progress.active, () =>
      this.plugin.syncActiveFile(true)
    );
    this.addSyncButton(actions, "单向同步整个 Vault 到 Anki", false, progress.active, () =>
      this.plugin.syncVault(false)
    );

    const connectionButton = actions.createEl("button", {
      text: this.testingConnection ? "正在测试连接…" : "测试 AnkiConnect 连接"
    });
    connectionButton.disabled = this.testingConnection;
    connectionButton.addEventListener("click", () => {
      this.testingConnection = true;
      this.render();
      void this.plugin.testConnection().finally(() => {
        this.testingConnection = false;
        this.render();
      });
    });

    const details = contentEl.createDiv({ cls: "anki-sync-sidebar-details" });
    details.createDiv({ text: `连接：${this.plugin.lastConnectionSummary}` });
    details.createDiv({ text: this.plugin.lastSyncSummary });
    const policy = this.plugin.settings.bidirectionalConflictPolicy === "skip"
      ? "手动解决"
      : this.plugin.settings.bidirectionalConflictPolicy === "obsidian"
        ? "以 Obsidian 为准"
        : "以 Anki 为准";
    details.createDiv({ text: `冲突策略：${policy}` });
    contentEl.createEl("p", {
      cls: "anki-sync-sidebar-hint",
      text: "点击左侧功能区图标可随时打开此面板；底部状态栏会显示同步阶段与整库进度。"
    });
  }

  private addSyncButton(
    container: HTMLElement,
    text: string,
    primary: boolean,
    disabled: boolean,
    action: () => Promise<void>
  ): void {
    const button = container.createEl("button", {
      text,
      cls: primary ? "mod-cta" : ""
    });
    button.disabled = disabled;
    button.addEventListener("click", () => void action());
  }
}
