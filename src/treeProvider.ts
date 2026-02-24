import * as path from 'path';
import * as vscode from 'vscode';
import { HideStore } from './hideStore';
import { FileScanResult, HardcodedString, ScanSummary } from './types';

// ---------------------------------------------------------------------------
// Tree item types
// ---------------------------------------------------------------------------

export type TreeItemKind = 'root' | 'file' | 'string';

export class RootItem extends vscode.TreeItem {
  readonly kind: TreeItemKind = 'root';

  constructor(label: string, collapsibleState: vscode.TreeItemCollapsibleState) {
    super(label, collapsibleState);
    this.contextValue = 'root';
  }
}

export class FileItem extends vscode.TreeItem {
  readonly kind: TreeItemKind = 'file';

  constructor(
    public readonly scanResult: FileScanResult,
    visibleCount: number,
    hiddenCount: number
  ) {
    const filename = path.basename(scanResult.file);
    super(filename, vscode.TreeItemCollapsibleState.Collapsed);

    if (hiddenCount > 0) {
      this.description = `${visibleCount} string${visibleCount !== 1 ? 's' : ''} (${hiddenCount} hidden)`;
    } else {
      this.description = `${visibleCount} string${visibleCount !== 1 ? 's' : ''}`;
    }
    this.tooltip = new vscode.MarkdownString(
      `**${vscode.workspace.asRelativePath(scanResult.file)}**\n\n` +
      `${visibleCount} untranslated string${visibleCount !== 1 ? 's' : ''}` +
      (hiddenCount > 0 ? `, ${hiddenCount} hidden` : '')
    );
    this.iconPath = new vscode.ThemeIcon(
      'file-code',
      new vscode.ThemeColor('charts.orange')
    );
    this.contextValue = 'file';
    this.resourceUri = vscode.Uri.file(scanResult.file);
  }
}

export class StringItem extends vscode.TreeItem {
  readonly kind: TreeItemKind = 'string';

  constructor(
    public readonly hardcoded: HardcodedString,
    public readonly isHidden: boolean
  ) {
    const displayText =
      hardcoded.text.length > 60
        ? hardcoded.text.substring(0, 57) + '...'
        : hardcoded.text;

    super(`"${displayText}"`, vscode.TreeItemCollapsibleState.None);

    const lineNumber = hardcoded.line + 1;
    this.description = `Line ${lineNumber}${isHidden ? ' · hidden' : ''}`;

    this.tooltip = new vscode.MarkdownString(
      [
        `**Line ${lineNumber}:** \`${hardcoded.lineContent}\``,
        '',
        `String: \`"${hardcoded.text}"\``,
        isHidden ? '\n_This entry is hidden from the default view._' : '',
      ].join('\n')
    );

    if (isHidden) {
      this.iconPath = new vscode.ThemeIcon(
        'eye-closed',
        new vscode.ThemeColor('disabledForeground')
      );
      this.contextValue = 'string-hidden';
    } else {
      this.iconPath = new vscode.ThemeIcon(
        'quote',
        new vscode.ThemeColor('problemsWarningIcon.foreground')
      );
      this.contextValue = 'string';
    }

    this.command = {
      command: 'untranslatedStringsFinder.openFile',
      title: 'Open File',
      arguments: [hardcoded],
    };
  }
}

export type AnyTreeItem = RootItem | FileItem | StringItem;

// ---------------------------------------------------------------------------
// Tree Data Provider
// ---------------------------------------------------------------------------

export class UntranslatedStringsProvider
  implements vscode.TreeDataProvider<AnyTreeItem>
{
  private _onDidChangeTreeData = new vscode.EventEmitter<AnyTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private summary: ScanSummary | null = null;
  private isScanning = false;
  private _showHidden = false;

  constructor(private readonly hideStore: HideStore) {}

  // -------------------------------------------------------------------------

  get showHidden(): boolean { return this._showHidden; }

  toggleShowHidden(): void {
    this._showHidden = !this._showHidden;
    this._onDidChangeTreeData.fire();
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  setScanResults(summary: ScanSummary): void {
    this.summary = summary;
    this._onDidChangeTreeData.fire();
  }

  setScanning(scanning: boolean): void {
    this.isScanning = scanning;
    this._onDidChangeTreeData.fire();
  }

  clearResults(): void {
    this.summary = null;
    this._onDidChangeTreeData.fire();
  }

  // -------------------------------------------------------------------------
  // TreeDataProvider implementation
  // -------------------------------------------------------------------------

  getTreeItem(element: AnyTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: AnyTreeItem): AnyTreeItem[] {
    if (!element) {
      return this.getRootChildren();
    }

    if (element instanceof FileItem) {
      const all = element.scanResult.strings;
      if (this._showHidden) {
        return all.map((s) => new StringItem(s, this.hideStore.isHidden(s)));
      }
      return all
        .filter((s) => !this.hideStore.isHidden(s))
        .map((s) => new StringItem(s, false));
    }

    return [];
  }

  private getRootChildren(): AnyTreeItem[] {
    if (this.isScanning) {
      const scanning = new RootItem('Scanning…', vscode.TreeItemCollapsibleState.None);
      scanning.iconPath = new vscode.ThemeIcon('loading~spin');
      return [scanning];
    }

    if (!this.summary) {
      const placeholder = new RootItem(
        'Click ▶ to scan for untranslated strings',
        vscode.TreeItemCollapsibleState.None
      );
      placeholder.iconPath = new vscode.ThemeIcon('info');
      return [placeholder];
    }

    // Build file rows, filtering out files where all strings are hidden
    // (unless showHidden is on)
    const fileItems: FileItem[] = [];
    for (const result of this.summary.results) {
      const visibleStrings = result.strings.filter((s) => !this.hideStore.isHidden(s));
      const hiddenCount = result.strings.length - visibleStrings.length;

      if (!this._showHidden && visibleStrings.length === 0) {
        continue; // all strings hidden and we are not showing hidden
      }

      // Build a synthetic FileScanResult with only the strings we want to
      // display as children (filtered in getChildren anyway, but count matters
      // for the description label)
      const displayResult: FileScanResult = {
        file: result.file,
        strings: result.strings, // always full list; getChildren will filter
      };
      fileItems.push(new FileItem(
        displayResult,
        visibleStrings.length,
        hiddenCount
      ));
    }

    if (fileItems.length === 0) {
      const allGood = new RootItem(
        'No untranslated strings found',
        vscode.TreeItemCollapsibleState.None
      );
      allGood.iconPath = new vscode.ThemeIcon(
        'check',
        new vscode.ThemeColor('testing.iconPassed')
      );
      allGood.description = `${this.summary.totalFiles} file${this.summary.totalFiles !== 1 ? 's' : ''} scanned`;
      return [allGood];
    }

    return fileItems;
  }

  // -------------------------------------------------------------------------
  // Status bar helpers (consumed by extension.ts)
  // -------------------------------------------------------------------------

  getTotalStrings(): number {
    return this.summary?.totalStrings ?? 0;
  }

  getTotalFiles(): number {
    return this.summary?.totalFiles ?? 0;
  }
}
