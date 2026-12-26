import {
  Component,
  MarkdownRenderer,
  Notice,
  Plugin,
  TFile,
  htmlToMarkdown,
  sanitizeHTMLToDom
} from "obsidian";
import { AnkiConnectClient, type AnkiNoteInfo } from "./anki-connect";
import {
  EMPTY_PULL_RESULT,
  ankiFieldsContentSignature,
  ankiNoteContentSignature,
  applyPulledCardUpdates,
  decideCardSync,
  isValidPulledCardMarkdown,
  unresolvedConflictNoteIds,
  type PulledCardUpdate
} from "./bidirectional";
import {
  collectMarkdownSyncIds,
  diagnoseMarkdown,
  findCrossFileIdConflicts,
  type MarkdownSyncIds
} from "./diagnostics";
import { diagnoseFrontmatter, resolveNoteFileConfig } from "./frontmatter";
import {
  isIgnoredPath,
  isIncludedPath,
  normalizePathPatterns,
  normalizeVaultPath
} from "./ignore";
import { protectLatexForAnki } from "./latex";
import { openImageOcclusionCreator } from "./image-occlusion";
import { extractEmbeddedLinks, rewriteEmbeddedMediaForAnki } from "./media";
import {
  chooseConflictResolutions,
  confirmDestructiveAction,
  SyncPreviewModal,
  type ConflictResolutionItem
} from "./modals";
import {
  applyAnkiIdMarkers,
  cardContentSignature,
  looksLikeCardContent,
  markAnkiDeletedCards,
  parseDocument,
  removeAnkiDeletedCards,
  type AnkiIdAssignment
} from "./parser";
import { AnkiSyncSettingTab } from "./settings";
import {
  ANKI_SYNC_SIDEBAR_VIEW_TYPE,
  AnkiSyncSidebarView
} from "./sidebar-view";
import {
  classifyNoteOwnership,
  findStaleNoteIds,
  legacyFileIdTag,
  legacyPathTag,
  noteFieldValue,
  noteMatchesFields,
  noteSourceLinks,
  obsoletePluginTags,
  remapCardsByContent
} from "./sync-utils";
import {
  DEFAULT_SETTINGS,
  type AnkiSyncSettings,
  type FileSyncRegistry,
  type FileSyncRegistryEntry,
  type NoteFileConfig,
  type ParsedBasicCard,
  type ParsedChoiceCard,
  type ParsedClozeCard,
  type ParsedFlashcard,
  type ParsedImageOcclusionCard,
  type PullSyncResult,
  type StoredPluginData,
  type SyncDiagnostic,
  type SyncPreview,
  type SyncProgressSnapshot,
  type SyncResult
} from "./types";

const EMPTY_RESULT = (): SyncResult => ({
  created: 0,
  updated: 0,
  deleted: 0,
  suspended: 0,
  pending: 0,
  ankiDeleted: 0,
  unchanged: 0,
  duplicates: 0,
  pulled: 0,
  conflicts: 0,
  total: 0
});

interface PreparedCard {
  card: ParsedFlashcard;
  fields: Record<string, string>;
  modelName: string;
  signature: string;
}

interface LegacyRegistryEntry extends FileSyncRegistryEntry {
  managedTags?: string[];
}

interface SyncFileOptions {
  /** Conflicted notes retained in the registry but excluded from the push. */
  skipNoteIds?: ReadonlySet<number>;
}

interface InteractiveConflictResult {
  pulled: number;
  unresolvedNoteIds: number[];
}

export default class AnkiFlashcardSyncPlugin extends Plugin {
  settings: AnkiSyncSettings = DEFAULT_SETTINGS;
  lastSyncSummary = "尚未同步";
  lastConnectionSummary = "未测试";
  private syncRegistry: FileSyncRegistry = {};
  private suspendedNoteIds = new Set<number>();
  private legacyManagedTags = new Set<string>();
  private readonly syncTimers = new Map<string, number>();
  private readonly syncingFiles = new Set<TFile>();
  private readonly pendingSyncFiles = new Set<TFile>();
  private readonly deletedDuringSync = new Map<TFile, string>();
  /** Unresolved conflicts stay protected from later automatic one-way pushes. */
  private readonly unresolvedConflicts = new Map<string, Set<number>>();
  private readonly idsByPath = new Map<string, MarkdownSyncIds>();
  private readonly pendingIdRefreshes = new Map<string, Promise<void>>();
  private readonly infrastructurePromises = new Map<string, Promise<void>>();
  private idIndexPromise?: Promise<void>;
  private registryReconcilePromise?: Promise<void>;
  private vaultSyncPromise?: Promise<void>;
  private saveChain: Promise<void> = Promise.resolve();
  private pathFilterSignature = "";
  private statusBarItem?: HTMLElement;
  private syncProgress: SyncProgressSnapshot = {
    active: false,
    direction: "bidirectional",
    stage: "就绪",
    currentFile: "",
    completed: 0,
    total: 0
  };
  private readonly progressListeners = new Set<() => void>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new AnkiSyncSettingTab(this.app, this));
    this.registerView(
      ANKI_SYNC_SIDEBAR_VIEW_TYPE,
      (leaf) => new AnkiSyncSidebarView(leaf, this)
    );
    this.statusBarItem = this.addStatusBarItem();
    this.statusBarItem.addClass("anki-sync-status-bar");
    this.statusBarItem.addEventListener("click", () => void this.activateSidebar());
    this.updateSyncProgress({});
    void this.ensureIdIndex();
    this.app.workspace.onLayoutReady(() => {
      void this.reconcileRegistryPaths();
    });

    this.addRibbonIcon("refresh-cw", "打开 Anki 同步面板", () => {
      void this.activateSidebar();
    });

    this.addCommand({
      id: "open-anki-sync-sidebar",
      name: "打开 Anki 同步侧边栏",
      callback: () => void this.activateSidebar()
    });

    this.addCommand({
      id: "sync-current-note",
      name: "同步当前笔记到 Anki",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.syncActiveFile(true);
        return true;
      }
    });

    this.addCommand({
      id: "sync-current-note-bidirectional",
      name: "双向同步当前笔记（Obsidian ⇄ Anki）",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.syncBidirectionalActiveFile();
        return true;
      }
    });

    this.addCommand({
      id: "preview-current-note-sync",
      name: "预览当前笔记的 Anki 同步",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.previewActiveFile();
        return true;
      }
    });

    this.addCommand({
      id: "create-image-occlusion-card",
      name: "新增或编辑图像遮挡卡片",
      editorCallback: (editor) => openImageOcclusionCreator(this.app, editor)
    });

    this.addCommand({
      id: "sync-entire-vault",
      name: "同步整个 Vault 到 Anki",
      callback: () => void this.syncVault()
    });

    this.addCommand({
      id: "sync-entire-vault-bidirectional",
      name: "双向同步整个 Vault（Obsidian ⇄ Anki）",
      callback: () => void this.syncVault(true)
    });

    this.addCommand({
      id: "test-anki-connect",
      name: "测试 AnkiConnect 连接",
      callback: () => void this.testConnection()
    });

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        if (this.isExcluded(file.path)) {
          this.idsByPath.delete(file.path);
          return;
        }
        void this.refreshIdIndexForFile(file);
        if (this.syncingFiles.has(file)) {
          this.pendingSyncFiles.add(file);
          return;
        }
        if (!this.settings.autoSync) return;
        this.scheduleSync(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        if (this.isExcluded(file.path)) return;
        void this.refreshIdIndexForFile(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        const timer = this.syncTimers.get(file.path);
        if (timer !== undefined) window.clearTimeout(timer);
        this.syncTimers.delete(file.path);
        this.pendingSyncFiles.delete(file);
        this.idsByPath.delete(file.path);
        this.unresolvedConflicts.delete(file.path);
        if (this.syncingFiles.has(file)) {
          this.deletedDuringSync.set(file, file.path);
        } else {
          void this.handleDeletedFile(file.path);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        const wasMarkdown = oldPath.toLowerCase().endsWith(".md");
        const isMarkdown = file.extension.toLowerCase() === "md";
        if (!wasMarkdown && !isMarkdown) return;
        const timer = this.syncTimers.get(oldPath);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          this.syncTimers.delete(oldPath);
        }
        if (wasMarkdown && !isMarkdown) {
          this.idsByPath.delete(oldPath);
          this.pendingSyncFiles.delete(file);
          if (this.syncingFiles.has(file)) {
            this.deletedDuringSync.set(file, oldPath);
          } else {
            void this.handleDeletedFile(oldPath);
          }
          return;
        }
        const conflicts = this.unresolvedConflicts.get(oldPath);
        if (conflicts) {
          this.unresolvedConflicts.delete(oldPath);
          if (isMarkdown) this.unresolvedConflicts.set(file.path, conflicts);
        }
        const ids = this.idsByPath.get(oldPath);
        if (ids) {
          this.idsByPath.delete(oldPath);
          this.idsByPath.set(file.path, ids);
        }
        const entry = this.syncRegistry[oldPath];
        if (entry) {
          delete this.syncRegistry[oldPath];
          entry.path = file.path;
          this.syncRegistry[file.path] = entry;
        }
        if (!wasMarkdown && isMarkdown) {
          if (this.isExcluded(file.path)) {
            this.idsByPath.delete(file.path);
            return;
          }
          void this.refreshIdIndexForFile(file);
          if (this.settings.autoSync) this.scheduleSync(file);
          return;
        }
        if (timer !== undefined && this.settings.autoSync && !this.isExcluded(file.path)) {
          this.scheduleSync(file);
        }
        void this.savePluginData();
      })
    );
  }

  onunload(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(ANKI_SYNC_SIDEBAR_VIEW_TYPE)) {
      leaf.detach();
    }
    this.progressListeners.clear();
    for (const timer of this.syncTimers.values()) window.clearTimeout(timer);
    this.syncTimers.clear();
  }

  async activateSidebar(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(ANKI_SYNC_SIDEBAR_VIEW_TYPE)[0];
    if (existing) {
      this.app.workspace.rightSplit.expand();
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice("无法打开 Anki 同步侧边栏。");
      return;
    }
    await leaf.setViewState({ type: ANKI_SYNC_SIDEBAR_VIEW_TYPE, active: true });
    this.app.workspace.rightSplit.expand();
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  getSyncProgress(): SyncProgressSnapshot {
    return { ...this.syncProgress };
  }

  subscribeSyncProgress(listener: () => void): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  private updateSyncProgress(patch: Partial<SyncProgressSnapshot>): void {
    this.syncProgress = { ...this.syncProgress, ...patch };
    const { active, direction, stage, currentFile, completed, total } = this.syncProgress;
    const count = total > 0 ? ` ${completed}/${total}` : "";
    const label = active
      ? `Anki ${direction === "bidirectional" ? "双向" : "单向"} ${stage}${count}`
      : `Anki ${stage}${count}`;
    this.statusBarItem?.setText(label);
    this.statusBarItem?.setAttr(
      "aria-label",
      [currentFile, this.lastSyncSummary].filter(Boolean).join("\n")
    );
    for (const listener of this.progressListeners) listener();
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as
      | (Partial<StoredPluginData> & Partial<AnkiSyncSettings>)
      | null;
    const storedSettings = raw?.settings ?? raw ?? {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, storedSettings);
    // Older releases stored an additional-tags setting; notes are untagged now.
    delete (this.settings as unknown as Record<string, unknown>).additionalTags;
    this.settings.ignorePaths = Array.isArray(this.settings.ignorePaths)
      ? this.settings.ignorePaths.filter((value): value is string => typeof value === "string")
      : [];
    this.settings.includePaths = Array.isArray(this.settings.includePaths)
      ? this.settings.includePaths.filter((value): value is string => typeof value === "string")
      : [];
    this.settings.useIgnorePaths = this.settings.useIgnorePaths !== false;
    this.settings.useIncludePaths = this.settings.useIncludePaths === true;
    this.settings.ankiDeleteAction =
      this.settings.ankiDeleteAction === "delete" ? "delete" : "keep";
    this.settings.bidirectionalConflictPolicy = ["skip", "obsidian", "anki"].includes(
      this.settings.bidirectionalConflictPolicy
    )
      ? this.settings.bidirectionalConflictPolicy
      : "skip";
    if (this.settings.useIgnorePaths && this.settings.useIncludePaths) {
      this.settings.useIncludePaths = false;
    }
    this.pathFilterSignature = this.buildPathFilterSignature();

    this.syncRegistry = {};
    this.legacyManagedTags.clear();
    const storedRegistry = (raw?.syncRegistry ?? {}) as Record<string, LegacyRegistryEntry>;
    for (const entry of Object.values(storedRegistry)) {
      if (!entry || typeof entry.path !== "string" || entry.path.length === 0) continue;
      const noteIds = Array.isArray(entry.noteIds)
        ? entry.noteIds.filter((noteId) => Number.isSafeInteger(noteId) && noteId > 0)
        : [];
      const existing = this.syncRegistry[entry.path];
      this.syncRegistry[entry.path] = {
        path: entry.path,
        noteIds: [...new Set([...(existing?.noteIds ?? []), ...noteIds])],
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
        deckName: entry.deckName,
        tags: entry.tags ?? entry.managedTags,
        noteHashes: {
          ...(existing?.noteHashes ?? {}),
          ...(entry.noteHashes ?? {})
        },
        ankiHashes: {
          ...(existing?.ankiHashes ?? {}),
          ...(entry.ankiHashes ?? {})
        },
        ankiModified: {
          ...(existing?.ankiModified ?? {}),
          ...(entry.ankiModified ?? {})
        }
      };
      for (const tag of entry.managedTags ?? []) this.legacyManagedTags.add(tag);
    }
    this.suspendedNoteIds = new Set(
      (raw?.suspendedNoteIds ?? []).filter((noteId) => Number.isSafeInteger(noteId) && noteId > 0)
    );
  }

  async saveSettings(): Promise<void> {
    this.infrastructurePromises.clear();
    const signature = this.buildPathFilterSignature();
    if (signature !== this.pathFilterSignature) {
      this.pathFilterSignature = signature;
      this.idIndexPromise = undefined;
      this.idsByPath.clear();
      void this.ensureIdIndex();
    }
    await this.savePluginData();
  }

  private buildPathFilterSignature(): string {
    return JSON.stringify({
      mode: this.settings.useIgnorePaths
        ? "ignore"
        : this.settings.useIncludePaths
          ? "include"
          : "all",
      ignore: normalizePathPatterns(this.settings.ignorePaths),
      include: normalizePathPatterns(this.settings.includePaths)
    });
  }

  private async savePluginData(): Promise<void> {
    const payload: StoredPluginData = {
      settings: {
        ...this.settings,
        ignorePaths: [...this.settings.ignorePaths],
        includePaths: [...this.settings.includePaths]
      },
      syncRegistry: Object.fromEntries(
        Object.entries(this.syncRegistry).map(([path, entry]) => [
          path,
          {
            ...entry,
            noteIds: [...entry.noteIds],
            noteHashes: entry.noteHashes ? { ...entry.noteHashes } : undefined,
            ankiHashes: entry.ankiHashes ? { ...entry.ankiHashes } : undefined,
            ankiModified: entry.ankiModified ? { ...entry.ankiModified } : undefined
          }
        ])
      ),
      suspendedNoteIds: [...this.suspendedNoteIds]
    };
    const save = this.saveChain.then(() => this.saveData(payload));
    this.saveChain = save.catch(() => undefined);
    await save;
  }

  /** True when the current path filter excludes this Vault-relative path. */
  private isExcluded(path: string): boolean {
    return !this.shouldProcessPath(path);
  }

  private shouldProcessPath(path: string): boolean {
    if (this.settings.useIgnorePaths) {
      return !isIgnoredPath(path, this.settings.ignorePaths);
    }
    if (this.settings.useIncludePaths) {
      return isIncludedPath(path, this.settings.includePaths);
    }
    return true;
  }

  private pathFilterMessage(path: string): string {
    if (this.settings.useIgnorePaths && isIgnoredPath(path, this.settings.ignorePaths)) {
      return "此文件在「忽略路径」中，不会同步。";
    }
    if (this.settings.useIncludePaths && !isIncludedPath(path, this.settings.includePaths)) {
      return "此文件不在「仅检测路径」中，不会同步。";
    }
    return "此文件已被路径筛选排除，不会同步。";
  }

  private scheduleSync(file: TFile): void {
    const scheduledPath = file.path;
    const previousTimer = this.syncTimers.get(scheduledPath);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);
    const timer = window.setTimeout(() => {
      this.syncTimers.delete(scheduledPath);
      const skipNoteIds = this.unresolvedConflicts.get(file.path);
      void this.runAutoSync(file, skipNoteIds);
    }, this.settings.autoSyncDelayMs);
    this.syncTimers.set(scheduledPath, timer);
  }

  private async runAutoSync(
    file: TFile,
    skipNoteIds?: ReadonlySet<number>
  ): Promise<void> {
    this.updateSyncProgress({
      active: true,
      direction: "one-way",
      stage: "自动同步",
      currentFile: file.path,
      completed: 0,
      total: 1
    });
    let completed = 0;
    let stage = "完成";
    try {
      await this.syncFile(file, false, false, { skipNoteIds });
      completed = 1;
    } catch {
      stage = "失败";
    } finally {
      this.updateSyncProgress({ active: false, stage, completed, currentFile: file.path });
    }
  }

  private async refreshIdIndexForFile(file: TFile): Promise<void> {
    const path = file.path;
    const refresh = (async () => {
      try {
        const source = await this.app.vault.cachedRead(file);
        if (file.path === path && this.app.vault.getAbstractFileByPath(path) === file) {
          this.idsByPath.set(path, collectMarkdownSyncIds(source));
        }
      } catch {
        // A delete or rename event will remove or relocate the index entry.
      }
    })();
    this.pendingIdRefreshes.set(path, refresh);
    try {
      await refresh;
    } finally {
      if (this.pendingIdRefreshes.get(path) === refresh) {
        this.pendingIdRefreshes.delete(path);
      }
    }
  }

  async syncActiveFile(showNotice: boolean): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("请先打开一个 Markdown 笔记。");
      return;
    }
    this.updateSyncProgress({
      active: true,
      direction: "one-way",
      stage: "准备",
      currentFile: file.path,
      completed: 0,
      total: 1
    });
    let completed = 0;
    let stage = "完成";
    try {
      await this.syncFile(file, showNotice, true);
      this.unresolvedConflicts.delete(file.path);
      completed = 1;
    } catch {
      stage = "失败";
      // syncFile already reports manual errors.
    } finally {
      this.updateSyncProgress({ active: false, stage, completed, currentFile: file.path });
    }
  }

  async syncBidirectionalActiveFile(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("请先打开一个 Markdown 笔记。");
      return;
    }
    this.updateSyncProgress({
      active: true,
      direction: "bidirectional",
      stage: "准备",
      currentFile: file.path,
      completed: 0,
      total: 1
    });
    let completed = 0;
    let stage = "完成";
    try {
      await this.syncBidirectionalFile(file, true, true);
      completed = 1;
    } catch {
      stage = "失败";
      // syncBidirectionalFile already reports manual errors.
    } finally {
      this.updateSyncProgress({ active: false, stage, completed, currentFile: file.path });
    }
  }

  private isTemplaterTemplate(source: string): boolean {
    const firstLine = source
      .split("\n")
      .find((line) => line.trim().length > 0) ?? "";
    return firstLine.trim().startsWith("<%");
  }

  private async previewActiveFile(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") return;
    try {
      const preview = await this.createSyncPreview(file);
      new SyncPreviewModal(this.app, preview).open();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`无法生成同步预览：${message}`, 8000);
    }
  }

  async createSyncPreview(file: TFile): Promise<SyncPreview> {
    if (this.isExcluded(file.path)) {
      return {
        filePath: file.path,
        enabled: false,
        deckName: this.settings.deckName,
        tags: [],
        created: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        total: 0,
        diagnostics: [{
          severity: "warning",
          message: this.pathFilterMessage(file.path)
        }],
        cards: []
      };
    }
    const source = await this.app.vault.read(file);
    if (this.isTemplaterTemplate(source)) {
      return {
        filePath: file.path,
        enabled: false,
        deckName: this.settings.deckName,
        tags: [],
        created: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        total: 0,
        diagnostics: [{
          severity: "warning",
          message: "这是 Templater 模板文件，不会同步。"
        }],
        cards: []
      };
    }
    const config = resolveNoteFileConfig(source, this.settings);
    const diagnostics = [
      ...diagnoseMarkdown(source),
      ...diagnoseFrontmatter(source)
    ];
    const document = parseDocument(source);
    const cards = document.cards.filter((card) => card.deckBlock !== null);
    const ignoredCards = document.cards.filter((card) => card.deckBlock === null);
    const ignoredNoteIds = new Set(
      ignoredCards.flatMap((card) => (card.ankiId ? [card.ankiId] : []))
    );
    const base: SyncPreview = {
      filePath: file.path,
      enabled: config.enabled,
      deckName: config.deckName,
      tags: config.tags,
      created: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      total: cards.length,
      diagnostics,
      cards: []
    };
    if (!base.enabled || diagnostics.some((item) => item.severity === "error")) return base;

    const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
    const previousEntry = this.syncRegistry[file.path];
    let noteInfoById = await this.fetchNoteInfos(
      client,
      [
        ...cards.flatMap((card) => (card.ankiId ? [card.ankiId] : [])),
        ...(previousEntry?.noteIds ?? [])
      ]
    );
    const initialSignatures = new Map<ParsedFlashcard, string>();
    for (const card of cards) {
      initialSignatures.set(card, cardContentSignature(card));
    }
    remapCardsByContent(
      cards,
      previousEntry?.noteHashes,
      initialSignatures,
      new Set(noteInfoById.keys()),
      ignoredNoteIds
    );
    noteInfoById = await this.fetchNoteInfos(
      client,
      cards.flatMap((card) => (card.ankiId ? [card.ankiId] : []))
    );
    const activeNoteIds = new Set<number>();

    for (const card of cards) {
      if (card.deletedInAnki) {
        base.unchanged += 1;
        base.cards.push({
          kind: card.kind,
          line: card.startLine + 1,
          status: "unchanged",
          frontHtml: "",
          backHtml: "已标记 Anki-Delete，不同步。"
        });
        continue;
      }
      const modelName = this.modelForCard(card);
      const fields = await this.buildFields(file, card, null);
      const frontHtml = card.kind === "cloze"
        ? fields.Text ?? ""
        : card.kind === "image-occlusion"
          ? this.buildImageOcclusionPreview(file, card, fields, false)
          : card.kind === "choice"
            ? this.buildChoicePreview(fields, false)
            : fields.Front ?? "";
      const backHtml = card.kind === "cloze"
        ? fields["Back Extra"] ?? ""
        : card.kind === "image-occlusion"
          ? this.buildImageOcclusionPreview(file, card, fields, true)
          : card.kind === "choice"
            ? this.buildChoicePreview(fields, true)
            : fields.Back ?? "";
      const noteInfo = card.ankiId ? noteInfoById.get(card.ankiId) : undefined;
      if (!noteInfo) {
        if (card.ankiId) {
          base.updated += 1;
          base.cards.push({ kind: card.kind, line: card.startLine + 1, status: "update", frontHtml, backHtml });
          base.diagnostics.push({
            severity: "warning",
            line: card.startLine + 1,
            message: "Anki note 已不存在，将按「Anki 中删除 note 后」设置处理。"
          });
        } else {
          base.created += 1;
          base.cards.push({ kind: card.kind, line: card.startLine + 1, status: "create", frontHtml, backHtml });
        }
        continue;
      }
      activeNoteIds.add(noteInfo.noteId);
      const missingTags = config.tags.filter((tag) => !noteInfo.tags.includes(tag));
      const obsoleteManagedTags = (previousEntry?.tags ?? []).filter(
        (tag) => !config.tags.includes(tag)
      );
      const unchanged =
        noteInfo.modelName === modelName &&
        noteMatchesFields(noteInfo, fields) &&
        missingTags.length === 0 &&
        obsoleteManagedTags.length === 0;
      if (unchanged) {
        base.unchanged += 1;
        base.cards.push({ kind: card.kind, line: card.startLine + 1, status: "unchanged", frontHtml, backHtml });
      } else {
        base.updated += 1;
        base.cards.push({ kind: card.kind, line: card.startLine + 1, status: "update", frontHtml, backHtml });
      }
    }
    base.removed = findStaleNoteIds(previousEntry?.noteIds ?? [], activeNoteIds)
      .filter((noteId) => !ignoredNoteIds.has(noteId)).length;
    return base;
  }

  /** Pull Anki-side edits first; the following push handles Obsidian edits. */
  private async pullAnkiChanges(file: TFile): Promise<PullSyncResult> {
    this.updateSyncProgress({ stage: "拉取 Anki", currentFile: file.path });
    const result = EMPTY_PULL_RESULT();
    if (this.syncingFiles.has(file)) {
      throw new Error("此笔记已有同步任务正在进行，请稍后重试。");
    }
    this.syncingFiles.add(file);
    try {
      let source = await this.app.vault.read(file);
      if (this.isTemplaterTemplate(source)) return result;
      const config = resolveNoteFileConfig(source, this.settings);
      if (!config.enabled) return result;
      const diagnostics = [
        ...diagnoseMarkdown(source),
        ...diagnoseFrontmatter(source),
        ...(await this.getCrossFileDiagnostics(file.path, source))
      ];
      const error = diagnostics.find((item) => item.severity === "error");
      if (error) throw new Error(error.message);

      let document = parseDocument(source);
      let cards = document.cards.filter((card) => card.deckBlock !== null);
      const ignoredCards = document.cards.filter((card) => card.deckBlock === null);
      const previousEntry = this.syncRegistry[file.path];
      const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
      let noteInfoById = await this.fetchNoteInfos(client, [
        ...cards.map((card) => card.ankiId),
        ...(previousEntry?.noteIds ?? [])
      ]);

      // Keep positional block markers aligned before using IDs for reverse edits.
      const signatures = new Map<ParsedFlashcard, string>();
      for (const card of cards) signatures.set(card, cardContentSignature(card));
      const originalIds = new Map(cards.map((card) => [card, card.ankiId]));
      remapCardsByContent(
        cards,
        previousEntry?.noteHashes,
        signatures,
        new Set(noteInfoById.keys()),
        new Set(ignoredCards.flatMap((card) => card.ankiId ? [card.ankiId] : []))
      );
      const remappedAssignments = cards.flatMap((card) =>
        card.ankiId !== null && originalIds.get(card) !== card.ankiId
          ? [{ card, noteId: card.ankiId }]
          : []
      );
      if (remappedAssignments.length > 0) {
        source = await this.app.vault.process(file, (current) =>
          applyAnkiIdMarkers(current, remappedAssignments, false).markdown
        );
        document = parseDocument(source);
        cards = document.cards.filter((card) => card.deckBlock !== null);
        noteInfoById = await this.fetchNoteInfos(client, cards.map((card) => card.ankiId));
      }

      const registeredNoteIds = new Set(previousEntry?.noteIds ?? []);
      const linkedCards = cards.filter(
        (card) => card.ankiId !== null && !card.deletedInAnki
      );
      result.total = linkedCards.length;
      const pendingUpdates: PulledCardUpdate[] = [];
      const decisions = new Map<number, {
        card: ParsedFlashcard;
        note: AnkiNoteInfo;
        localHash: string;
        ankiHash: string;
        decision: ReturnType<typeof decideCardSync>;
      }>();

      for (const card of linkedCards) {
        const noteId = card.ankiId as number;
        const note = noteInfoById.get(noteId);
        if (!note) {
          result.missing += 1;
          continue;
        }
        if (this.isForeignNote(note, file, registeredNoteIds)) {
          throw new Error(
            `Anki-ID ${noteId} 指向另一份笔记创建的 Anki 卡片；已停止双向同步以避免覆盖。`
          );
        }

        const localFields = await this.buildFields(file, card, client);
        const localHash = cardContentSignature(card);
        const modelName = this.modelForCard(card);
        const localAnkiHash = ankiFieldsContentSignature(modelName, card.kind, localFields);
        const ankiHash = ankiNoteContentSignature(note, card.kind);
        const key = String(noteId);
        const decision = decideCardSync({
          // Generated source links, decks, and tags are Obsidian-controlled
          // metadata, not reverse-sync content conflicts.
          fieldsMatch: localAnkiHash === ankiHash,
          localHash,
          ankiHash,
          previousLocalHash: previousEntry?.noteHashes?.[key],
          previousAnkiHash: previousEntry?.ankiHashes?.[key],
          previousAnkiModified: previousEntry?.ankiModified?.[key],
          ankiModified: note.mod,
          registryUpdatedAt: previousEntry?.updatedAt,
          conflictPolicy: this.settings.bidirectionalConflictPolicy
        });
        decisions.set(noteId, { card, note, localHash, ankiHash, decision });

        if (decision === "unchanged") {
          result.unchanged += 1;
        } else if (decision === "conflict") {
          result.conflicts += 1;
          result.conflictNoteIds.push(noteId);
        } else if (decision === "pull") {
          try {
            const markdown = this.ankiNoteToMarkdown(card, note, localFields);
            if (!isValidPulledCardMarkdown(card.kind, markdown)) {
              throw new Error("Anki 内容无法安全转换回原题型");
            }
            pendingUpdates.push({ noteId, markdown });
          } catch {
            // Unsupported or invalid reverse content stays conflicted so the
            // push phase cannot silently erase the Anki-side edit.
            result.conflicts += 1;
            result.conflictNoteIds.push(noteId);
          }
        }
      }

      let appliedNoteIds: number[] = [];
      if (pendingUpdates.length > 0) {
        source = await this.app.vault.process(file, (current) => {
          const update = applyPulledCardUpdates(current, pendingUpdates);
          appliedNoteIds = update.appliedNoteIds;
          return update.markdown;
        });
      }
      result.updated = appliedNoteIds.length;
      const applied = new Set(appliedNoteIds);
      for (const update of pendingUpdates) {
        if (!applied.has(update.noteId) && !result.conflictNoteIds.includes(update.noteId)) {
          result.conflicts += 1;
          result.conflictNoteIds.push(update.noteId);
        }
      }

      const updatedDocument = parseDocument(source);
      const updatedCards = new Map(
        updatedDocument.cards.flatMap((card) =>
          card.ankiId !== null ? [[card.ankiId, card] as const] : []
        )
      );
      const nextNoteHashes = { ...(previousEntry?.noteHashes ?? {}) };
      const nextAnkiHashes = { ...(previousEntry?.ankiHashes ?? {}) };
      const nextAnkiModified = { ...(previousEntry?.ankiModified ?? {}) };
      for (const [noteId, state] of decisions) {
        const key = String(noteId);
        const shouldStoreLocal = state.decision === "unchanged" ||
          state.decision === "conflict" ||
          result.conflictNoteIds.includes(noteId);
        if (applied.has(noteId)) {
          const updatedCard = updatedCards.get(noteId);
          if (updatedCard) nextNoteHashes[key] = cardContentSignature(updatedCard);
        } else if (shouldStoreLocal) {
          nextNoteHashes[key] = state.localHash;
        }
        // A local-only edit keeps its old local baseline until the push phase;
        // every inspected remote snapshot is safe to record, including conflicts.
        nextAnkiHashes[key] = state.ankiHash;
        if (typeof state.note.mod === "number") nextAnkiModified[key] = state.note.mod;
      }

      const registryNoteIds = [...new Set([
        ...(previousEntry?.noteIds ?? []),
        ...linkedCards.map((card) => card.ankiId as number)
      ])];
      if (registryNoteIds.length > 0 || previousEntry) {
        this.syncRegistry[file.path] = {
          path: file.path,
          noteIds: registryNoteIds,
          updatedAt: Date.now(),
          deckName: config.deckName,
          tags: config.tags,
          noteHashes: nextNoteHashes,
          ankiHashes: nextAnkiHashes,
          ankiModified: nextAnkiModified
        };
        await this.savePluginData();
      }
      this.idsByPath.set(file.path, collectMarkdownSyncIds(source));
      return result;
    } finally {
      this.syncingFiles.delete(file);
      const deletedPath = this.deletedDuringSync.get(file);
      if (deletedPath) {
        this.deletedDuringSync.delete(file);
        await this.handleDeletedFile(deletedPath);
      } else if (
        this.pendingSyncFiles.delete(file) &&
        this.app.vault.getAbstractFileByPath(file.path) === file
      ) {
        this.scheduleSync(file);
      }
    }
  }

  async syncBidirectionalFile(
    file: TFile,
    showNotice: boolean,
    confirmDelete: boolean
  ): Promise<SyncResult> {
    if (this.isExcluded(file.path)) {
      if (showNotice) new Notice(this.pathFilterMessage(file.path));
      return EMPTY_RESULT();
    }
    try {
      const pulled = await this.pullAnkiChanges(file);
      let unresolvedNoteIds = pulled.conflictNoteIds;
      if (unresolvedNoteIds.length > 0) {
        this.unresolvedConflicts.set(file.path, new Set(unresolvedNoteIds));
      }
      let conflictPulls = 0;
      if (confirmDelete && unresolvedNoteIds.length > 0) {
        // Keep automatic one-way sync out of the file while the user compares
        // versions. The immediate push below reads all edits made in the modal.
        this.syncingFiles.add(file);
        this.updateSyncProgress({ stage: "等待冲突处理", currentFile: file.path });
        try {
          const resolution = await this.resolveConflictsInteractively(file, unresolvedNoteIds);
          unresolvedNoteIds = resolution.unresolvedNoteIds;
          conflictPulls = resolution.pulled;
        } finally {
          this.syncingFiles.delete(file);
        }
      }

      const scheduled = this.syncTimers.get(file.path);
      if (scheduled !== undefined) window.clearTimeout(scheduled);
      this.syncTimers.delete(file.path);
      this.pendingSyncFiles.delete(file);
      const result = await this.syncFile(file, false, confirmDelete, {
        skipNoteIds: new Set(unresolvedNoteIds)
      });
      result.pulled = pulled.updated + conflictPulls;
      result.conflicts = unresolvedNoteIds.length;
      if (unresolvedNoteIds.length > 0) {
        this.unresolvedConflicts.set(file.path, new Set(unresolvedNoteIds));
      } else {
        this.unresolvedConflicts.delete(file.path);
      }
      const summary = `新增 ${result.created}、Obsidian→Anki ${result.updated}、Anki→Obsidian ${result.pulled}、不变 ${result.unchanged}、冲突 ${result.conflicts}、暂停 ${result.suspended}、待删除 ${result.pending}、删除 ${result.deleted}、Anki删除 ${result.ankiDeleted}`;
      this.lastSyncSummary = `上次双向同步 ${file.basename}：${summary}`;
      if (showNotice) {
        const conflictHint = result.conflicts > 0
          ? `；${result.conflicts} 张卡片仍未解决，下次双向同步可继续处理`
          : "";
        new Notice(`双向同步完成：${summary}${conflictHint}`, 10000);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastSyncSummary = `上次双向同步失败：${message}`;
      if (showNotice) new Notice(`双向同步失败：${message}`, 10000);
      throw error;
    }
  }

  private ankiHtmlToMarkdown(html: string, removeSource = false): string {
    const fragment = sanitizeHTMLToDom(html);
    if (removeSource) {
      for (const source of Array.from(fragment.querySelectorAll(".obsidian-source"))) {
        source.remove();
      }
    }
    return htmlToMarkdown(fragment).trim();
  }

  private ankiNoteToMarkdown(
    card: ParsedFlashcard,
    note: AnkiNoteInfo,
    localFields: Record<string, string>
  ): string {
    const field = (name: string): string => noteFieldValue(note, name) ?? "";
    if (card.kind === "cloze") return this.ankiHtmlToMarkdown(field("Text"));
    if (card.kind === "basic" || card.kind === "plain") {
      const questionPrefix = card.kind === "basic" ? "QC: " : "Q: ";
      const answerPrefix = card.kind === "basic" ? "AC: " : "A: ";
      return `${questionPrefix}${this.ankiHtmlToMarkdown(field("Front"))}\n` +
        `${answerPrefix}${this.ankiHtmlToMarkdown(field("Back"), true)}`;
    }
    if (card.kind === "choice") {
      const remoteMode = field("Mode");
      const mode = remoteMode
        ? remoteMode === "single" ? "S" : "M"
        : card.mode === "single" ? "S" : "M";
      const lines = [
        `Q${mode}: ${this.ankiHtmlToMarkdown(field("Question"))}`
      ];
      const options = sanitizeHTMLToDom(field("Options"));
      for (const option of Array.from(options.querySelectorAll<HTMLElement>(".choice-option"))) {
        const content = option.querySelector<HTMLElement>(".choice-option-content");
        if (!content) throw new Error("选择题选项缺少内容");
        const markdown = htmlToMarkdown(content).trim().replaceAll("\n", "<br>");
        lines.push(`- [${option.dataset.correct === "true" ? "-" : " "}] ${markdown}`);
      }
      const explanation = this.ankiHtmlToMarkdown(field("Explanation"));
      if (explanation) lines.push(`E: ${explanation}`);
      return lines.join("\n");
    }

    if (card.kind !== "image-occlusion") throw new Error("不支持的卡片类型");
    const localImage = sanitizeHTMLToDom(localFields.Image ?? "").querySelector("img")?.getAttribute("src");
    const remoteImage = sanitizeHTMLToDom(field("Image")).querySelector("img")?.getAttribute("src");
    if (!remoteImage) throw new Error("图像遮挡卡片缺少图片");
    let imageMarkdown = card.imageMarkdown;
    if (localImage !== remoteImage) {
      if (!/^https?:\/\//i.test(remoteImage)) {
        throw new Error("暂不支持从 Anki 导入新的本地遮挡图片");
      }
      imageMarkdown = `![](${remoteImage})`;
    }
    const lines = [`IO: ${imageMarkdown}`];
    const masks = sanitizeHTMLToDom(field("Mask"));
    for (const mask of Array.from(masks.querySelectorAll<HTMLElement>(".image-occlusion-mask"))) {
      const values = [mask.style.left, mask.style.top, mask.style.width, mask.style.height]
        .map((value) => Number.parseFloat(value));
      if (values.some((value) => !Number.isFinite(value))) throw new Error("无效的遮罩样式");
      lines.push(`<!-- MASK: ${values.map((value) => String(Number(value.toFixed(6)))).join(",")} -->`);
    }
    const answer = this.ankiHtmlToMarkdown(field("Answer"));
    if (answer) lines.push(`A: ${answer}`);
    return lines.join("\n");
  }

  private async resolveConflictsInteractively(
    file: TFile,
    noteIds: number[]
  ): Promise<InteractiveConflictResult> {
    const source = await this.app.vault.read(file);
    const document = parseDocument(source);
    const lines = source.split("\n");
    const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
    const notes = await this.fetchNoteInfos(client, noteIds);
    const items: ConflictResolutionItem[] = [];

    for (const noteId of noteIds) {
      const card = document.cards.find((candidate) =>
        candidate.deckBlock !== null && candidate.ankiId === noteId
      );
      const note = notes.get(noteId);
      if (!card || !note) continue;
      const localFields = await this.buildFields(file, card, client);
      const remoteFields = Object.fromEntries(
        Object.keys(note.fields ?? {}).map((name) => [name, noteFieldValue(note, name) ?? ""])
      );
      let ankiMarkdown = "";
      let ankiError: string | undefined;
      try {
        ankiMarkdown = this.ankiNoteToMarkdown(card, note, localFields);
        if (!isValidPulledCardMarkdown(card.kind, ankiMarkdown)) {
          throw new Error("Anki 内容无法安全转换回原题型");
        }
      } catch (error) {
        ankiError = error instanceof Error ? error.message : String(error);
      }
      items.push({
        noteId,
        kind: card.kind,
        line: card.startLine + 1,
        obsidianHtml: this.buildConflictPreviewHtml(file, card, localFields, true),
        ankiHtml: this.buildConflictPreviewHtml(file, card, remoteFields, false),
        obsidianMarkdown: lines.slice(card.startLine, card.endLine + 1).join("\n"),
        ankiMarkdown,
        ankiError
      });
    }

    if (items.length === 0) return { pulled: 0, unresolvedNoteIds: noteIds };
    const resolutions = await chooseConflictResolutions(this.app, file.path, items);
    const updates = items.flatMap((item) =>
      resolutions.get(item.noteId) === "anki" && !item.ankiError
        ? [{ noteId: item.noteId, markdown: item.ankiMarkdown }]
        : []
    );
    let appliedNoteIds: number[] = [];
    if (updates.length > 0) {
      await this.app.vault.process(file, (current) => {
        const update = applyPulledCardUpdates(current, updates);
        appliedNoteIds = update.appliedNoteIds;
        return update.markdown;
      });
    }
    const unresolvedNoteIds = unresolvedConflictNoteIds(
      noteIds,
      resolutions,
      new Set(appliedNoteIds)
    );
    return { pulled: appliedNoteIds.length, unresolvedNoteIds };
  }

  private buildConflictPreviewHtml(
    file: TFile,
    card: ParsedFlashcard,
    fields: Record<string, string>,
    localImage: boolean
  ): string {
    if (card.kind === "image-occlusion") {
      return this.buildImageOcclusionPreview(file, card, fields, true, localImage);
    }
    if (card.kind === "cloze") return fields.Text ?? "";
    if (card.kind === "choice") return this.buildChoicePreview(fields, true);
    const preview = createDiv();
    preview.createDiv({ cls: "anki-sync-conflict-front" })
      .append(sanitizeHTMLToDom(fields.Front ?? ""));
    preview.createEl("hr");
    preview.createDiv({ cls: "anki-sync-conflict-back" })
      .append(sanitizeHTMLToDom(fields.Back ?? ""));
    return preview.innerHTML;
  }

  async syncFile(
    file: TFile,
    showNotice: boolean,
    confirmDelete: boolean,
    options: SyncFileOptions = {}
  ): Promise<SyncResult> {
    if (this.isExcluded(file.path)) {
      if (showNotice) new Notice(this.pathFilterMessage(file.path));
      return EMPTY_RESULT();
    }
    if (this.syncingFiles.has(file)) {
      this.pendingSyncFiles.add(file);
      return EMPTY_RESULT();
    }
    this.syncingFiles.add(file);
    this.updateSyncProgress({ stage: "推送 Obsidian", currentFile: file.path });

    let assignments: AnkiIdAssignment[] = [];
    try {
      let source = await this.app.vault.read(file);
      if (this.isTemplaterTemplate(source)) {
        if (showNotice) new Notice("这是 Templater 模板文件，不会同步到 Anki。");
        return EMPTY_RESULT();
      }
      let config = resolveNoteFileConfig(source, this.settings);
      if (!config.enabled) {
        if (showNotice) new Notice("此笔记已设置 anki-sync: false，不会同步。");
        return EMPTY_RESULT();
      }

      const diagnostics = [
        ...diagnoseMarkdown(source),
        ...diagnoseFrontmatter(source),
        ...(await this.getCrossFileDiagnostics(file.path, source))
      ];
      const errors = diagnostics.filter((item) => item.severity === "error");
      if (errors.length > 0) {
        throw new Error(errors[0]?.message ?? "笔记内容无法安全同步。");
      }

      let document = parseDocument(source);
      const allCards = document.cards;
      let cards = allCards.filter((card) => card.deckBlock !== null);
      let ignoredCards = allCards.filter((card) => card.deckBlock === null);
      const previousEntry = this.syncRegistry[file.path];
      if (
        allCards.length === 0 &&
        (previousEntry?.noteIds.length ?? 0) > 0 &&
        looksLikeCardContent(source)
      ) {
        throw new Error(
          "检测到题目语法，但没有解析出有效卡片；已停止同步以避免移除现有 Anki 卡片。请检查区块标记或题目格式。"
        );
      }
      if (ignoredCards.length > 0 && showNotice) {
        new Notice(
          `检测到 ${ignoredCards.length} 张 Anki 区块外题目，已忽略；请用 Anki_START / Anki_END 包裹。`,
          8000
        );
      }
      this.idsByPath.set(file.path, collectMarkdownSyncIds(source));

      const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
      await this.ensureInfrastructure(client, config, cards);

      let noteInfoById = await this.fetchNoteInfos(
        client,
        [
          ...cards.flatMap((card) => (card.ankiId ? [card.ankiId] : [])),
          ...(previousEntry?.noteIds ?? [])
        ]
      );
      await this.adoptLegacyNotes(client, document, cards, file, noteInfoById);
      noteInfoById = await this.fetchNoteInfos(
        client,
        [
          ...cards.flatMap((card) => (card.ankiId ? [card.ankiId] : [])),
          ...(previousEntry?.noteIds ?? [])
        ]
      );

      // If a block's positional markers shifted, match cards back to their
      // original notes by content before any note is created or updated.
      const initialSignatures = new Map<ParsedFlashcard, string>();
      for (const card of cards) {
        initialSignatures.set(card, cardContentSignature(card));
      }
      remapCardsByContent(
        cards,
        previousEntry?.noteHashes,
        initialSignatures,
        new Set(noteInfoById.keys()),
        new Set(
          ignoredCards.flatMap((card) => (card.ankiId ? [card.ankiId] : []))
        )
      );
      noteInfoById = await this.fetchNoteInfos(
        client,
        cards.flatMap((card) => (card.ankiId ? [card.ankiId] : []))
      );
      // Notes deleted in Anki: apply the configured Obsidian-side action
      // before preparing active cards, then re-parse the updated Markdown.
      const cardsWithNoteIds = cards.filter(
        (card) => card.ankiId !== null && !card.deletedInAnki
      );
      const missingNoteIds = new Set<number>(
        cardsWithNoteIds
          .filter((card) => !noteInfoById.has(card.ankiId as number))
          .map((card) => card.ankiId as number)
      );
      let ankiDeletedCount = 0;
      if (missingNoteIds.size > 0) {
        if (
          cardsWithNoteIds.length > 1 &&
          missingNoteIds.size === cardsWithNoteIds.length
        ) {
          if (!confirmDelete) {
            throw new Error(
              "所有带 Anki-ID 的 note 在 Anki 中都不存在；自动同步已停止，避免批量修改 Obsidian 卡片。请手动同步并确认。"
            );
          }
          const proceed = await confirmDestructiveAction(
            this.app,
            "Anki 中找不到这些卡片",
            `本笔记的 ${cardsWithNoteIds.length} 张卡片在 Anki 中都不存在。可能是你在 Anki 中删除了它们，也可能连接到了错误的 Anki 配置。是否按当前「Anki 中删除 note 后」设置处理 Obsidian 题目？`,
            "按设置处理"
          );
          if (!proceed) {
            throw new Error("已取消处理 Anki 中已删除的卡片。");
          }
        }
        const applyDeleteAction = (value: string): ReturnType<typeof markAnkiDeletedCards> =>
          this.settings.ankiDeleteAction === "delete"
            ? removeAnkiDeletedCards(value, missingNoteIds)
            : markAnkiDeletedCards(value, missingNoteIds);
        const deletionUpdate = applyDeleteAction(source);
        ankiDeletedCount = deletionUpdate.count;
        if (deletionUpdate.changed) {
          source = await this.app.vault.process(file, (current) =>
            applyDeleteAction(current).markdown
          );
          document = parseDocument(source);
          cards = document.cards.filter((card) => card.deckBlock !== null);
          ignoredCards = document.cards.filter((card) => card.deckBlock === null);
          this.idsByPath.set(file.path, collectMarkdownSyncIds(source));
          const postDiagnostics = [
            ...diagnoseMarkdown(source),
            ...diagnoseFrontmatter(source)
          ];
          const postError = postDiagnostics.find((item) => item.severity === "error");
          if (postError) {
            throw new Error(postError.message);
          }
        }
      }

      const registeredNoteIds = new Set(this.syncRegistry[file.path]?.noteIds ?? []);
      for (const card of cards) {
        if (!card.ankiId) continue;
        const noteInfo = noteInfoById.get(card.ankiId);
        if (!noteInfo) continue;
        if (this.isForeignNote(noteInfo, file, registeredNoteIds)) {
          throw new Error(
            `Anki-ID ${card.ankiId} 指向另一份笔记创建的 Anki 卡片；已停止同步以避免覆盖。`
          );
        }
      }

      const skippedCards = cards.filter(
        (card) =>
          !card.deletedInAnki &&
          card.ankiId !== null &&
          options.skipNoteIds?.has(card.ankiId)
      );
      const syncableCards = cards.filter(
        (card) => !card.deletedInAnki && !skippedCards.includes(card)
      );
      const preparedCards: PreparedCard[] = [];
      for (let index = 0; index < syncableCards.length; index += 1) {
        const card = syncableCards[index] as ParsedFlashcard;
        preparedCards.push({
          card,
          fields: await this.buildFields(file, card, client),
          modelName: this.modelForCard(card),
          signature: cardContentSignature(card)
        });
      }

      const result = EMPTY_RESULT();
      result.total = syncableCards.length + skippedCards.length;
      result.ankiDeleted = ankiDeletedCount;
      result.conflicts = skippedCards.length;
      const previousNoteIds = new Set(previousEntry?.noteIds ?? []);
      const activeNoteIds = new Set<number>();
      const nextNoteHashes: Record<string, string> = {};
      const nextAnkiHashes: Record<string, string> = {};
      const nextAnkiModified: Record<string, number> = {};
      for (const card of skippedCards) {
        const noteId = card.ankiId as number;
        activeNoteIds.add(noteId);
        nextNoteHashes[String(noteId)] = cardContentSignature(card);
        const info = noteInfoById.get(noteId);
        if (info) {
          nextAnkiHashes[String(noteId)] = ankiNoteContentSignature(info, card.kind);
          if (typeof info.mod === "number") nextAnkiModified[String(noteId)] = info.mod;
        } else {
          const previousHash = previousEntry?.ankiHashes?.[String(noteId)];
          const previousModified = previousEntry?.ankiModified?.[String(noteId)];
          if (previousHash) nextAnkiHashes[String(noteId)] = previousHash;
          if (typeof previousModified === "number") {
            nextAnkiModified[String(noteId)] = previousModified;
          }
        }
      }
      const deckChanged = previousEntry?.deckName !== config.deckName;

      for (const { card, fields, modelName, signature } of preparedCards) {
        const currentNoteId = card.ankiId;
        const currentInfo = currentNoteId ? noteInfoById.get(currentNoteId) : undefined;
        const noteInfo = currentInfo && currentInfo.noteId === currentNoteId
          ? currentInfo
          : undefined;

        if (!noteInfo && currentNoteId) {
          // The note disappeared after the deletion check ran; leave the
          // Obsidian marker untouched and do not create a duplicate note.
          continue;
        }

        if (!noteInfo) {
          const noteId = await client.addNote({
            deckName: config.deckName,
            modelName,
            fields,
            tags: config.tags,
            options: { allowDuplicate: true }
          });
          assignments.push({ card, noteId });
          activeNoteIds.add(noteId);
          nextNoteHashes[String(noteId)] = signature;
          nextAnkiHashes[String(noteId)] = ankiFieldsContentSignature(
            modelName,
            card.kind,
            fields
          );
          nextAnkiModified[String(noteId)] = Math.floor(Date.now() / 1000);
          result.created += 1;
          continue;
        }

        if (noteInfo.modelName !== modelName) {
          const replacementId = await client.addNote({
            deckName: config.deckName,
            modelName,
            fields,
            tags: config.tags,
            options: { allowDuplicate: true }
          });
          await client.deleteNotes([noteInfo.noteId]);
          this.suspendedNoteIds.delete(noteInfo.noteId);
          assignments.push({ card, noteId: replacementId });
          activeNoteIds.add(replacementId);
          nextNoteHashes[String(replacementId)] = signature;
          nextAnkiHashes[String(replacementId)] = ankiFieldsContentSignature(
            modelName,
            card.kind,
            fields
          );
          nextAnkiModified[String(replacementId)] = Math.floor(Date.now() / 1000);
          result.updated += 1;
          continue;
        }

        await this.restoreIfPluginSuspended(client, noteInfo);
        const fieldsMatch = noteMatchesFields(noteInfo, fields);
        const missingTags = config.tags.filter((tag) => !noteInfo.tags.includes(tag));
        const obsoleteManagedTags = (previousEntry?.tags ?? []).filter(
          (tag) => !config.tags.includes(tag)
        );
        const legacyTags = obsoletePluginTags(
          noteInfo.tags,
          this.legacyManagedTags,
          config.tags
        );
        const tagsToRemove = [...new Set([...obsoleteManagedTags, ...legacyTags])];
        const tagChanges = missingTags.length > 0 || tagsToRemove.length > 0;
        if (fieldsMatch && !deckChanged && !tagChanges) {
          result.unchanged += 1;
        } else {
          if (!fieldsMatch) await client.updateNote(noteInfo.noteId, fields);
          if (!fieldsMatch || deckChanged) {
            await client.changeDeck(noteInfo.cards, config.deckName);
          }
          if (tagsToRemove.length > 0) {
            await client.removeTags([noteInfo.noteId], tagsToRemove);
          }
          if (missingTags.length > 0) {
            await client.addTags([noteInfo.noteId], missingTags);
          }
          result.updated += 1;
        }
        nextNoteHashes[String(noteInfo.noteId)] = signature;
        nextAnkiHashes[String(noteInfo.noteId)] = fieldsMatch
          ? ankiNoteContentSignature(noteInfo, card.kind)
          : ankiFieldsContentSignature(modelName, card.kind, fields);
        nextAnkiModified[String(noteInfo.noteId)] = fieldsMatch
          ? noteInfo.mod ?? previousEntry?.ankiModified?.[String(noteInfo.noteId)] ?? Math.floor(Date.now() / 1000)
          : Math.floor(Date.now() / 1000);
        assignments.push({ card, noteId: noteInfo.noteId });
        activeNoteIds.add(noteInfo.noteId);
      }

      const markerUpdate = applyAnkiIdMarkers(source, assignments, true);
      source = markerUpdate.changed
        ? await this.app.vault.process(file, (current) =>
          applyAnkiIdMarkers(current, assignments, true).markdown
        )
        : source;
      this.idsByPath.set(file.path, collectMarkdownSyncIds(source));

      const retainedNoteIds = ignoredCards.flatMap((card) =>
        card.ankiId ? [card.ankiId] : []
      );
      const retainedNoteIdSet = new Set(retainedNoteIds);
      const knownNoteIds = new Set<number>([
        ...previousNoteIds,
        ...cards.flatMap((card) => (card.ankiId ? [card.ankiId] : []))
      ]);
      const staleNoteIds = findStaleNoteIds(knownNoteIds, activeNoteIds).filter(
        (noteId) => !retainedNoteIdSet.has(noteId)
      );
      const pendingNoteIds = await this.handleRemovedNotes(
        client,
        staleNoteIds,
        result,
        confirmDelete,
        file.path
      );

      const previousHashes = previousEntry?.noteHashes ?? {};
      for (const noteId of [...pendingNoteIds, ...retainedNoteIds]) {
        const hash = previousHashes[String(noteId)];
        if (hash) nextNoteHashes[String(noteId)] = hash;
        const ankiHash = previousEntry?.ankiHashes?.[String(noteId)];
        if (ankiHash) nextAnkiHashes[String(noteId)] = ankiHash;
        const ankiModified = previousEntry?.ankiModified?.[String(noteId)];
        if (typeof ankiModified === "number") {
          nextAnkiModified[String(noteId)] = ankiModified;
        }
      }
      const registryNoteIds = [
        ...new Set([...activeNoteIds, ...pendingNoteIds, ...retainedNoteIds])
      ];
      if (registryNoteIds.length > 0 || previousEntry) {
        this.syncRegistry[file.path] = {
          path: file.path,
          noteIds: registryNoteIds,
          updatedAt: Date.now(),
          deckName: config.deckName,
          tags: config.tags,
          noteHashes: nextNoteHashes,
          ankiHashes: nextAnkiHashes,
          ankiModified: nextAnkiModified
        };
      } else {
        delete this.syncRegistry[file.path];
      }
      await this.savePluginData();

      this.lastSyncSummary = `上次同步 ${file.basename}：新增 ${result.created}、更新 ${result.updated}、不变 ${result.unchanged}、暂停 ${result.suspended}、待删除 ${result.pending}、删除 ${result.deleted}、Anki删除 ${result.ankiDeleted}`;
      if (showNotice) {
        new Notice(
          `Anki 同步完成：新增 ${result.created}、更新 ${result.updated}、不变 ${result.unchanged}、暂停 ${result.suspended}、待删除 ${result.pending}、删除 ${result.deleted}、Anki删除 ${result.ankiDeleted}`,
          8000
        );
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (assignments.length > 0) {
        // Notes created before the failure still need their Anki-ID markers,
        // otherwise the next sync would create duplicates.
        try {
          const current = await this.app.vault.read(file);
          const updated = applyAnkiIdMarkers(current, assignments, false);
          if (updated.changed) {
            await this.app.vault.process(file, (source) =>
              applyAnkiIdMarkers(source, assignments, false).markdown
            );
          }
        } catch {
          // Keep the original error; the markers can be rewritten next time.
        }
      }
      this.lastSyncSummary = `上次同步失败：${message}`;
      if (showNotice) new Notice(`Anki 同步失败：${message}`, 8000);
      console.error("Anki Flashcard Sync", error);
      throw error;
    } finally {
      assignments = [];
      this.syncingFiles.delete(file);
      const deletedPath = this.deletedDuringSync.get(file);
      if (deletedPath) {
        this.deletedDuringSync.delete(file);
        await this.handleDeletedFile(deletedPath);
        if (file.path !== deletedPath) await this.handleDeletedFile(file.path);
      } else if (
        this.pendingSyncFiles.delete(file) &&
        this.app.vault.getAbstractFileByPath(file.path) === file
      ) {
        this.scheduleSync(file);
      }
    }
  }

  /**
   * A note whose source link points at another existing note is treated as
   * foreign. Stale links left by a rename are tolerated, and notes registered
   * for this file are always trusted.
   */
  private isForeignNote(
    noteInfo: AnkiNoteInfo,
    file: TFile,
    registeredNoteIds: ReadonlySet<number>
  ): boolean {
    if (registeredNoteIds.has(noteInfo.noteId)) return false;
    if (
      classifyNoteOwnership(noteInfo, file.path, this.app.vault.getName()) !== "foreign"
    ) {
      return false;
    }
    // A moved card keeps its Anki-ID: the new note may take ownership once the
    // old note no longer lists that ID.
    return this.noteClaimedByOtherFile(noteInfo, file.path);
  }

  /** True when another existing Markdown note still references this note ID. */
  private noteClaimedByOtherFile(noteInfo: AnkiNoteInfo, path: string): boolean {
    const expectedPath = normalizeVaultPath(path);
    return noteSourceLinks(noteInfo).some((link) => {
      if (!link.file) return false;
      const linkedPath = normalizeVaultPath(link.file);
      if (!linkedPath || linkedPath === expectedPath) return false;
      if (!(this.app.vault.getAbstractFileByPath(link.file) instanceof TFile)) return false;
      return (this.idsByPath.get(link.file)?.ankiIds ?? []).includes(noteInfo.noteId);
    });
  }

  /** True when the note's source link points at another Markdown note that exists. */
  private notePointsAtExistingOtherFile(
    noteInfo: AnkiNoteInfo,
    path: string
  ): boolean {
    const expectedPath = normalizeVaultPath(path);
    return noteSourceLinks(noteInfo).some((link) => {
      if (!link.file) return false;
      const linkedPath = normalizeVaultPath(link.file);
      if (!linkedPath || linkedPath === expectedPath) return false;
      return this.app.vault.getAbstractFileByPath(link.file) instanceof TFile;
    });
  }

  /**
   * AnkiConnect's deleteNotes does not call startEditing/stopEditing in every
   * build, leaving Anki's browser showing a stale note list. A no-op tag
   * removal forces the edit/reset cycle so the deletion is visible immediately.
   */
  private async refreshAnkiUi(client: AnkiConnectClient): Promise<void> {
    // A reload both commits the deletion to Anki's collection and refreshes
    // every open Anki window, so the removed note cannot linger in the browser.
    try {
      await client.invoke("reloadCollection");
      return;
    } catch {
      // Older AnkiConnect builds may not expose reloadCollection.
    }
    try {
      await client.invoke("removeTags", { notes: [], tags: "anki_sync_refresh" });
    } catch {
      // UI refresh is best-effort; deletion verification still runs.
    }
  }

  private async verifyNotesDeleted(
    client: AnkiConnectClient,
    noteIds: number[]
  ): Promise<void> {
    const infos = await client.notesInfo(noteIds);
    const remaining = infos
      .filter(
        (info) => info && typeof info.noteId === "number" && info.noteId > 0
      )
      .map((info) => info.noteId);
    if (remaining.length > 0) {
      throw new Error(
        `Anki note 删除后仍然存在：${[...new Set(remaining)].join("、")}`
      );
    }
  }

  private async fetchNoteInfos(
    client: AnkiConnectClient,
    noteIds: Array<number | null>
  ): Promise<Map<number, AnkiNoteInfo>> {
    const ids = [
      ...new Set(
        noteIds.filter(
          (noteId): noteId is number =>
            typeof noteId === "number" && Number.isSafeInteger(noteId) && noteId > 0
        )
      )
    ];
    const map = new Map<number, AnkiNoteInfo>();
    if (ids.length === 0) return map;
    const infos = await client.notesInfo(ids);
    ids.forEach((noteId, index) => {
      const info = infos[index];
      if (info && info.noteId === noteId && info.modelName) map.set(noteId, info);
    });
    return map;
  }

  /**
   * Adopts notes created by older plugin versions. Those notes still carry
   * tracking tags, which are removed here together with the legacy markers on
   * the next marker update.
   */
  private async adoptLegacyNotes(
    client: AnkiConnectClient,
    document: ReturnType<typeof parseDocument>,
    cards: ParsedFlashcard[],
    file: TFile,
    noteInfoById: Map<number, AnkiNoteInfo>
  ): Promise<void> {
    const pending = cards.filter((card) => !card.ankiId && card.legacySyncId);
    if (pending.length === 0) return;
    const queried = await client.findBySyncIds(
      pending.flatMap((card) => (card.legacySyncId ? [card.legacySyncId] : []))
    );
    const candidateIds = [...new Set([...queried.values()].flat())].filter(
      (noteId) => !noteInfoById.has(noteId)
    );
    if (candidateIds.length > 0) {
      const extraInfos = await this.fetchNoteInfos(client, candidateIds);
      for (const [noteId, info] of extraInfos) noteInfoById.set(noteId, info);
    }

    const fileIdTag = document.legacyFileId
      ? legacyFileIdTag(document.legacyFileId)
      : null;
    const pathTag = legacyPathTag(file.path);
    const registeredNoteIds = new Set(this.syncRegistry[file.path]?.noteIds ?? []);

    for (const card of pending) {
      if (!card.legacySyncId) continue;
      const candidates = queried.get(card.legacySyncId) ?? [];
      const owned = candidates.find((noteId) => {
        const info = noteInfoById.get(noteId);
        if (!info) return false;
        if (info.tags.includes(pathTag)) return true;
        if (fileIdTag && info.tags.includes(fileIdTag)) return true;
        return registeredNoteIds.has(noteId);
      });
      if (owned === undefined) continue;
      const info = noteInfoById.get(owned);
      if (!info) continue;
      // Copied notes share the legacy tags too; do not hijack a note whose
      // source link still points at another existing note.
      if (this.isForeignNote(info, file, new Set<number>())) continue;
      card.ankiId = owned;
      const tags = obsoletePluginTags(info.tags, this.legacyManagedTags);
      if (tags.length > 0) {
        await client.removeTags([owned], tags);
        info.tags = info.tags.filter((tag) => !tags.includes(tag));
      }
      await this.restoreIfPluginSuspended(client, info);
    }
  }

  private async handleRemovedNotes(
    client: AnkiConnectClient,
    noteIds: number[],
    result: SyncResult,
    confirmDelete: boolean,
    path: string
  ): Promise<number[]> {
    if (noteIds.length === 0 || this.settings.removedCardAction === "keep") {
      return [];
    }
    const infos = await client.notesInfo(noteIds);
    const existing = infos.filter(
      (info, index) => info && info.noteId === noteIds[index] && info.modelName
    );
    // A card moved to another note now belongs there; leave it alone.
    const owned = existing.filter((info) => !this.noteClaimedByOtherFile(info, path));
    if (owned.length === 0) return [];
    const ownedNoteIds = owned.map((info) => info.noteId);

    if (this.settings.removedCardAction === "delete") {
      if (confirmDelete) {
        const confirmed = await confirmDestructiveAction(
          this.app,
          "永久删除 Anki 卡片？",
          `将永久删除 ${owned.length} 则 Anki note 及其复习记录。这个动作无法由插件恢复。`,
          "永久删除"
        );
        if (confirmed) {
          try {
            await client.unsuspendCards(owned.flatMap((info) => info.cards));
          } catch {
            // Some builds reject unsuspending already-active cards; deletion
            // still works in that case.
          }
          await client.deleteNotes(ownedNoteIds);
          await this.refreshAnkiUi(client);
          await this.verifyNotesDeleted(client, ownedNoteIds);
          for (const noteId of ownedNoteIds) this.suspendedNoteIds.delete(noteId);
          result.deleted += owned.length;
          return [];
        }
      }
      // Automatic syncs and cancelled confirmations suspend the notes and keep
      // them pending, so a later manual sync can ask again before deleting.
      await this.suspendRemovedNotes(client, owned, result, true);
      return ownedNoteIds;
    }

    await this.suspendRemovedNotes(client, owned, result, false);
    return ownedNoteIds;
  }

  private async suspendRemovedNotes(
    client: AnkiConnectClient,
    owned: AnkiNoteInfo[],
    result: SyncResult,
    pendingForDelete: boolean
  ): Promise<void> {
    await Promise.all(
      owned.map((info) => {
        const tags = obsoletePluginTags(info.tags, this.legacyManagedTags);
        return tags.length > 0 ? client.removeTags([info.noteId], tags) : Promise.resolve();
      })
    );
    const newlySuspended = owned.filter(
      (info) => !this.suspendedNoteIds.has(info.noteId)
    );
    if (newlySuspended.length > 0) {
      await client.suspendCards(newlySuspended.flatMap((info) => info.cards));
      for (const info of newlySuspended) this.suspendedNoteIds.add(info.noteId);
    }
    if (pendingForDelete) {
      result.pending += owned.length;
    } else {
      result.suspended += newlySuspended.length;
    }
  }

  private async restoreIfPluginSuspended(
    client: AnkiConnectClient,
    noteInfo: AnkiNoteInfo
  ): Promise<void> {
    if (!this.suspendedNoteIds.has(noteInfo.noteId)) return;
    await client.unsuspendCards(noteInfo.cards);
    this.suspendedNoteIds.delete(noteInfo.noteId);
  }

  private async buildFields(
    file: TFile,
    card: ParsedFlashcard,
    client: AnkiConnectClient | null
  ): Promise<Record<string, string>> {
    if (card.kind === "cloze") return this.buildClozeFields(file, card, client);
    if (card.kind === "image-occlusion") return this.buildImageOcclusionFields(file, card, client);
    if (card.kind === "choice") return this.buildChoiceFields(file, card, client);
    return this.buildBasicFields(file, card, client);
  }

  private async buildClozeFields(
    file: TFile,
    card: ParsedClozeCard,
    client: AnkiConnectClient | null
  ): Promise<Record<string, string>> {
    const html = await this.renderMarkdown(file, card.markdown, client);
    return {
      Text: html,
      "Back Extra": `<div>来源：${escapeHtml(file.path)}</div>${this.buildSourceLink(file)}`
    };
  }

  private async buildBasicFields(
    file: TFile,
    card: ParsedBasicCard,
    client: AnkiConnectClient | null
  ): Promise<Record<string, string>> {
    const [front, back] = await Promise.all([
      this.renderMarkdown(file, card.questionMarkdown, client),
      this.renderMarkdown(file, card.answerMarkdown, client)
    ]);
    return { Front: front, Back: `${back}${this.buildSourceLink(file)}` };
  }

  private async buildImageOcclusionFields(
    file: TFile,
    card: ParsedImageOcclusionCard,
    client: AnkiConnectClient | null
  ): Promise<Record<string, string>> {
    const [renderedImage, answer] = await Promise.all([
      this.renderMarkdown(file, card.imageMarkdown, client),
      card.answerMarkdown ? this.renderMarkdown(file, card.answerMarkdown, client) : Promise.resolve("")
    ]);
    const probe = createDiv();
    probe.append(sanitizeHTMLToDom(renderedImage));
    const image = probe.querySelector("img");
    if (!image) {
      throw new Error(`第 ${card.startLine + 1} 行的 IO 题型没有可用的图片。`);
    }
    image.removeAttribute("loading");
    const masks = card.masks.map((mask, index) =>
      `<span class="image-occlusion-mask" data-order="${index + 1}" style="left:${mask.x}%;top:${mask.y}%;width:${mask.width}%;height:${mask.height}%;" aria-label="图像遮挡区域 ${index + 1}"></span>`
    ).join("");
    return {
      Image: image.outerHTML,
      Mask: masks,
      Answer: answer,
      "Back Extra": this.buildSourceLink(file)
    };
  }

  private async buildChoiceFields(
    file: TFile,
    card: ParsedChoiceCard,
    client: AnkiConnectClient | null
  ): Promise<Record<string, string>> {
    const [question, explanation, renderedOptions] = await Promise.all([
      this.renderMarkdown(file, card.questionMarkdown, client),
      card.explanationMarkdown
        ? this.renderMarkdown(file, card.explanationMarkdown, client)
        : Promise.resolve(""),
      Promise.all(card.options.map((option) => this.renderMarkdown(file, option.markdown, client)))
    ]);
    const options = renderedOptions.map((content, index) => {
      const option = card.options[index];
      return [
        `<div class="choice-option" data-choice-index="${index}" data-correct="${option?.correct === true}">`,
        `<span class="choice-option-marker" aria-hidden="true">${index + 1}</span>`,
        `<div class="choice-option-content">${content}</div>`,
        '<span class="choice-option-result"></span>',
        "</div>"
      ].join("");
    }).join("");
    return {
      Question: question,
      Options: options,
      Explanation: explanation,
      Mode: card.mode,
      "Back Extra": this.buildSourceLink(file)
    };
  }

  private buildChoicePreview(fields: Record<string, string>, revealed: boolean): string {
    const options = sanitizeHTMLToDom(fields.Options ?? "");
    const list = createEl("ol");
    for (const option of Array.from(options.querySelectorAll<HTMLElement>(".choice-option"))) {
      const item = list.createEl("li");
      const content = option.querySelector(".choice-option-content");
      if (revealed && option.dataset.correct === "true") {
        item.createEl("strong", { text: "正确答案：" });
      }
      if (content) item.append(...Array.from(content.childNodes).map((node) => node.cloneNode(true)));
    }
    const preview = createDiv();
    preview.append(sanitizeHTMLToDom(fields.Question ?? ""), list);
    if (revealed && fields.Explanation) {
      preview.createEl("hr");
      const explanation = preview.createDiv();
      explanation.append(sanitizeHTMLToDom(fields.Explanation));
    }
    if (revealed && fields["Back Extra"]) {
      preview.append(sanitizeHTMLToDom(fields["Back Extra"]));
    }
    return preview.innerHTML;
  }

  private buildImageOcclusionPreview(
    file: TFile,
    card: ParsedImageOcclusionCard,
    fields: Record<string, string>,
    revealed: boolean,
    resolveLocalImage = true
  ): string {
    const imageFragment = sanitizeHTMLToDom(fields.Image ?? "");
    const embeddedLink = extractEmbeddedLinks(card.imageMarkdown)[0];
    const embeddedFile = embeddedLink
      ? this.app.metadataCache.getFirstLinkpathDest(embeddedLink, file.path)
      : null;
    const image = imageFragment.querySelector("img");
    if (resolveLocalImage && image && embeddedFile instanceof TFile) {
      image.setAttribute("src", this.app.vault.getResourcePath(embeddedFile));
    }
    const maskFragment = sanitizeHTMLToDom(fields.Mask ?? "");
    if (revealed) {
      for (const mask of Array.from(maskFragment.querySelectorAll(".image-occlusion-mask"))) {
        mask.classList.add("image-occlusion-mask--revealed");
      }
    }
    const preview = createDiv();
    const stage = preview.createDiv({ cls: "image-occlusion-stage" });
    stage.append(imageFragment, maskFragment);
    if (revealed && fields.Answer) {
      const answer = preview.createDiv({ cls: "standard-answer-content" });
      answer.append(sanitizeHTMLToDom(fields.Answer));
    }
    if (revealed && fields["Back Extra"]) {
      preview.append(sanitizeHTMLToDom(fields["Back Extra"]));
    }
    return preview.innerHTML;
  }

  private async renderMarkdown(
    file: TFile,
    markdown: string,
    client: AnkiConnectClient | null
  ): Promise<string> {
    const component = new Component();
    component.load();
    const container = createDiv();
    const latex = protectLatexForAnki(markdown);
    try {
      await MarkdownRenderer.render(this.app, latex.markdown, container, file.path, component);
      if (this.settings.syncMedia) {
        const rewritten = await rewriteEmbeddedMediaForAnki(
          this.app,
          file,
          markdown,
          container,
          client
        );
        return latex.restore(rewritten.html);
      }
      return latex.restore(container.innerHTML);
    } finally {
      component.unload();
    }
  }

  private modelForCard(card: ParsedFlashcard): string {
    if (card.kind === "cloze") return this.settings.modelName;
    if (card.kind === "image-occlusion") return this.settings.imageOcclusionModelName;
    if (card.kind === "choice") return this.settings.choiceModelName;
    return card.kind === "plain" ? this.settings.plainBasicModelName : this.settings.basicModelName;
  }

  private async ensureInfrastructure(
    client: AnkiConnectClient,
    config: NoteFileConfig,
    cards: ParsedFlashcard[]
  ): Promise<void> {
    if (cards.length === 0) return;
    const endpoint = this.settings.ankiConnectUrl;
    await this.ensureInfrastructureOnce(`deck:${endpoint}:${config.deckName}`, () =>
      client.ensureDeck(config.deckName)
    );
    if (cards.some((card) => card.kind === "cloze")) {
      await this.ensureInfrastructureOnce(`cloze:${endpoint}:${this.settings.modelName}`, () =>
        client.ensureClozeModel(this.settings.modelName)
      );
    }
    if (cards.some((card) => card.kind === "basic")) {
      await this.ensureInfrastructureOnce(`basic:${endpoint}:${this.settings.basicModelName}`, () =>
        client.ensureBasicModel(this.settings.basicModelName)
      );
    }
    if (cards.some((card) => card.kind === "plain")) {
      await this.ensureInfrastructureOnce(`plain:${endpoint}:${this.settings.plainBasicModelName}`, () =>
        client.ensurePlainBasicModel(this.settings.plainBasicModelName)
      );
    }
    if (cards.some((card) => card.kind === "choice")) {
      await this.ensureInfrastructureOnce(`choice:${endpoint}:${this.settings.choiceModelName}`, () =>
        client.ensureChoiceModel(this.settings.choiceModelName)
      );
    }
    if (cards.some((card) => card.kind === "image-occlusion")) {
      await this.ensureInfrastructureOnce(
        `image-occlusion:${endpoint}:${this.settings.imageOcclusionModelName}`,
        () => client.ensureImageOcclusionModel(this.settings.imageOcclusionModelName)
      );
    }
  }

  private async ensureInfrastructureOnce(key: string, action: () => Promise<void>): Promise<void> {
    let pending = this.infrastructurePromises.get(key);
    if (!pending) {
      pending = action().catch((error) => {
        this.infrastructurePromises.delete(key);
        throw error;
      });
      this.infrastructurePromises.set(key, pending);
    }
    await pending;
  }

  private buildSourceLink(file: TFile): string {
    const vault = encodeURIComponent(this.app.vault.getName());
    const path = encodeURIComponent(file.path);
    const sourceUrl = `obsidian://open?vault=${vault}&file=${path}`;
    return `<div class="obsidian-source"><a href="${sourceUrl}">在 Obsidian 打开「${escapeHtml(file.basename)}」</a></div>`;
  }

  async syncVault(bidirectional = false): Promise<void> {
    if (this.vaultSyncPromise) {
      new Notice("Vault 同步已在进行中。");
      return this.vaultSyncPromise;
    }
    const sync = this.performVaultSync(bidirectional);
    this.vaultSyncPromise = sync;
    try {
      await sync;
    } catch (error) {
      this.updateSyncProgress({ active: false, stage: "失败" });
      throw error;
    } finally {
      if (this.vaultSyncPromise === sync) this.vaultSyncPromise = undefined;
    }
  }

  private async performVaultSync(bidirectional: boolean): Promise<void> {
    this.updateSyncProgress({
      active: true,
      direction: bidirectional ? "bidirectional" : "one-way",
      stage: "连接 Anki",
      currentFile: "",
      completed: 0,
      total: 0
    });
    // Pre-flight: verify AnkiConnect is reachable before touching any files.
    const probeClient = new AnkiConnectClient(this.settings.ankiConnectUrl);
    try {
      await probeClient.invoke<number>("version");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastConnectionSummary = `连接失败：${message}`;
      this.lastSyncSummary = `上次 Vault 同步：失败（${message}）`;
      this.updateSyncProgress({ active: false, stage: "连接失败" });
      new Notice(`Anki 同步失败：${message}`, 10000);
      return;
    }
    this.lastConnectionSummary = "连接成功";

    await this.reconcileRegistryPaths();
    const allFiles = this.app.vault.getMarkdownFiles();
    // Apply the active path filter before reading any file contents.
    const files = allFiles.filter((file) => !this.isExcluded(file.path));
    this.updateSyncProgress({ total: files.length, stage: "准备", currentFile: "" });
    const excluded = allFiles.length - files.length;
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let suspended = 0;
    let pending = 0;
    let deleted = 0;
    let ankiDeleted = 0;
    let pulled = 0;
    let conflicts = 0;
    let failed = 0;
    let firstFailure = "";
    for (const [index, file] of files.entries()) {
      this.updateSyncProgress({ currentFile: file.path, completed: index, stage: "准备" });
      try {
        const result = bidirectional
          ? await this.syncBidirectionalFile(file, false, true)
          : await this.syncFile(file, false, true);
        if (!bidirectional) this.unresolvedConflicts.delete(file.path);
        created += result.created;
        updated += result.updated;
        unchanged += result.unchanged;
        suspended += result.suspended;
        pending += result.pending;
        deleted += result.deleted;
        ankiDeleted += result.ankiDeleted;
        pulled += result.pulled;
        conflicts += result.conflicts;
      } catch (error) {
        failed += 1;
        if (!firstFailure) {
          firstFailure = error instanceof Error ? error.message : String(error);
        }
      } finally {
        this.updateSyncProgress({ completed: index + 1, currentFile: file.path });
      }
    }
    const directionSummary = bidirectional
      ? `Obsidian→Anki ${updated}、Anki→Obsidian ${pulled}、冲突 ${conflicts}`
      : `更新 ${updated}`;
    const summary = `新增 ${created}、${directionSummary}、不变 ${unchanged}、暂停 ${suspended}、待删除 ${pending}、删除 ${deleted}、Anki删除 ${ankiDeleted}、失败 ${failed}、跳过 ${excluded}`;
    if (failed > 0) {
      const detail = firstFailure ? `（${firstFailure}）` : "";
      this.lastSyncSummary = `上次 Vault ${bidirectional ? "双向" : ""}同步：${failed} 个文件失败${detail}`;
      new Notice(`Vault 同步失败：${failed}/${files.length} 个文件同步失败${detail}`, 10000);
    } else {
      this.lastSyncSummary = `上次 Vault ${bidirectional ? "双向" : ""}同步：${summary}`;
      new Notice(`Vault ${bidirectional ? "双向" : ""}同步成功：${summary}`, 10000);
    }
    this.updateSyncProgress({
      active: false,
      stage: failed > 0 ? "部分失败" : "完成",
      currentFile: "",
      completed: files.length,
      total: files.length
    });
  }

  private async handleDeletedFile(path: string): Promise<void> {
    this.unresolvedConflicts.delete(path);
    const entry = this.syncRegistry[path];
    if (!entry) return;
    if (this.isExcluded(path)) return;
    delete this.syncRegistry[path];
    const noteIds = [...new Set(entry.noteIds)];
    try {
      if (noteIds.length > 0) {
        const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
        if (this.settings.removedCardAction === "keep") {
          new Notice(`已保留来自「${path}」的 ${noteIds.length} 则 Anki notes。`);
        } else {
          const infos = await client.notesInfo(noteIds);
          const ownedInfos = infos.filter(
            (info, index) =>
              info &&
              info.noteId === noteIds[index] &&
              info.modelName &&
              !this.notePointsAtExistingOtherFile(info, path)
          );
          const existingNoteIds = ownedInfos.map((info) => info.noteId);
          await Promise.all(
            ownedInfos.map((info) => {
              const tags = obsoletePluginTags(info.tags, this.legacyManagedTags);
              return tags.length > 0
                ? client.removeTags([info.noteId], tags)
                : Promise.resolve();
            })
          );
          if (this.settings.removedCardAction === "delete" && existingNoteIds.length > 0) {
            const confirmed = await confirmDestructiveAction(
              this.app,
              "来源笔记已删除",
              `「${path}」已删除。是否永久删除其 ${existingNoteIds.length} 则 Anki notes 与复习记录？取消时会改为暂停。`,
              "永久删除"
            );
            if (confirmed) {
              try {
                await client.unsuspendCards(ownedInfos.flatMap((info) => info.cards));
              } catch {
                // Deletion does not depend on unsuspending.
              }
              await client.deleteNotes(existingNoteIds);
              await this.refreshAnkiUi(client);
              await this.verifyNotesDeleted(client, existingNoteIds);
              for (const noteId of existingNoteIds) this.suspendedNoteIds.delete(noteId);
            } else {
              await client.suspendCards(ownedInfos.flatMap((info) => info.cards));
              for (const info of ownedInfos) this.suspendedNoteIds.add(info.noteId);
            }
          } else if (existingNoteIds.length > 0) {
            await client.suspendCards(ownedInfos.flatMap((info) => info.cards));
            for (const info of ownedInfos) this.suspendedNoteIds.add(info.noteId);
            new Notice(`已暂停来自已删除笔记「${path}」的 ${existingNoteIds.length} 则 Anki notes。`);
          }
        }
      }
      await this.savePluginData();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`无法处理已删除笔记的 Anki 卡片：${message}`, 8000);
      await this.savePluginData();
    }
  }

  private async ensureIdIndex(): Promise<void> {
    if (this.idIndexPromise) return this.idIndexPromise;
    this.idIndexPromise = (async () => {
      // Excluded paths are skipped before reading any file contents.
      const files = this.app.vault
        .getMarkdownFiles()
        .filter((file) => !this.isExcluded(file.path));
      const sources = await Promise.all(files.map(async (file) => ({
        path: file.path,
        source: await this.app.vault.cachedRead(file)
      })));
      this.idsByPath.clear();
      for (const item of sources) {
        this.idsByPath.set(item.path, collectMarkdownSyncIds(item.source));
      }
    })();
    return this.idIndexPromise;
  }

  private async reconcileRegistryPaths(): Promise<void> {
    if (this.registryReconcilePromise) return this.registryReconcilePromise;
    this.registryReconcilePromise = this.performRegistryReconciliation();
    try {
      await this.registryReconcilePromise;
    } finally {
      this.registryReconcilePromise = undefined;
    }
  }

  private async performRegistryReconciliation(): Promise<void> {
    const existingPaths = new Set(this.app.vault.getMarkdownFiles().map((file) => file.path));
    const missingPaths = Object.keys(this.syncRegistry).filter(
      (path) => !existingPaths.has(path) && !this.isExcluded(path)
    );
    for (const path of missingPaths) await this.handleDeletedFile(path);
  }

  private async getCrossFileDiagnostics(path: string, source: string): Promise<SyncDiagnostic[]> {
    await this.ensureIdIndex();
    await Promise.all(this.pendingIdRefreshes.values());
    const current = collectMarkdownSyncIds(source);
    const others = [...this.idsByPath.entries()].map(([otherPath, ids]) => ({
      path: otherPath,
      ids
    }));
    return findCrossFileIdConflicts(path, current, others);
  }

  async testConnection(): Promise<void> {
    try {
      const client = new AnkiConnectClient(this.settings.ankiConnectUrl);
      const version = await client.invoke<number>("version");
      this.lastConnectionSummary = `连接成功（API ${version}）`;
      new Notice(`AnkiConnect 连接成功（API ${version}）。`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastConnectionSummary = `连接失败：${message}`;
      new Notice(message, 8000);
    }
  }

}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
