import * as path from 'path';
import * as vscode from 'vscode';
import { GitLogService, LogDateRange } from '../git/GitLogService';
import { notifyGitError } from '../git/gitOutput';
import { GitService } from '../git/GitService';
import { showTimedInfoMessage } from '../ui/notify';
import { ConflictsDialogProvider } from './ConflictsDialogProvider';
import {
	GitLogHostToWebview,
	GitLogStatePayload,
	GitLogWebviewToHost,
} from './gitLogMessages';

const PAGE_SIZE = 150;

export class GitLogViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	static readonly viewType = 'copyIdeaGitUi.gitLogView';

	private view?: vscode.WebviewView;
	private viewDisposables: vscode.Disposable[] = [];
	private readonly disposables: vscode.Disposable[] = [];
	private refreshTimer?: ReturnType<typeof setTimeout>;
	private busy = false;

	private selectedRepoRoot?: string;
	private selectedBranch = '__ALL__';
	private query = '';
	private isRegex = false;
	private caseSensitive = false;
	private user = '';
	private date: LogDateRange = 'all';
	private pathFilter = '';
	private loadedCount = 0;
	private selectedHash?: string;
	private listReqSeq = 0;
	private detailReqSeq = 0;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly git: GitService,
		private readonly logService: GitLogService,
		private readonly conflictsDialog: ConflictsDialogProvider,
		private readonly onEnsureGitReady: () => Promise<void>
	) {
		this.disposables.push(
			this.git.onDidChange(() => {
				if (!this.view || !this.view.visible || this.busy) {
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
		this.disposeViewDisposables();
		this.disposables.forEach((d) => d.dispose());
	}

	private async focusView(): Promise<void> {
		try {
			await vscode.commands.executeCommand('workbench.view.extension.copyIdeaGitUiPanel');
		} catch {
			// Ignore and try the view focus command directly below.
		}
		try {
			await vscode.commands.executeCommand('copyIdeaGitUi.gitLogView.focus');
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/not found/i.test(msg)) {
				const action = await vscode.window.showWarningMessage(
					'Pink Hunk Git: Git Log panel needs a window reload after upgrading the extension.',
					'Reload Window'
				);
				if (action === 'Reload Window') {
					await vscode.commands.executeCommand('workbench.action.reloadWindow');
				}
				return;
			}
			throw err;
		}
	}

	async reveal(): Promise<void> {
		await this.focusView();
	}

	async revealForRepo(repoRoot?: string, options?: { toggle?: boolean }): Promise<void> {
		if (options?.toggle && this.view?.visible) {
			await vscode.commands.executeCommand('workbench.action.closePanel');
			return;
		}
		if (repoRoot) {
			this.selectedRepoRoot = repoRoot;
			this.selectedBranch = '__ALL__';
			this.selectedHash = undefined;
		}
		await this.focusView();
		if (this.view) {
			await this.loadFullState();
		}
	}

	async revealForFile(repoRoot: string, filePath: string): Promise<void> {
		this.selectedRepoRoot = repoRoot;
		this.selectedBranch = '__ALL__';
		this.query = '';
		this.user = '';
		this.date = 'all';
		this.pathFilter = filePath.replace(/\\/g, '/');
		this.selectedHash = undefined;
		await this.focusView();
		if (this.view) {
			await this.loadFullState();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.disposeViewDisposables();
		this.view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
		webviewView.webview.html = this.getHtml(webviewView.webview);

		this.viewDisposables.push(
			webviewView.webview.onDidReceiveMessage((msg: GitLogWebviewToHost) => {
				void this.onMessage(msg);
			}),
			webviewView.onDidChangeVisibility(() => {
				if (webviewView.visible) {
					void this.loadFullState();
				}
			}),
			webviewView.onDidDispose(() => {
				this.view = undefined;
				this.viewDisposables = [];
			})
		);
	}

	private disposeViewDisposables(): void {
		const items = this.viewDisposables;
		this.viewDisposables = [];
		items.forEach((d) => d.dispose());
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.loadFullState();
		}, 400);
	}

	private async loadFullState(): Promise<void> {
		if (!this.view) {
			return;
		}

		const seq = ++this.listReqSeq;
		await this.onEnsureGitReady();

		const metas = this.git.getWorkspaceRepositoriesMeta();
		const repos = metas.map((m) => ({
			rootPath: m.rootPath,
			name: m.name,
			branch: m.branch,
		}));

		if (!repos.length) {
			if (seq !== this.listReqSeq) {
				return;
			}
			const emptyPayload: GitLogStatePayload = {
				repos: [],
				selectedRepoRoot: undefined,
				branchTree: undefined,
				branchTrees: [],
				commits: [],
				hasMore: false,
				selectedBranch: '__ALL__',
				query: this.query,
				isRegex: this.isRegex,
				caseSensitive: this.caseSensitive,
				user: this.user,
				date: this.date,
				path: this.pathFilter,
				loading: false,
			};
			this.post({ type: 'state', payload: emptyPayload });
			return;
		}

		if (
			!this.selectedRepoRoot ||
			!repos.some((r) => samePath(r.rootPath, this.selectedRepoRoot!))
		) {
			const active = metas.find((m) => m.isActive) ?? metas[0];
			this.selectedRepoRoot = active.rootPath;
		}

		const currentRepo =
			repos.find((r) => samePath(r.rootPath, this.selectedRepoRoot!)) ?? repos[0];
		this.selectedRepoRoot = currentRepo.rootPath;

		try {
			const [branchTrees, logRes] = await Promise.all([
				Promise.all(
					repos.map((r) => this.logService.getBranchTree(r.rootPath, r.name))
				),
				this.logService.queryCommits({
					repoRoot: currentRepo.rootPath,
					branch: this.selectedBranch,
					query: this.query,
					isRegex: this.isRegex,
					caseSensitive: this.caseSensitive,
					user: this.user,
					date: this.date,
					path: this.pathFilter,
					skip: 0,
					limit: PAGE_SIZE,
				}),
			]);

			if (seq !== this.listReqSeq) {
				return;
			}

			const branchTree = branchTrees.find((t) => samePath(t.repoRoot, currentRepo.rootPath));
			this.loadedCount = logRes.commits.length;
			const payload: GitLogStatePayload = {
				repos,
				selectedRepoRoot: currentRepo.rootPath,
				branchTree,
				branchTrees,
				commits: logRes.commits,
				hasMore: logRes.hasMore,
				selectedBranch: this.selectedBranch,
				query: this.query,
				isRegex: this.isRegex,
				caseSensitive: this.caseSensitive,
				user: this.user,
				date: this.date,
				path: this.pathFilter,
				loading: false,
			};
			this.post({ type: 'state', payload });

			const nextSelected =
				this.selectedHash && logRes.commits.some((c) => c.hash === this.selectedHash)
					? this.selectedHash
					: logRes.commits[0]?.hash;
			if (nextSelected) {
				await this.loadCommitDetails(currentRepo.rootPath, nextSelected);
			}
		} catch (err) {
			if (seq !== this.listReqSeq) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.post({ type: 'error', message });
		}
	}

	private async loadMoreCommits(): Promise<void> {
		if (!this.selectedRepoRoot || this.busy) {
			return;
		}
		const seq = this.listReqSeq;
		const res = await this.logService.queryCommits({
			repoRoot: this.selectedRepoRoot,
			branch: this.selectedBranch,
			query: this.query,
			isRegex: this.isRegex,
			caseSensitive: this.caseSensitive,
			user: this.user,
			date: this.date,
			path: this.pathFilter,
			skip: this.loadedCount,
			limit: PAGE_SIZE,
		});
		if (seq !== this.listReqSeq) {
			return;
		}
		this.loadedCount += res.commits.length;
		this.post({
			type: 'appendCommits',
			commits: res.commits,
			hasMore: res.hasMore,
		});
	}

	private async loadCommitDetails(repoRoot: string, hash: string): Promise<void> {
		this.selectedHash = hash;
		const seq = ++this.detailReqSeq;
		try {
			const details = await this.logService.getCommitDetails(repoRoot, hash);
			if (seq !== this.detailReqSeq) {
				return;
			}
			this.post({ type: 'commitDetails', details });
		} catch (err) {
			if (seq !== this.detailReqSeq) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.post({ type: 'error', message });
		}
	}

	private async onMessage(msg: GitLogWebviewToHost): Promise<void> {
		try {
			switch (msg.type) {
				case 'ready':
				case 'refresh':
					await this.loadFullState();
					break;
				case 'selectRepo':
					this.selectedRepoRoot = msg.repoRoot;
					this.selectedBranch = '__ALL__';
					this.selectedHash = undefined;
					await this.loadFullState();
					break;
				case 'selectRepoBranch':
					this.selectedRepoRoot = msg.repoRoot;
					this.selectedBranch = msg.branch || '__ALL__';
					this.selectedHash = undefined;
					await this.loadFullState();
					break;
				case 'applyFilter':
					this.selectedBranch = msg.branch || '__ALL__';
					this.query = msg.query || '';
					this.isRegex = !!msg.isRegex;
					this.caseSensitive = !!msg.caseSensitive;
					this.user = msg.user || '';
					this.date = msg.date || 'all';
					this.pathFilter = msg.path || '';
					this.selectedHash = undefined;
					await this.loadFullState();
					break;
				case 'loadMore':
					await this.loadMoreCommits();
					break;
				case 'selectCommit':
					if (this.selectedRepoRoot && msg.hash) {
						await this.loadCommitDetails(this.selectedRepoRoot, msg.hash);
					}
					break;
				case 'openCommitFileDiff':
					if (this.selectedRepoRoot) {
						await this.logService.openCommitFileDiff(
							this.selectedRepoRoot,
							msg.hash,
							msg.parents,
							msg.path,
							msg.status,
							msg.oldPath
						);
					}
					break;
				case 'cherryPick':
					await this.handleCherryPick(msg.hash);
					break;
				case 'revertCommit':
					await this.handleRevert(msg.hash);
					break;
				case 'resetToHere':
					await this.handleResetToHere(msg.hash, msg.shortHash);
					break;
				case 'newBranchFromCommit':
					await this.handleNewBranch(msg.hash, msg.shortHash);
					break;
				case 'newTagFromCommit':
					await this.handleNewTag(msg.hash, msg.shortHash);
					break;
				case 'compareWithLocal':
					await this.handleCompareWithLocal(msg.hash, msg.shortHash);
					break;
				case 'copyHash':
					await vscode.env.clipboard.writeText(msg.hash);
					showTimedInfoMessage(`Copied revision hash ${msg.hash.slice(0, 8)}.`);
					break;
			}
		} catch (err) {
			const detailed = await notifyGitError(err);
			this.post({ type: 'error', message: detailed });
		}
	}

	private currentRepoInfo(): { rootPath: string; name: string } | undefined {
		if (!this.selectedRepoRoot) {
			return undefined;
		}
		const meta = this.git
			.getWorkspaceRepositoriesMeta()
			.find((r) => samePath(r.rootPath, this.selectedRepoRoot!));
		return {
			rootPath: this.selectedRepoRoot,
			name: meta?.name ?? path.basename(this.selectedRepoRoot),
		};
	}

	private async handleCherryPick(hash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const res = await this.withBusy(
			() => this.logService.cherryPick(repo.rootPath, repo.name, hash),
			`Cherry-picking ${hash.slice(0, 8)}…`
		);
		if (res.status === 'conflict') {
			await this.conflictsDialog.show(res.repoRoot);
			return;
		}
		if (res.status === 'failed') {
			this.post({ type: 'error', message: res.message });
			vscode.window.showErrorMessage(`Cherry-Pick failed: ${res.message}`);
			return;
		}
		showTimedInfoMessage(res.message ?? `Cherry-picked ${hash.slice(0, 8)}.`);
		await this.loadFullState();
	}

	private async handleRevert(hash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const res = await this.withBusy(
			() => this.logService.revertCommit(repo.rootPath, repo.name, hash),
			`Reverting ${hash.slice(0, 8)}…`
		);
		if (res.status === 'conflict') {
			await this.conflictsDialog.show(res.repoRoot);
			return;
		}
		if (res.status === 'failed') {
			this.post({ type: 'error', message: res.message });
			vscode.window.showErrorMessage(`Revert failed: ${res.message}`);
			return;
		}
		showTimedInfoMessage(res.message ?? `Reverted ${hash.slice(0, 8)}.`);
		await this.loadFullState();
	}

	private async handleResetToHere(hash: string, shortHash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const picked = await vscode.window.showQuickPick(
			[
				{
					label: 'Soft',
					description: 'git reset --soft',
					detail: 'Files will not change; differences will be staged for commit.',
					mode: 'soft' as const,
				},
				{
					label: 'Mixed',
					description: 'git reset --mixed (default)',
					detail: 'Working tree files kept; index reset (changes become unstaged).',
					mode: 'mixed' as const,
				},
				{
					label: 'Hard',
					description: 'git reset --hard',
					detail: 'WARNING: Discards all staged and unstaged local changes!',
					mode: 'hard' as const,
				},
			],
			{
				title: `Reset Current Branch to ${shortHash} (${repo.name})`,
				placeHolder: 'Choose Git reset mode…',
			}
		);
		if (!picked) {
			return;
		}

		if (picked.mode === 'hard') {
			const confirm = await vscode.window.showWarningMessage(
				`Hard reset ${repo.name} to ${shortHash}? All uncommitted tracked changes will be permanently lost.`,
				{ modal: true },
				'Hard Reset'
			);
			if (confirm !== 'Hard Reset') {
				return;
			}
		}

		const res = await this.withBusy(
			() => this.logService.resetBranchTo(repo.rootPath, hash, picked.mode),
			`Resetting (${picked.mode}) to ${shortHash}…`
		);
		if (res.status === 'failed') {
			this.post({ type: 'error', message: res.message });
			vscode.window.showErrorMessage(`Reset failed: ${res.message}`);
			return;
		}
		showTimedInfoMessage(res.message ?? `Reset to ${shortHash}.`);
		await this.loadFullState();
	}

	private async handleNewBranch(hash: string, shortHash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const name = await vscode.window.showInputBox({
			title: `New Branch from ${shortHash}`,
			prompt: `Enter new branch name in ${repo.name}`,
			placeHolder: 'feature/my-branch',
			validateInput: (val) => {
				const t = val.trim();
				if (!t) {
					return 'Branch name is required.';
				}
				if (/\s/.test(t)) {
					return 'Branch name cannot contain whitespace.';
				}
				return undefined;
			},
		});
		if (!name?.trim()) {
			return;
		}
		const res = await this.withBusy(
			() => this.logService.createBranchFromCommit(repo.rootPath, name.trim(), hash, true),
			`Creating branch '${name.trim()}'…`
		);
		if (res.status === 'failed') {
			this.post({ type: 'error', message: res.message });
			vscode.window.showErrorMessage(`Create branch failed: ${res.message}`);
			return;
		}
		showTimedInfoMessage(res.message ?? `Created branch '${name.trim()}'.`);
		await this.loadFullState();
	}

	private async handleNewTag(hash: string, shortHash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const tagName = await vscode.window.showInputBox({
			title: `New Tag on ${shortHash}`,
			prompt: `Enter tag name in ${repo.name}`,
			placeHolder: 'v1.0.0',
			validateInput: (val) => {
				const t = val.trim();
				if (!t) {
					return 'Tag name is required.';
				}
				if (/\s/.test(t)) {
					return 'Tag name cannot contain whitespace.';
				}
				return undefined;
			},
		});
		if (!tagName?.trim()) {
			return;
		}
		const res = await this.withBusy(
			() => this.logService.createTagFromCommit(repo.rootPath, tagName.trim(), hash),
			`Creating tag '${tagName.trim()}'…`
		);
		if (res.status === 'failed') {
			this.post({ type: 'error', message: res.message });
			vscode.window.showErrorMessage(`Create tag failed: ${res.message}`);
			return;
		}
		showTimedInfoMessage(res.message ?? `Created tag '${tagName.trim()}'.`);
		await this.loadFullState();
	}

	private async handleCompareWithLocal(hash: string, shortHash: string): Promise<void> {
		const repo = this.currentRepoInfo();
		if (!repo) {
			return;
		}
		const files = await this.logService.getDiffAgainstLocal(repo.rootPath, hash);
		if (!files.length) {
			showTimedInfoMessage(`Working tree has no differences from ${shortHash}.`);
			return;
		}
		const picked = await vscode.window.showQuickPick(
			files.map((f) => ({
				label: `$(file-code) ${path.basename(f.path)}`,
				description: `${f.status}  ${path.dirname(f.path) === '.' ? '' : path.dirname(f.path)}`,
				filePath: f.path,
			})),
			{
				title: `Compare ${shortHash} with Local (${repo.name}) — ${files.length} file(s)`,
				placeHolder: 'Select a file to open side-by-side Diff with working tree…',
				matchOnDescription: true,
			}
		);
		if (!picked) {
			return;
		}
		const fullPath = path.join(repo.rootPath, picked.filePath);
		const leftUri = this.git.toGitUriForRef(fullPath, hash);
		const rightUri = vscode.Uri.file(fullPath);
		if (!leftUri) {
			vscode.window.showWarningMessage('Git diff URI provider is unavailable.');
			return;
		}
		await vscode.commands.executeCommand(
			'vscode.diff',
			leftUri,
			rightUri,
			`${path.basename(picked.filePath)} (${shortHash} ↔ Local)`
		);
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

	private post(message: GitLogHostToWebview): void {
		void this.view?.webview.postMessage(message);
	}

	private getHtml(webview: vscode.Webview): string {
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'gitLog.css')
		);
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'gitLog.js')
		);
		const nonce = getNonce();

		return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Git Log</title>
</head>
<body>
  <div class="gitlog-root">
    <div id="errorBanner" class="error-banner hidden"></div>
    <main class="log-columns">
      <aside id="branchesPane" class="col-branches">
        <div class="pane-toolbar">
          <input id="branchFilterInput" class="tool-input full" type="text" placeholder="Branch or tag" spellcheck="false" />
        </div>
        <div id="branchesTree" class="branches-tree"></div>
      </aside>
      <div id="splitterLeft" class="splitter" role="separator" aria-orientation="vertical"></div>
      <section class="col-commits">
        <div class="pane-toolbar commits-toolbar">
          <button id="toggleBranchesBtn" class="tool-btn active" type="button" title="Toggle Branches pane">⎇</button>
          <div class="search-wrap">
            <input id="queryInput" class="tool-input" type="text" placeholder="Text or hash" spellcheck="false" />
            <button id="regexBtn" class="inline-toggle" type="button" title="Use Regular Expression">.*</button>
            <button id="caseBtn" class="inline-toggle" type="button" title="Match Case">Cc</button>
          </div>
          <input id="userInput" class="tool-input narrow" type="text" placeholder="User" spellcheck="false" title="Filter by author" />
          <select id="dateSelect" class="tool-select" title="Filter by date">
            <option value="all">Date</option>
            <option value="24h">24h</option>
            <option value="7d">7d</option>
            <option value="30d">30d</option>
            <option value="90d">90d</option>
          </select>
          <input id="pathInput" class="tool-input narrow" type="text" placeholder="Path" spellcheck="false" title="Filter by file or folder path" />
          <select id="repoSelect" class="tool-select hidden" title="Repository"></select>
          <button id="clearFiltersBtn" class="tool-btn" type="button" title="Clear filters">✕</button>
          <button id="refreshBtn" class="tool-btn" type="button" title="Refresh Git Log">↻</button>
        </div>
        <div id="commitsScroll" class="commits-scroll">
          <div id="commitsList" class="commits-list" role="listbox"></div>
          <div id="emptyCommits" class="empty-hint hidden">No commits match the current filter.</div>
          <div id="loadMoreWrap" class="load-more-wrap hidden">
            <button id="loadMoreBtn" class="load-more-btn" type="button">Load More Commits</button>
          </div>
        </div>
      </section>
      <div id="splitterRight" class="splitter" role="separator" aria-orientation="vertical"></div>
      <aside id="detailsPane" class="col-details">
        <div class="files-section">
          <div class="pane-toolbar files-toolbar">
            <button id="showDiffBtn" class="tool-btn" type="button" title="Show Diff (Ctrl+D)">⇄</button>
            <button id="expandFilesBtn" class="tool-btn" type="button" title="Expand All">▾▾</button>
            <button id="collapseFilesBtn" class="tool-btn" type="button" title="Collapse All">▸▸</button>
            <span id="filesHeaderTitle" class="files-toolbar-title"></span>
          </div>
          <div id="filesList" class="files-list" role="tree"></div>
        </div>
        <div class="detail-meta-section">
          <div id="commitMeta" class="commit-meta">
            <div class="empty-hint">Select a commit to view details.</div>
          </div>
        </div>
      </aside>
    </main>
  </div>
  <div id="contextMenu" class="context-menu hidden" role="menu">
    <button type="button" data-action="cherryPick">Cherry-Pick</button>
    <button type="button" data-action="revertCommit">Revert Commit</button>
    <div class="menu-sep"></div>
    <button type="button" data-action="resetToHere">Reset Current Branch to Here…</button>
    <button type="button" data-action="newBranchFromCommit">New Branch…</button>
    <button type="button" data-action="newTagFromCommit">New Tag…</button>
    <div class="menu-sep"></div>
    <button type="button" data-action="compareWithLocal">Compare with Local…</button>
    <button type="button" data-action="copyHash">Copy Revision Hash</button>
  </div>
  <div id="busyOverlay" class="busy-overlay hidden">
    <div class="busy-box">
      <div class="spinner"></div>
      <span id="busyMessage">Working…</span>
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
