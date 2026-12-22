import * as path from 'path';
import * as vscode from 'vscode';
import { ConflictOperation, ConflictService, operationDisplayLabel } from '../git/ConflictService';
import { notifyGitError } from '../git/gitOutput';
import { GitService } from '../git/GitService';
import { showTimedInfoMessage } from '../ui/notify';
import { MergeEditorPanel } from './MergeEditorPanel';
import {
	ConflictsDialogPayload,
	ConflictsHostToWebview,
	ConflictsWebviewToHost,
} from './conflictMessages';

export class ConflictsDialogProvider implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private busy = false;
	private selectedRepoRoot?: string;
	private lastInfoMessage?: string;
	private lastErrorMessage?: string;
	private refreshTimer?: ReturnType<typeof setTimeout>;
	private panelDisposables: vscode.Disposable[] = [];
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly git: GitService,
		private readonly conflictService: ConflictService
	) {
		this.disposables.push(
			this.git.onDidChange(() => {
				if (!this.panel || this.busy) {
					return;
				}
				this.scheduleRefresh();
			})
		);
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		this.panel?.dispose();
		this.disposePanelDisposables();
		this.disposables.forEach((d) => d.dispose());
	}

	async show(preferredRepoRoot?: string): Promise<void> {
		if (preferredRepoRoot) {
			this.selectedRepoRoot = preferredRepoRoot;
		}
		this.lastInfoMessage = undefined;
		this.lastErrorMessage = undefined;

		if (this.panel) {
			this.panel.reveal(vscode.ViewColumn.Active, false);
			await this.sendState();
			return;
		}

		this.disposePanelDisposables();
		this.panel = vscode.window.createWebviewPanel(
			'copyIdeaGitUi.conflictsDialog',
			'Conflicts',
			{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
			}
		);

		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'commit.svg');
		this.panel.webview.html = this.getHtml(this.panel.webview);

		this.panelDisposables.push(
			this.panel.webview.onDidReceiveMessage((msg: ConflictsWebviewToHost) => {
				void this.onMessage(msg);
			}),
			this.panel.onDidDispose(() => {
				this.panel = undefined;
				this.busy = false;
				this.lastInfoMessage = undefined;
				this.lastErrorMessage = undefined;
				if (this.refreshTimer) {
					clearTimeout(this.refreshTimer);
					this.refreshTimer = undefined;
				}
				this.panelDisposables = [];
			})
		);

		await this.sendState();
	}

	close(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		const panel = this.panel;
		this.panel = undefined;
		this.busy = false;
		this.disposePanelDisposables();
		panel?.dispose();
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.sendState();
		}, 250);
	}

	private disposePanelDisposables(): void {
		const items = this.panelDisposables;
		this.panelDisposables = [];
		items.forEach((d) => d.dispose());
	}

	private async sendState(): Promise<void> {
		if (!this.panel) {
			return;
		}

		const repos = await this.conflictService.getAllConflictStates();
		if (
			!this.selectedRepoRoot ||
			!repos.some((r) => samePath(r.repoRoot, this.selectedRepoRoot!))
		) {
			this.selectedRepoRoot = repos[0]?.repoRoot;
		}

		const totalFiles = repos.reduce((sum, r) => sum + r.files.length, 0);
		this.panel.title = totalFiles > 0 ? `Conflicts (${totalFiles})` : 'Conflicts';

		const payload: ConflictsDialogPayload = {
			repos,
			selectedRepoRoot: this.selectedRepoRoot,
			busy: this.busy,
			infoMessage: this.lastInfoMessage,
			errorMessage: this.lastErrorMessage,
		};
		this.post({ type: 'state', payload });
	}

	private async onMessage(msg: ConflictsWebviewToHost): Promise<void> {
		try {
			switch (msg.type) {
				case 'ready':
				case 'refresh':
					this.lastErrorMessage = undefined;
					await this.sendState();
					break;
				case 'selectRepo':
					this.selectedRepoRoot = msg.repoRoot;
					this.lastInfoMessage = undefined;
					this.lastErrorMessage = undefined;
					await this.sendState();
					break;
				case 'acceptYours':
					await this.handleResolveSide(msg.repoRoot, msg.paths, 'yours');
					break;
				case 'acceptTheirs':
					await this.handleResolveSide(msg.repoRoot, msg.paths, 'theirs');
					break;
				case 'openMerge': {
					this.lastErrorMessage = undefined;
					const repos = await this.conflictService.getAllConflictStates();
					const target = repos.find((r) => samePath(r.repoRoot, msg.repoRoot));
					const mergeMode = target?.operation === 'rebase' ? 'rebase' : 'merge';
					await MergeEditorPanel.open(this.extensionUri, this.git, {
						relativePath: msg.path,
						mode: mergeMode,
						repoRoot: msg.repoRoot,
						onApplied: async () => {
							await this.sendState();
						},
					});
					break;
				}
				case 'openExternalMerge':
					await this.withBusy(async () => {
						await this.conflictService.openExternalMergeTool(msg.repoRoot, msg.path);
					}, 'Launching external merge tool…');
					await this.sendState();
					break;
				case 'openFile': {
					const uri = vscode.Uri.file(path.join(msg.repoRoot, msg.path));
					const doc = await vscode.workspace.openTextDocument(uri);
					await vscode.window.showTextDocument(doc, { preview: false });
					break;
				}
				case 'continueOperation':
					await this.handleContinue(msg.repoRoot, msg.operation);
					break;
				case 'abortOperation':
					await this.handleAbort(msg.repoRoot, msg.operation);
					break;
				case 'close':
					this.close();
					break;
			}
		} catch (err) {
			const detailed = await notifyGitError(err);
			this.lastErrorMessage = detailed;
			this.post({ type: 'error', message: detailed });
		}
	}

	private async handleResolveSide(
		repoRoot: string,
		paths: string[],
		side: 'yours' | 'theirs'
	): Promise<void> {
		if (!paths.length) {
			return;
		}
		this.lastErrorMessage = undefined;
		this.lastInfoMessage = undefined;

		const repos = await this.conflictService.getAllConflictStates();
		const target = repos.find((r) => samePath(r.repoRoot, repoRoot));
		const operation: ConflictOperation = target?.operation ?? 'merge';

		const label = side === 'yours' ? 'Accepting Yours…' : 'Accepting Theirs…';
		await this.withBusy(async () => {
			await this.conflictService.resolveSide(repoRoot, paths, side, operation);
		}, label);

		await this.sendState();
	}

	private async handleContinue(repoRoot: string, operation: ConflictOperation): Promise<void> {
		this.lastErrorMessage = undefined;
		this.lastInfoMessage = undefined;

		const opLabel = operationDisplayLabel(operation);
		const outcome = await this.withBusy(
			() => this.conflictService.continueOperation(repoRoot, operation),
			`Continuing ${opLabel}…`
		);

		if (outcome.status === 'more-conflicts') {
			this.lastInfoMessage = `Next commit in ${opLabel} has conflicts. Resolve them, then continue.`;
			await this.sendState();
			return;
		}

		showTimedInfoMessage(`${opLabel} completed.`);
		const remainingRepos = await this.conflictService.getAllConflictStates();
		if (!remainingRepos.length) {
			this.close();
			return;
		}
		this.selectedRepoRoot = remainingRepos[0].repoRoot;
		await this.sendState();
	}

	private async handleAbort(repoRoot: string, operation: ConflictOperation): Promise<void> {
		const opLabel = operationDisplayLabel(operation);
		const repoName = path.basename(repoRoot);
		const choice = await vscode.window.showWarningMessage(
			`Abort ${opLabel} in ${repoName}? All conflict resolutions in progress will be lost.`,
			{ modal: true },
			`Abort ${opLabel}`
		);
		if (choice !== `Abort ${opLabel}`) {
			return;
		}

		this.lastErrorMessage = undefined;
		this.lastInfoMessage = undefined;

		await this.withBusy(async () => {
			await this.conflictService.abortOperation(repoRoot, operation);
		}, `Aborting ${opLabel}…`);

		showTimedInfoMessage(`${opLabel} aborted in ${repoName}.`);
		const remainingRepos = await this.conflictService.getAllConflictStates();
		if (!remainingRepos.length) {
			this.close();
			return;
		}
		this.selectedRepoRoot = remainingRepos[0].repoRoot;
		await this.sendState();
	}

	private async withBusy<T>(fn: () => Promise<T>, message?: string): Promise<T> {
		this.busy = true;
		this.post({ type: 'busy', busy: true, message });
		try {
			return await fn();
		} finally {
			this.busy = false;
			this.post({ type: 'busy', busy: false });
		}
	}

	private post(message: ConflictsHostToWebview): void {
		if (message.type === 'close') {
			this.close();
			return;
		}
		void this.panel?.webview.postMessage(message);
	}

	private getHtml(webview: vscode.Webview): string {
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'conflicts.css')
		);
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'conflicts.js')
		);
		const nonce = getNonce();

		return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Conflicts</title>
</head>
<body>
  <div class="dialog-backdrop">
    <div class="conflicts-dialog">
      <header class="dialog-header">
        <div class="header-title-group">
          <h1>Conflicts</h1>
          <span id="operationBadge" class="badge badge-op hidden"></span>
          <span id="countBadge" class="badge badge-count hidden"></span>
        </div>
        <div class="header-actions">
          <button id="refreshBtn" class="icon" type="button" title="Refresh">↻</button>
          <button id="closeBtn" class="icon" type="button" title="Close (Esc)">×</button>
        </div>
      </header>
      <nav id="repoTabs" class="repo-tabs hidden" aria-label="Repositories with conflicts"></nav>
      <div id="subtitleBar" class="subtitle-bar hidden">
        <span id="subtitleText"></span>
        <span class="subtitle-hint">Double-click a file or click Merge… for visual 3-Way Merge Editor</span>
      </div>
      <div id="infoBanner" class="banner banner-info hidden"></div>
      <div id="errorBanner" class="banner banner-error hidden"></div>
      <div class="dialog-body">
        <div class="file-list-pane">
          <ul id="conflictList" class="conflict-list" role="listbox" aria-multiselectable="true"></ul>
          <div id="resolvedState" class="empty-state resolved hidden">
            <div class="empty-icon">✓</div>
            <div id="resolvedTitle" class="empty-title">All conflicts resolved!</div>
            <div id="resolvedSub" class="empty-sub">Click Continue below to finish the operation.</div>
          </div>
          <div id="noConflictState" class="empty-state hidden">
            <div class="empty-icon">✓</div>
            <div class="empty-title">No unresolved Git conflicts</div>
            <div class="empty-sub">All workspace repositories are clean of merge/rebase conflicts.</div>
          </div>
        </div>
        <aside class="action-rail" aria-label="Conflict resolution actions">
          <button id="acceptYoursBtn" class="rail-btn" type="button" disabled>Accept Yours</button>
          <button id="acceptTheirsBtn" class="rail-btn" type="button" disabled>Accept Theirs</button>
          <button id="mergeBtn" class="rail-btn primary" type="button" disabled>Merge…</button>
          <div class="rail-divider"></div>
          <button id="openFileBtn" class="rail-btn" type="button" disabled>Open File</button>
          <button id="externalMergeBtn" class="rail-btn" type="button" disabled>External Tool…</button>
        </aside>
      </div>
      <footer class="dialog-footer">
        <div class="footer-left">
          <button id="abortBtn" class="danger-btn" type="button" disabled>Abort</button>
        </div>
        <div class="footer-right">
          <button id="continueBtn" class="primary" type="button" disabled>Continue</button>
          <button id="footerCloseBtn" type="button">Close</button>
        </div>
      </footer>
    </div>
  </div>
  <div id="loadingOverlay" class="loading-overlay hidden">
    <div class="loading-box">
      <div class="loading-spinner" aria-hidden="true"></div>
      <span id="loadingMessage">Working…</span>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function samePath(a: string, b: string): boolean {
	return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
}

function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let text = '';
	for (let i = 0; i < 32; i++) {
		text += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return text;
}
