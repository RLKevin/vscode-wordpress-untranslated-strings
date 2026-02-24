import * as vscode from 'vscode';
import { HideStore } from './hideStore';
import { scanWorkspace } from './scanner';
import { UntranslatedStringsProvider } from './treeProvider';
import { HardcodedString, ScanSummary } from './types';

export function activate(context: vscode.ExtensionContext): void {
  // ---------------------------------------------------------------------------
  // Tree view provider
  // ---------------------------------------------------------------------------
  const hideStore = new HideStore(context.workspaceState);
  const provider = new UntranslatedStringsProvider(hideStore);

  // Sync the VS Code context key used by package.json `when` clauses
  const setShowHiddenContext = (val: boolean) =>
    vscode.commands.executeCommand('setContext', 'untranslatedStringsFinder.showingHidden', val);

  const treeView = vscode.window.createTreeView('untranslatedStringsView', {
    treeDataProvider: provider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  // Initialise context key
  setShowHiddenContext(false);

  // Track the most recent scan so badge can be recomputed after hide/unhide
  let lastSummary: ScanSummary | null = null;

  /** Recomputes the badge and status bar using only the visible (non-hidden) count. */
  function updateBadgeAndStatusBar(): void {
    if (!lastSummary) { return; }

    const visibleStrings = lastSummary.results.reduce(
      (sum, r) => sum + r.strings.filter((s) => !hideStore.isHidden(s)).length,
      0
    );
    const visibleFiles = lastSummary.results.filter(
      (r) => r.strings.some((s) => !hideStore.isHidden(s))
    ).length;

    treeView.badge =
      visibleStrings > 0
        ? { value: visibleStrings, tooltip: `${visibleStrings} untranslated string${visibleStrings !== 1 ? 's' : ''} remaining` }
        : undefined;

    if (visibleStrings > 0) {
      statusBar.text = `$(warning) ${visibleStrings} untranslated string${visibleStrings !== 1 ? 's' : ''}`;
      statusBar.tooltip = `${visibleStrings} untranslated string${visibleStrings !== 1 ? 's' : ''} across ${visibleFiles} file${visibleFiles !== 1 ? 's' : ''}. Click to re-scan.`;
      statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      statusBar.text = '$(check) No untranslated strings';
      statusBar.tooltip = `All strings appear to be translated. ${lastSummary.totalFiles} file${lastSummary.totalFiles !== 1 ? 's' : ''} scanned. Click to re-scan.`;
      statusBar.backgroundColor = undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Status bar item
  // ---------------------------------------------------------------------------
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBar.command = 'untranslatedStringsFinder.scan';
  statusBar.tooltip = 'Click to scan for untranslated strings';
  statusBar.text = '$(globe) Scan Strings';
  statusBar.show();
  context.subscriptions.push(statusBar);

  // ---------------------------------------------------------------------------
  // Core scan function
  // ---------------------------------------------------------------------------
  async function runScan(): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      vscode.window.showWarningMessage(
        'Untranslated Strings Finder: No workspace folder is open.'
      );
      return;
    }

    provider.setScanning(true);
    statusBar.text = '$(loading~spin) Scanning…';
    statusBar.tooltip = 'Scanning for untranslated strings…';

    try {
      await vscode.window.withProgress(
        {
          location: { viewId: 'untranslatedStringsView' },
          title: 'Scanning for untranslated strings…',
          cancellable: false,
        },
        async (progress) => {
          const results = await scanWorkspace(progress);

          const totalStrings = results.reduce(
            (sum, r) => sum + r.strings.length,
            0
          );

          // Count unique files scanned (all PHP files, not just those with hits)
          const allPhpFiles = await vscode.workspace.findFiles('**/*.php', undefined);
          const totalFiles = allPhpFiles.length;

          const summary: ScanSummary = {
            results,
            totalFiles,
            totalStrings,
            scannedAt: new Date(),
          };

          provider.setScanResults(summary);
          lastSummary = summary;
          updateBadgeAndStatusBar();
        }
      );
    } catch (error) {
      vscode.window.showErrorMessage(
        `Untranslated Strings Finder: Scan failed – ${error instanceof Error ? error.message : String(error)}`
      );
      statusBar.text = '$(error) Scan failed';
      statusBar.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.errorBackground'
      );
    } finally {
      provider.setScanning(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  context.subscriptions.push(
    vscode.commands.registerCommand('untranslatedStringsFinder.scan', runScan)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'untranslatedStringsFinder.refresh',
      runScan
    )
  );

  const toggleHidden = () => {
    provider.toggleShowHidden();
    setShowHiddenContext(provider.showHidden);
  };
  // Two separate command IDs so package.json can swap the toolbar icon
  context.subscriptions.push(
    vscode.commands.registerCommand('untranslatedStringsFinder.toggleShowHidden', toggleHidden)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('untranslatedStringsFinder.toggleHideHidden', toggleHidden)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'untranslatedStringsFinder.hideEntry',
      (item: { hardcoded: HardcodedString }) => {
        hideStore.hide(item.hardcoded);
        provider.refresh();
        updateBadgeAndStatusBar();
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'untranslatedStringsFinder.unhideEntry',
      (item: { hardcoded: HardcodedString }) => {
        hideStore.unhide(item.hardcoded);
        provider.refresh();
        updateBadgeAndStatusBar();
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'untranslatedStringsFinder.openFile',
      async (hardcoded: HardcodedString) => {
        const uri = vscode.Uri.file(hardcoded.file);
        const document = await vscode.workspace.openTextDocument(uri);

        // Search for the exact text within a small window around the reported
        // line.  This is more reliable than trusting the stored column, which
        // can be off when the line was comment-stripped during scanning, or
        // when the text came from the HTML text-node pass (no surrounding quotes).
        let foundLine = -1;
        let foundCol = -1;

        const searchOffsets = [0, 1, -1, 2, -2, 3, -3];
        outer: for (const delta of searchOffsets) {
          const lineIdx = hardcoded.line + delta;
          if (lineIdx < 0 || lineIdx >= document.lineCount) { continue; }
          const lineText = document.lineAt(lineIdx).text;
          const idx = lineText.indexOf(hardcoded.text);
          if (idx !== -1) {
            foundLine = lineIdx;
            foundCol = idx;
            break outer;
          }
        }

        let selection: vscode.Selection;
        if (foundLine !== -1) {
          const start = new vscode.Position(foundLine, foundCol);
          const end   = new vscode.Position(foundLine, foundCol + hardcoded.text.length);
          selection = new vscode.Selection(start, end);
        } else {
          // Fallback: jump to the start of the reported line
          const pos = new vscode.Position(hardcoded.line, 0);
          selection = new vscode.Selection(pos, pos);
        }

        await vscode.window.showTextDocument(document, {
          selection,
          preserveFocus: false,
        });
      }
    )
  );
}

export function deactivate(): void {
  // Nothing to clean up beyond subscriptions (handled by VS Code via context.subscriptions)
}
