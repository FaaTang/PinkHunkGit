import * as path from 'path';
import * as vscode from 'vscode';
import { notifyGitError } from '../git/gitOutput';
import { GitService } from '../git/GitService';
import { showTimedInfoMessage } from '../ui/notify';
import { SyncMode } from './messages';

type MergeEditorWebviewToHost =
	| { type: 'ready' }
	| { type: 'apply'; content: string; unresolvedCount: number }
	| { type: 'cancel' }
	| { type: 'openExternal' };

export type OpenMergeEditorOptions = {
	relativePath: string;
	mode: SyncMode;
	repoRoot?: string;
	onApplied?: () => void | Promise<void>;
};

export class MergeEditorPanel {
	private static current?: MergeEditorPanel;
	private panel?: vscode.WebviewPanel;
	private disposables: vscode.Disposable[] = [];

	private constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly git: GitService,
		private readonly options: OpenMergeEditorOptions
	) {}

	static async open(
		extensionUri: vscode.Uri,
		git: GitService,
		options: OpenMergeEditorOptions
	): Promise<void> {
		if (MergeEditorPanel.current) {
			MergeEditorPanel.current.dispose();
		}
		const instance = new MergeEditorPanel(extensionUri, git, options);
		MergeEditorPanel.current = instance;
		await instance.show();
	}

	private async show(): Promise<void> {
		const fileName = path.basename(this.options.relativePath);
		this.panel = vscode.window.createWebviewPanel(
			'copyIdeaGitUi.mergeEditor',
			`Merge: ${fileName}`,
			{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
			}
		);
		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'commit.svg');
		this.panel.webview.html = this.getHtml(this.panel.webview);

		this.disposables.push(
			this.panel.webview.onDidReceiveMessage((msg: MergeEditorWebviewToHost) => {
				void this.onMessage(msg);
			}),
			this.panel.onDidDispose(() => {
				this.panel = undefined;
				this.disposeDisposables();
				if (MergeEditorPanel.current === this) {
					MergeEditorPanel.current = undefined;
				}
			})
		);
	}

	private async sendData(): Promise<void> {
		if (!this.panel) {
			return;
		}
		const data = await this.git.getConflictMergeData(
			this.options.relativePath,
			this.options.mode,
			this.options.repoRoot
		);
		void this.panel.webview.postMessage({ type: 'init', payload: data });
	}

	private async onMessage(msg: MergeEditorWebviewToHost): Promise<void> {
		try {
			switch (msg.type) {
				case 'ready':
					await this.sendData();
					break;
				case 'cancel':
					this.dispose();
					break;
				case 'openExternal':
					await this.git.openConflictFile(this.options.relativePath, this.options.repoRoot);
					break;
				case 'apply': {
					if (msg.unresolvedCount > 0) {
						const choice = await vscode.window.showWarningMessage(
							`${msg.unresolvedCount} conflict block(s) are still unresolved and may contain conflict markers. Save and mark resolved anyway?`,
							{ modal: true },
							'Save Anyway'
						);
						if (choice !== 'Save Anyway') {
							return;
						}
					}
					await this.git.applyMergedContent(
						this.options.relativePath,
						msg.content,
						this.options.repoRoot
					);
					showTimedInfoMessage(`Resolved ${this.options.relativePath}.`);
					const onApplied = this.options.onApplied;
					this.dispose();
					if (onApplied) {
						await onApplied();
					}
					break;
				}
			}
		} catch (err) {
			const message = await notifyGitError(err);
			void this.panel?.webview.postMessage({ type: 'error', message });
		}
	}

	dispose(): void {
		const panel = this.panel;
		this.panel = undefined;
		this.disposeDisposables();
		if (MergeEditorPanel.current === this) {
			MergeEditorPanel.current = undefined;
		}
		panel?.dispose();
	}

	private disposeDisposables(): void {
		const items = this.disposables;
		this.disposables = [];
		items.forEach((d) => d.dispose());
	}

	private getHtml(webview: vscode.Webview): string {
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'merge.css')
		);
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'merge.js')
		);
		const nonce = getNonce();

		return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Merge Conflicts</title>
</head>
<body>
  <div class="merge-shell">
    <header class="merge-header">
      <div class="merge-title-group">
        <span id="modeBadge" class="badge badge-mode">MERGE</span>
        <span id="repoName" class="repo-name"></span>
        <span id="filePath" class="file-path">Loading…</span>
        <span id="conflictCounter" class="badge badge-conflicts"></span>
      </div>
      <div class="merge-header-actions">
        <button id="prevConflictBtn" type="button" title="Previous conflict">↑ Prev</button>
        <button id="nextConflictBtn" type="button" title="Next conflict">↓ Next</button>
        <span class="toolbar-sep"></span>
        <button id="acceptAllLeftBtn" type="button" title="Accept Yours for all unresolved conflicts">Accept All Left »</button>
        <button id="acceptAllRightBtn" type="button" title="Accept Theirs for all unresolved conflicts">« Accept All Right</button>
        <span class="toolbar-sep"></span>
        <button id="toggleFreeEditBtn" type="button" title="Switch between conflict-block mode and full text edit">Full Edit</button>
        <button id="resetBtn" type="button" title="Reset all choices">Reset</button>
      </div>
    </header>

    <div id="errorBanner" class="error-banner hidden"></div>

    <div class="pane-headers">
      <div id="leftHeader" class="pane-header left">Yours (Local)</div>
      <div class="pane-header center">Result (Merged)</div>
      <div id="rightHeader" class="pane-header right">Theirs (Remote)</div>
    </div>

    <main id="mergeBody" class="merge-body">
      <div id="blocksView" class="blocks-view"></div>
      <div id="freeEditView" class="free-edit-view hidden">
        <div class="free-col">
          <pre id="freeLeftPre" class="code-pre"></pre>
        </div>
        <div class="free-col center">
          <textarea id="freeResultInput" class="free-result-textarea" spellcheck="false"></textarea>
        </div>
        <div class="free-col">
          <pre id="freeRightPre" class="code-pre"></pre>
        </div>
      </div>
    </main>

    <footer class="merge-footer">
      <div class="footer-left">
        <span id="statusText" class="status-text">Loading conflict data…</span>
        <button id="openExternalBtn" type="button" class="link-btn" title="Open in VS Code built-in editor">Open in Default Editor</button>
      </div>
      <div class="footer-right">
        <button id="cancelBtn" type="button">Cancel</button>
        <button id="applyBtn" type="button" class="primary">Apply &amp; Mark Resolved</button>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let text = '';
	for (let i = 0; i < 32; i++) {
		text += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return text;
}
