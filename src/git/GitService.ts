import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { existsSync, readFileSync, statSync } from 'fs';
import { execFile as execFileCb, spawn } from 'child_process';
import { promisify } from 'util';

const execFile = promisify(execFileCb);
import { API, Change, GitErrorCodes, GitExtension, Repository, Status } from '../git/git';
import {
	formatGitError,
	formatGitShellCommand,
	logExtension,
	logGitFail,
	logGitOk,
	logGitStart,
	setUserGitLogging,
} from './gitOutput';
import { isLikelyCloneUrl, parseCloneUrl } from './cloneUrl';
import { isSoftExclusiveEnabled, SOFT_EXCLUSIVE_SETTING } from './softExclusive';
import {
	ChangeItem,
	CommitLogItem,
	CommitRepoResult,
	DiffResult,
	RepoSnapshot,
	SyncMode,
	WorkspaceSnapshot,
} from '../panel/messages';
import { PushCommitItem, PushCommitDetails, PushTarget } from '../panel/pushMessages';
import {
	buildLocaleFallbackMessage,
	collectDiffsForCommitMessage,
	formatCommitMessageStyle,
	generateCommitMessageWithLanguageModel,
	isCommitMessageInTargetCjk,
	isGenericFileCountMessage,
	resolveEffectiveCommitMessageLocale,
	rewriteCommitMessageForLocale,
	withTemporaryCommitLanguageRule,
} from '../commitMessage/generateCommitMessage';
import { peelLeadingVersionDatePrefix } from '../commitMessage/prefixTemplate';
import {
	generateCommitMessageWithOpenAiApi,
	getOpenAiCompatibleConfig,
} from '../commitMessage/openAiCommit';

const MAX_DIFF_BYTES = 1_000_000;

export class PushRejectedError extends Error {
	readonly kind = 'push-rejected' as const;

	constructor(message: string) {
		super(message);
		this.name = 'PushRejectedError';
	}
}

export type SyncResult =
	| { status: 'ok'; mode: SyncMode }
	| { status: 'conflict'; mode: SyncMode; conflicts: ChangeItem[]; message: string }
	| { status: 'failed'; mode: SyncMode; message: string };

export type PullAllResult = {
	succeeded: string[];
	failed: Array<{ repository: string; error: string }>;
};

export type CloneProgress = {
	phase: 'counting' | 'compressing' | 'receiving' | 'resolving' | 'updating' | 'other';
	overallPercent?: number;
	percent?: number;
	downloadedKB?: number;
	totalKB?: number;
	speedKBps?: number;
	detail: string;
};

export type CloneTask = {
	promise: Promise<string>;
	cancel: () => void;
};

export type GitProxyStatus = {
	currentProxy?: string;
	usingSessionProxy: boolean;
};

export type WorkspaceRepoMeta = {
	rootPath: string;
	name: string;
	branch?: string;
	detached: boolean;
	commit?: string;
	upstream?: string;
	ahead: number;
	behind: number;
	conflictCount: number;
	isActive: boolean;
};

export class GitService implements vscode.Disposable {
	private api: API | undefined;
	private gitExecutable = 'git';
	private configuredGitProxy: string | undefined;
	private sessionGitProxy: string | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;
	private repoDisposables: vscode.Disposable[] = [];
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
	/** While > 0, skip auto refresh so file watchers cannot race user git writes (index.lock). */
	private refreshSuspended = 0;
	/** Coalesce repo-state events during suspended ops; flush once afterwards. */
	private changePendingWhileSuspended = false;
	private lastKnownFileUri: vscode.Uri | undefined;
	private contextUri: vscode.Uri | undefined;
	private activeRepoRoot: string | undefined;
	/** Manual repo pick from the UI; cleared when the focused editor file maps to a repo. */
	private pinnedRepoRoot: string | undefined;
	private fileWatchersSetup = false;
	/** Per-repo watchers for .git HEAD/index/refs so external clients (IDEA) update the panel. */
	private gitMetaWatchers = new Map<string, vscode.Disposable>();
	private editorListenersSetup = false;
	private initState: 'pending' | 'ready' | 'failed' = 'pending';
	private initError = '';
	/** True while background openRepository / nested root scan is still running. */
	private discovering = false;
	private fileWatcherTimer: ReturnType<typeof setTimeout> | undefined;
	/** Commit panel visible — soft-exclusive poll only runs while true. */
	private commitPanelVisible = false;
	/** Replaces git.autorefresh: status the active repo while the Commit panel is visible. */
	private softRefreshPollTimer: ReturnType<typeof setInterval> | undefined;
	/** Replaces git.autofetch: fetch upstreams so ahead/behind (N↓) stay current. */
	private softAutofetchTimer: ReturnType<typeof setInterval> | undefined;
	private softAutofetchInFlight = false;
	private lastSoftAutofetchAt = 0;
	/** ~1.5s matches built-in autorefresh feel without dual-client lock races. */
	private static readonly SOFT_REFRESH_POLL_MS = 1_500;
	/** Matches VS Code `git.autofetchPeriod` default (180s). */
	private static readonly SOFT_AUTOFETCH_MS = 180_000;
	private pendingDiffAdvance: { repoRoot: string; path: string } | undefined;
	private pendingDiffRetreat: { repoRoot: string; path: string } | undefined;
	private diffNavDecorationType: vscode.TextEditorDecorationType | undefined;
	/** Cached ignored paths per repo root (from `git status --ignored`). */
	private ignoredByRoot = new Map<string, ChangeItem[]>();
	private ignoredRefreshInFlight: Promise<void> | undefined;
	/** Incremental refresh queue: only status these repo roots (unless pendingStatusAll). */
	private pendingStatusRoots = new Set<string>();
	private pendingStatusAll = false;
	private pendingIgnoredRoots = new Set<string>();
	private pendingIgnoredAll = false;
	private refreshInFlight: Promise<void> | undefined;
	private refreshQueued = false;
	private discoverReposInFlight: Promise<string[]> | undefined;

	/**
	 * Ready as soon as vscode.git API is usable so the panel can paint from
	 * already-open repositories. Nested-root discovery and heavy file watchers run
	 * in the background and must not block first paint.
	 */
	async init(): Promise<{ ok: true } | { ok: false; error: string }> {
		const t0 = Date.now();
		let last = t0;
		const mark = (label: string) => {
			const now = Date.now();
			logExtension(
				`Git init: ${label} | this step: ${now - last}ms | since start: ${now - t0}ms`
			);
			last = now;
		};

		const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
		if (!extension) {
			this.initState = 'failed';
			this.initError = 'VS Code Git extension is not available.';
			this._onDidChange.fire();
			return { ok: false, error: this.initError };
		}

		// Start vscode.git activate ASAP; resolve executable in parallel.
		// Proxy is deferred — only needed for clone/push, not the Commit panel.
		const activateP = (async () => {
			if (!extension.isActive) {
				await extension.activate();
			}
		})();
		const [exe] = await Promise.all([this.resolveGitExecutable(), activateP]);
		this.gitExecutable = exe;
		mark('git exe + vscode.git activate');
		void this.readConfiguredGitProxy().then((proxy) => {
			this.configuredGitProxy = proxy;
		});

		const gitExtension = extension.exports;
		if (!gitExtension.enabled) {
			this.initState = 'failed';
			this.initError = 'VS Code Git extension is disabled. Please enable it to use this panel.';
			this._onDidChange.fire();
			return { ok: false, error: this.initError };
		}

		this.api = gitExtension.getAPI(1);
		this.disposables.push(
			this.api.onDidChangeState(() => {
				this.bindRepositoryEvents();
				this._onDidChange.fire();
			}),
			this.api.onDidOpenRepository(() => {
				this.bindRepositoryEvents();
				this._onDidChange.fire();
			}),
			this.api.onDidCloseRepository(() => {
				this.bindRepositoryEvents();
				this._onDidChange.fire();
			})
		);

		await this.waitForGitApiReady();
		mark(`API ready (${this.api.repositories.length} repos, state=${this.api.state})`);

		this.bindRepositoryEvents();
		this.setupEditorListeners();
		// Mark discovery before unblocking so 0-repo workspaces keep Loading
		// (avoids a tick of "not a Git repository" between ready and discover).
		this.discovering = true;
		// Unblock the Commit panel immediately — do not wait for discovery/status.
		this.initState = 'ready';
		this._onDidChange.fire();
		mark('first paint ready');

		void this.completeInitInBackground(t0);
		return { ok: true };
	}

	/** Discover missing roots; status only newly opened repos (skip redundant full status). */
	private async completeInitInBackground(t0: number): Promise<void> {
		let openedRoots: string[] = [];
		try {
			openedRoots = await this.ensureWorkspaceRepositoriesDiscovered();
			logExtension(
				`Git init: discovery done (${this.api?.repositories.length ?? 0} repos, opened ${openedRoots.length}) | since start: ${Date.now() - t0}ms`
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logExtension(`Git init: discovery failed: ${message}`);
		} finally {
			this.discovering = false;
			this._onDidChange.fire();
		}
		// openRepository already ran status internally — only re-status what we just opened.
		// Soft exclusive disables vscode.git autorefresh, so cached state may be stale:
		// always catch up the active repo even when nothing was newly opened.
		if (openedRoots.length) {
			logExtension(
				`Git init: status ${openedRoots.length} newly opened repo(s) only | since start: ${Date.now() - t0}ms`
			);
			this.scheduleRootsStatus(openedRoots);
		} else if (isSoftExclusiveEnabled()) {
			logExtension(
				`Git init: soft exclusive catch-up status (active repo) | since start: ${Date.now() - t0}ms`
			);
			this.scheduleActiveRepoStatus();
		} else {
			logExtension(
				`Git init: skip startup status (repos already open in vscode.git) | since start: ${Date.now() - t0}ms`
			);
		}
		// Soft exclusive relies on our watchers — mount sooner than the deferred cold start.
		this.scheduleFileWatchers(isSoftExclusiveEnabled() ? 500 : 3_000);
		this.syncSoftRefreshPoll();
		this.syncSoftAutofetch();
		logExtension(`Git init: background warmup scheduled | since start: ${Date.now() - t0}ms`);
	}

	private async resolveGitExecutable(): Promise<string> {
		const configValue = vscode.workspace.getConfiguration('git').get<string | string[]>('path');
		const candidates = Array.isArray(configValue)
			? configValue
			: typeof configValue === 'string'
				? [configValue]
				: [];
		for (const raw of candidates) {
			const candidate = raw.trim();
			if (!candidate) {
				continue;
			}
			try {
				await execFile(candidate, ['--version'], {
					maxBuffer: 256 * 1024,
					env: process.env,
				});
				return candidate;
			} catch {
				// Try next configured path.
			}
		}
		return 'git';
	}

	private async readConfiguredGitProxy(): Promise<string | undefined> {
		const fromEnv =
			process.env.HTTPS_PROXY ||
			process.env.https_proxy ||
			process.env.HTTP_PROXY ||
			process.env.http_proxy;
		if (fromEnv?.trim()) {
			return fromEnv.trim();
		}
		const readKey = async (key: string): Promise<string | undefined> => {
			try {
				const { stdout } = await execFile(this.gitExecutable, ['config', '--get', key], {
					maxBuffer: 256 * 1024,
					env: process.env,
				});
				const value = bufferToString(stdout).trim();
				return value || undefined;
			} catch {
				return undefined;
			}
		};
		return (await readKey('https.proxy')) || (await readKey('http.proxy'));
	}

	getGitProxyStatus(): GitProxyStatus {
		return {
			currentProxy: this.sessionGitProxy || this.configuredGitProxy,
			usingSessionProxy: Boolean(this.sessionGitProxy),
		};
	}

	setSessionGitProxy(proxy?: string): void {
		const value = proxy?.trim();
		this.sessionGitProxy = value || undefined;
	}

	private withSessionProxyArgs(args: string[]): string[] {
		if (!this.sessionGitProxy) {
			return args;
		}
		return [
			'-c',
			`http.proxy=${this.sessionGitProxy}`,
			'-c',
			`https.proxy=${this.sessionGitProxy}`,
			...args,
		];
	}

	markInitFailed(error: string): void {
		this.initState = 'failed';
		this.initError = error;
		this._onDidChange.fire();
	}

	/**
	 * Soft exclusive replaces git.autorefresh: poll the active repo while the
	 * Commit panel is visible so missed watcher events still surface untracked files.
	 * External commits are primarily detected via .git HEAD/index/refs watchers.
	 */
	setCommitPanelVisible(visible: boolean): void {
		this.commitPanelVisible = visible;
		this.syncSoftRefreshPoll();
		this.syncSoftAutofetch();
	}

	private syncSoftRefreshPoll(): void {
		const want = this.commitPanelVisible && isSoftExclusiveEnabled();
		if (want) {
			if (this.softRefreshPollTimer) {
				return;
			}
			this.softRefreshPollTimer = setInterval(() => {
				this.pollActiveRepoStatus();
			}, GitService.SOFT_REFRESH_POLL_MS);
			return;
		}
		if (this.softRefreshPollTimer) {
			clearInterval(this.softRefreshPollTimer);
			this.softRefreshPollTimer = undefined;
		}
	}

	/**
	 * Soft exclusive replaces git.autofetch (disabled to avoid index.lock races).
	 * Same 3-minute period as VS Code's default `git.autofetchPeriod`.
	 */
	private syncSoftAutofetch(): void {
		const want = isSoftExclusiveEnabled() && this.initState === 'ready';
		if (want) {
			if (this.softAutofetchTimer) {
				return;
			}
			// Trigger an immediate first fetch on startup, then keep the normal period.
			this.lastSoftAutofetchAt = 0;
			this.softAutofetchTimer = setInterval(() => {
				void this.pollSoftAutofetch();
			}, GitService.SOFT_AUTOFETCH_MS);
			void this.pollSoftAutofetch();
			return;
		}
		if (this.softAutofetchTimer) {
			clearInterval(this.softAutofetchTimer);
			this.softAutofetchTimer = undefined;
		}
	}

	/** Silent `git fetch` of each repo's upstream so `HEAD.behind` (N↓) can update. */
	private async pollSoftAutofetch(options?: { overdueOnly?: boolean }): Promise<void> {
		if (!isSoftExclusiveEnabled() || this.initState !== 'ready') {
			return;
		}
		if (this.refreshSuspended > 0 || this.softAutofetchInFlight) {
			return;
		}
		if (!vscode.window.state.focused) {
			return;
		}
		if (
			options?.overdueOnly &&
			Date.now() - this.lastSoftAutofetchAt < GitService.SOFT_AUTOFETCH_MS
		) {
			return;
		}
		const repos = this.listWorkspaceRepositories();
		if (!repos.length) {
			return;
		}
		this.softAutofetchInFlight = true;
		this.lastSoftAutofetchAt = Date.now();
		try {
			const fetchedRoots: string[] = [];
			for (const repo of repos) {
				if (this.refreshSuspended > 0) {
					break;
				}
				if (await this.fetchUpstreamSilent(repo)) {
					fetchedRoots.push(repo.rootUri.fsPath);
				}
			}
			if (fetchedRoots.length) {
				this.scheduleRootsStatus(fetchedRoots);
			}
		} finally {
			this.softAutofetchInFlight = false;
		}
	}

	/** Fetch the tracked upstream only — enough for ahead/behind, no auth UI. */
	private async fetchUpstreamSilent(repo: Repository): Promise<boolean> {
		const upstream = repo.state.HEAD?.upstream;
		if (!upstream?.remote) {
			return false;
		}
		const root = repo.rootUri.fsPath;
		const args = this.withSessionProxyArgs(
			upstream.name
				? ['fetch', '--quiet', upstream.remote, upstream.name]
				: ['fetch', '--quiet', upstream.remote]
		);
		try {
			await execFile(this.gitExecutable, args, {
				cwd: root,
				maxBuffer: 10 * 1024 * 1024,
				env: {
					...process.env,
					GIT_TERMINAL_PROMPT: '0',
					GIT_OPTIONAL_LOCKS: '0',
				},
			});
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logExtension(`Soft autofetch failed (${this.repoDisplayName(root)}): ${message}`);
			return false;
		}
	}

	/** Silent git status for the focused repo — skip if a write or refresh is already in flight. */
	private pollActiveRepoStatus(): void {
		if (this.refreshSuspended > 0 || this.initState !== 'ready') {
			return;
		}
		if (this.refreshInFlight || this.refreshTimer || this.pendingStatusAll || this.pendingStatusRoots.size) {
			return;
		}
		this.scheduleActiveRepoStatus();
	}

	private setupEditorListeners(): void {
		if (this.editorListenersSetup) {
			return;
		}
		this.editorListenersSetup = true;
		this.disposables.push(
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				if (editor?.document.uri.scheme === 'file') {
					this.rememberFileUri(editor.document.uri);
				}
				// Repo/active file switch only needs a cheap UI snapshot push.
				this.scheduleSnapshot();
			}),
			vscode.workspace.onDidChangeTextDocument((event) => {
				if (event.document.uri.scheme === 'file') {
					this.rememberFileUri(event.document.uri);
					// Unsaved edits are merged via collectDirtyDocuments — no git status.
					this.scheduleSnapshot();
				}
			}),
			vscode.workspace.onDidSaveTextDocument((doc) => {
				if (doc.uri.scheme === 'file') {
					this.scheduleRefresh(doc.uri);
				}
			}),
			// Explorer / VS Code FS API creates are more reliable than **/* watchers on Windows.
			vscode.workspace.onDidCreateFiles((e) => {
				for (const uri of e.files) {
					if (uri.scheme === 'file') {
						this.scheduleRefresh(uri, { ignored: true });
					}
				}
			}),
			vscode.workspace.onDidDeleteFiles((e) => {
				for (const uri of e.files) {
					if (uri.scheme === 'file') {
						this.scheduleRefresh(uri, { ignored: true });
					}
				}
			}),
			vscode.workspace.onDidRenameFiles((e) => {
				for (const file of e.files) {
					if (file.oldUri.scheme === 'file') {
						this.scheduleRefresh(file.oldUri, { ignored: true });
					}
					if (file.newUri.scheme === 'file') {
						this.scheduleRefresh(file.newUri, { ignored: true });
					}
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				void this.ensureWorkspaceRepositoriesDiscovered().then((openedRoots) => {
					this.bindRepositoryEvents();
					if (openedRoots.length) {
						this.scheduleRootsStatus(openedRoots);
					}
					this._onDidChange.fire();
				});
			}),
			vscode.window.onDidChangeWindowState((state) => {
				if (state.focused) {
					void this.pollSoftAutofetch({ overdueOnly: true });
				}
			}),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration(SOFT_EXCLUSIVE_SETTING)) {
					this.syncSoftRefreshPoll();
					this.syncSoftAutofetch();
				}
			})
		);
	}

	/** Defer recursive file watchers — they are expensive on large multi-root Windows workspaces. */
	private scheduleFileWatchers(delayMs: number): void {
		if (this.fileWatchersSetup || this.fileWatcherTimer) {
			return;
		}
		this.fileWatcherTimer = setTimeout(() => {
			this.fileWatcherTimer = undefined;
			this.setupFileWatchers();
		}, delayMs);
	}

	private setupFileWatchers(): void {
		if (this.fileWatchersSetup) {
			return;
		}

		const folders = vscode.workspace.workspaceFolders;
		if (!folders?.length) {
			return;
		}

		this.fileWatchersSetup = true;
		for (const folder of folders) {
			const pattern = new vscode.RelativePattern(folder, '**/*');
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			this.disposables.push(
				watcher,
				watcher.onDidChange((uri) => this.scheduleRefresh(uri)),
				watcher.onDidCreate((uri) => this.scheduleRefresh(uri, { ignored: true })),
				watcher.onDidDelete((uri) => this.scheduleRefresh(uri, { ignored: true }))
			);
		}
		// Catch files created during the deferred watcher gap (esp. soft exclusive).
		if (isSoftExclusiveEnabled()) {
			this.scheduleActiveRepoStatus();
		}
	}

	/**
	 * IDEA lists every VCS root (including clean 0/0 modules). vscode.git may miss
	 * nested repos depending on scan depth / detection mode — open them ourselves.
	 * @returns Roots that were newly opened in this pass (empty if all already open).
	 */
	private async ensureWorkspaceRepositoriesDiscovered(): Promise<string[]> {
		if (!this.api?.openRepository) {
			return [];
		}
		if (this.discoverReposInFlight) {
			return this.discoverReposInFlight;
		}

		this.discoverReposInFlight = this.discoverWorkspaceRepositories();
		try {
			return await this.discoverReposInFlight;
		} finally {
			this.discoverReposInFlight = undefined;
		}
	}

	private async discoverWorkspaceRepositories(): Promise<string[]> {
		if (!this.api?.openRepository) {
			return [];
		}

		const folders = vscode.workspace.workspaceFolders ?? [];
		if (!folders.length) {
			return [];
		}

		const configuredDepth = vscode.workspace
			.getConfiguration('git')
			.get<number>('repositoryScanMaxDepth', 1);
		// Match VS Code when unlimited (-1); otherwise at least depth 1 so sibling
		// module folders under a workspace root are found (ecp/payment, …).
		const maxDepth =
			configuredDepth < 0 ? 4 : Math.max(1, Math.min(configuredDepth || 1, 4));

		const t0 = Date.now();
		const roots = new Set<string>();
		// Scan workspace folders in parallel — each root is independent.
		await Promise.all(
			folders.map(async (folder) => {
				const folderPath = folder.uri.fsPath;
				const existing = this.api?.getRepository(folder.uri);
				if (existing) {
					roots.add(path.normalize(existing.rootUri.fsPath));
					return;
				}
				// Fast path: workspace folder is itself a git root (common multi-root case).
				if (await this.hasGitMetadata(folderPath)) {
					roots.add(path.normalize(folderPath));
					return;
				}
				for (const root of await this.findGitRoots(folderPath, maxDepth)) {
					roots.add(path.normalize(root));
				}
			})
		);
		logExtension(
			`Git discover: scanned ${folders.length} folders -> ${roots.size} roots | this step: ${Date.now() - t0}ms`
		);

		const toOpen = [...roots].filter((root) => !this.api!.getRepository(vscode.Uri.file(root)));
		if (!toOpen.length) {
			logExtension('Git discover: nothing to open (all roots already in vscode.git)');
			return [];
		}

		const openStart = Date.now();
		const openedRoots: string[] = [];
		// Cap concurrency: openRepository triggers git status internally; unbounded
		// parallelism thrashes disks, serial open adds up to multi-second stalls.
		await this.mapPool(toOpen, 4, async (root) => {
			try {
				const repo = await this.api!.openRepository!(vscode.Uri.file(root));
				if (repo) {
					openedRoots.push(path.normalize(repo.rootUri.fsPath));
				}
			} catch {
				// Not a usable git root (or Git extension rejected it).
			}
		});
		logExtension(
			`Git discover: opened ${openedRoots.length}/${toOpen.length} repos | this step: ${Date.now() - openStart}ms`
		);

		if (openedRoots.length > 0) {
			this.bindRepositoryEvents();
		}
		return openedRoots;
	}

	/** Run async work over items with a fixed concurrency limit. */
	private async mapPool<T>(
		items: T[],
		concurrency: number,
		worker: (item: T) => Promise<void>
	): Promise<void> {
		if (!items.length) {
			return;
		}
		let next = 0;
		const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
			while (true) {
				const index = next;
				next += 1;
				if (index >= items.length) {
					return;
				}
				await worker(items[index]);
			}
		});
		await Promise.all(runners);
	}

	/** Breadth-first find directories that contain a `.git` dir/file, up to maxDepth. */
	private async findGitRoots(startDir: string, maxDepth: number): Promise<string[]> {
		const found: string[] = [];
		const skipNames = new Set([
			'node_modules',
			'.git',
			'out',
			'dist',
			'build',
			'.next',
			'target',
			'vendor',
			'__pycache__',
		]);

		type QueueItem = { dir: string; depth: number };
		const queue: QueueItem[] = [{ dir: startDir, depth: 0 }];

		while (queue.length) {
			const { dir, depth } = queue.shift()!;
			if (await this.hasGitMetadata(dir)) {
				found.push(dir);
				// Do not descend into a found repo — huge module trees (target/, src/)
				// dominate startup cost; nested VCS roots under an already-open repo
				// are left to vscode.git submodule / auto-detect.
				continue;
			}
			if (depth >= maxDepth) {
				continue;
			}
			let entries: Array<{ name: string; isDirectory(): boolean }> = [];
			try {
				entries = await fs.readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || skipNames.has(entry.name) || entry.name.startsWith('.')) {
					continue;
				}
				queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
			}
		}

		return found;
	}

	private async hasGitMetadata(dir: string): Promise<boolean> {
		try {
			const gitPath = path.join(dir, '.git');
			const stat = await fs.stat(gitPath);
			return stat.isDirectory() || stat.isFile();
		} catch {
			return false;
		}
	}

	/**
	 * Wait until the built-in Git API is usable for first paint.
	 * Prefer returning as soon as repositories appear — full `initialized` can lag
	 * behind the first open repos by a second or more on multi-root workspaces.
	 */
	private async waitForGitApiReady(timeoutMs = 15_000): Promise<void> {
		if (!this.api) {
			return;
		}
		if (this.api.state === 'initialized' || this.api.repositories.length > 0) {
			return;
		}

		await new Promise<void>((resolve) => {
			const api = this.api!;
			let settled = false;

			const finish = () => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				subState.dispose();
				subOpen.dispose();
				resolve();
			};

			const tryFinish = () => {
				if (api.state === 'initialized' || api.repositories.length > 0) {
					finish();
				}
			};

			const subState = api.onDidChangeState(() => tryFinish());
			const subOpen = api.onDidOpenRepository(() => tryFinish());

			const timer = setTimeout(() => {
				console.warn(
					'Pink Hunk Git: timed out waiting for Git API; continuing anyway.'
				);
				finish();
			}, timeoutMs);

			// Race: state/repos may have changed before listeners attached.
			tryFinish();
		});
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		if (this.fileWatcherTimer) {
			clearTimeout(this.fileWatcherTimer);
			this.fileWatcherTimer = undefined;
		}
		if (this.softRefreshPollTimer) {
			clearInterval(this.softRefreshPollTimer);
			this.softRefreshPollTimer = undefined;
		}
		if (this.softAutofetchTimer) {
			clearInterval(this.softAutofetchTimer);
			this.softAutofetchTimer = undefined;
		}
		this.disposeGitMetadataWatchers();
		this.repoDisposables.forEach((d) => d.dispose());
		this.disposables.forEach((d) => d.dispose());
		this._onDidChange.dispose();
	}

	async runWithUserLogging<T>(fn: () => Promise<T>): Promise<T> {
		setUserGitLogging(true);
		this.refreshSuspended += 1;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		try {
			return await fn();
		} finally {
			this.refreshSuspended = Math.max(0, this.refreshSuspended - 1);
			setUserGitLogging(false);
			if (this.refreshSuspended === 0) {
				const pending = this.changePendingWhileSuspended;
				this.changePendingWhileSuspended = false;
				// Flush UI listeners for status updates that arrived while suspended
				// (e.g. repo.status() after batch add). Dropping this caused stale
				// checkboxes and Fast Push unstaging freshly-added files.
				if (pending) {
					this._onDidChange.fire();
				}
				// One catch-up refresh after the whole batch (IDEA-style UI update).
				this.scheduleRefresh();
			}
		}
	}

	/**
	 * Clone a remote repository into `targetDirectory` via `git clone`.
	 * Does not require an existing workspace repository.
	 * @returns Absolute path of the cloned directory.
	 */
	async cloneRepository(url: string, targetDirectory: string): Promise<string> {
		const task = this.startCloneRepository(url, targetDirectory);
		return task.promise;
	}

	startCloneRepository(
		url: string,
		targetDirectory: string,
		onProgress?: (progress: CloneProgress) => void
	): CloneTask {
		const trimmedUrl = url.trim();
		const target = path.resolve(targetDirectory.trim());
		let child: ReturnType<typeof spawn> | undefined;
		let cancelled = false;
		let rejectSettle: ((reason?: unknown) => void) | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const promise = (async () => {
			if (!trimmedUrl) {
				throw new Error('Repository URL is required.');
			}
			if (!isLikelyCloneUrl(trimmedUrl)) {
				throw new Error('Repository URL is invalid. Use an HTTPS or SSH URL.');
			}
			const parsed = parseCloneUrl(trimmedUrl);
			if (parsed.protocol === 'unknown') {
				throw new Error('Unable to detect repository protocol. Use an HTTPS or SSH URL.');
			}

			const parentDir = path.dirname(target);
			await fs.mkdir(parentDir, { recursive: true });

			try {
				const stat = await fs.stat(target);
				if (stat.isDirectory()) {
					const entries = await fs.readdir(target);
					if (entries.length > 0) {
						throw new Error(`Target directory already exists and is not empty: ${target}`);
					}
				} else {
					throw new Error(`Target path already exists and is not a directory: ${target}`);
				}
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== 'ENOENT') {
					throw err;
				}
			}

			const args = this.withSessionProxyArgs(['clone', '--progress', trimmedUrl, target]);
			const command = formatGitShellCommand(args);
			logGitStart(parentDir, command);
			const started = Date.now();
			const stderrChunks: string[] = [];
			const stdoutChunks: string[] = [];
			let stderrBuffer = '';

			return await new Promise<string>((resolve, reject) => {
				rejectSettle = reject;
				child = spawn(this.gitExecutable, args, {
					cwd: parentDir,
					env: process.env,
					stdio: ['ignore', 'pipe', 'pipe'],
				});

				child.stdout?.on('data', (chunk: Buffer) => {
					const text = chunk.toString('utf8');
					stdoutChunks.push(text);
				});

				child.stderr?.on('data', (chunk: Buffer) => {
					const text = chunk.toString('utf8');
					stderrChunks.push(text);
					stderrBuffer += text;
					const lines = stderrBuffer.split(/\r?\n|\r/);
					stderrBuffer = lines.pop() ?? '';
					for (const line of lines) {
						const parsedProgress = parseCloneProgressLine(line);
						if (parsedProgress) {
							onProgress?.(parsedProgress);
						}
					}
				});

				child.on('error', (err) => {
					if (killTimer) {
						clearTimeout(killTimer);
						killTimer = undefined;
					}
					logGitFail(err, Date.now() - started);
					reject(err);
				});

				child.on('close', (code) => {
					if (killTimer) {
						clearTimeout(killTimer);
						killTimer = undefined;
					}
					const tailLine = stderrBuffer.trim();
					if (tailLine) {
						const parsedTail = parseCloneProgressLine(tailLine);
						if (parsedTail) {
							onProgress?.(parsedTail);
						}
					}
					const output = combineGitOutput(stdoutChunks.join(''), stderrChunks.join(''));
					if (cancelled) {
						const cancelError = new Error('Clone was force-cancelled.');
						logGitFail(cancelError, Date.now() - started, output);
						reject(cancelError);
						return;
					}
					if (code === 0) {
						logGitOk(Date.now() - started, output);
						resolve(target);
						return;
					}
					const message = (stderrChunks.join('').trim() || stdoutChunks.join('').trim() || `git clone failed with exit code ${code}`).trim();
					const err = new Error(message);
					logGitFail(err, Date.now() - started, output);
					reject(err);
				});
			});
		})();

		return {
			promise,
			cancel: () => {
				cancelled = true;
				if (!child || child.exitCode !== null) {
					return;
				}
				try {
					child.kill('SIGTERM');
				} catch {
					// ignore
				}
				killTimer = setTimeout(() => {
					if (!child || child.exitCode !== null) {
						return;
					}
					try {
						child.kill('SIGKILL');
					} catch {
						// ignore
					}
				}, 1200);
				// If process doesn't emit close due to abnormal environment, fail-safe reject.
				setTimeout(() => {
					if (child && child.exitCode === null) {
						try {
							child.kill('SIGKILL');
						} catch {
							// ignore
						}
					}
					rejectSettle?.(new Error('Clone was force-cancelled.'));
				}, 5000);
			},
		};
	}

	getRepositoryCount(): number {
		return this.listWorkspaceRepositories().length;
	}

	getRepositoryList(): Array<{ rootPath: string; name: string }> {
		return this.listWorkspaceRepositories().map((repo) => ({
			rootPath: repo.rootUri.fsPath,
			name: this.repoDisplayName(repo.rootUri.fsPath),
		}));
	}

	getWorkspaceRepositoriesMeta(): WorkspaceRepoMeta[] {
		this.ensureActiveRepository();
		return this.listWorkspaceRepositories().map((repo) => {
			const root = repo.rootUri.fsPath;
			const head = repo.state.HEAD;
			return {
				rootPath: root,
				name: this.repoDisplayName(root),
				branch: head?.name,
				detached: !head?.name,
				commit: head?.commit,
				upstream: head?.upstream ? `${head.upstream.remote}/${head.upstream.name}` : undefined,
				ahead: head?.ahead ?? 0,
				behind: head?.behind ?? 0,
				conflictCount: repo.state.mergeChanges.length,
				isActive: !!this.activeRepoRoot && pathsEqual(root, this.activeRepoRoot),
			};
		});
	}

	async refreshRepositoriesNow(repoRoots?: string[]): Promise<void> {
		let repositories = this.listWorkspaceRepositories();
		if (repoRoots?.length) {
			const wanted = new Set(repoRoots.map((root) => root.replace(/\\/g, '/').toLowerCase()));
			repositories = repositories.filter((repo) =>
				wanted.has(repo.rootUri.fsPath.replace(/\\/g, '/').toLowerCase())
			);
		}
		for (const repo of repositories) {
			await this.statusRepository(repo);
		}
		this._onDidChange.fire();
	}

	getGitExecutable(): string {
		return this.gitExecutable;
	}

	toGitUriForRef(fsPath: string, ref: string): vscode.Uri | undefined {
		return this.api?.toGitUri(vscode.Uri.file(fsPath), ref);
	}

	async execGitCommand(
		cwd: string,
		args: string[],
		env?: NodeJS.ProcessEnv
	): Promise<{ stdout: string; stderr: string }> {
		const runArgs = this.withSessionProxyArgs(args);
		const command = formatGitShellCommand(runArgs);
		logGitStart(cwd, command);
		const started = Date.now();
		try {
			const result = await execFile(this.gitExecutable, runArgs, {
				cwd,
				maxBuffer: 10 * 1024 * 1024,
				env: env ? { ...process.env, ...env } : process.env,
			});
			const stdout = bufferToString(result.stdout);
			const stderr = bufferToString(result.stderr);
			const output = combineGitOutput(stdout, stderr);
			logGitOk(Date.now() - started, output);
			return { stdout, stderr };
		} catch (err) {
			const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
			const stderr = bufferToString(e.stderr).trim();
			const stdout = bufferToString(e.stdout).trim();
			const output = combineGitOutput(stdout, stderr);
			logGitFail(err, Date.now() - started, output);
			const gitMessage = stderr || stdout || e.message || String(err);
			throw new Error(gitMessage);
		}
	}

	async execGitCommandWithRetry(
		cwd: string,
		args: string[],
		env?: NodeJS.ProcessEnv
	): Promise<{ stdout: string; stderr: string }> {
		const maxAttempts = 6;
		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			try {
				return await this.execGitCommand(cwd, args, env);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (!isIndexLockError(message) || attempt === maxAttempts) {
					throw err;
				}
				await sleep(40 * attempt);
			}
		}
		throw new Error('Git command failed after index.lock retries.');
	}

	/**
	 * Repositories that belong to the current workspace folders.
	 * vscode.git also opens linked worktrees outside the workspace (e.g. Cursor
	 * agent checkouts under ~/.cursor/worktrees) — hide those from the Commit UI.
	 */
	private listWorkspaceRepositories(): Repository[] {
		if (!this.api) {
			return [];
		}
		return this.api.repositories.filter((repo) =>
			this.isRepoInWorkspaceFolders(repo.rootUri.fsPath)
		);
	}

	/** True when repo root is a workspace folder or nested under one. */
	private isRepoInWorkspaceFolders(root: string): boolean {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders?.length) {
			return true;
		}
		return folders.some((folder) => isPathInsideRoot(root, folder.uri.fsPath));
	}

	async pullAllRepositories(
		onProgress?: (repository: string, index: number, total: number) => void,
		repoRoots?: string[],
		options?: { mode?: SyncMode; autoStash?: boolean }
	): Promise<PullAllResult> {
		if (!this.api) {
			throw new Error('VS Code Git extension is not available.');
		}

		let repositories = this.listWorkspaceRepositories();
		if (repoRoots?.length) {
			const wanted = new Set(repoRoots.map((root) => root.replace(/\\/g, '/').toLowerCase()));
			repositories = repositories.filter((repo) =>
				wanted.has(repo.rootUri.fsPath.replace(/\\/g, '/').toLowerCase())
			);
		}
		if (!repositories.length) {
			throw new Error(
				repoRoots?.length
					? 'No selected Git repositories to update.'
					: 'Current workspace does not contain a Git repository.'
			);
		}

		const mode: SyncMode = options?.mode ?? 'merge';
		const autoStash = !!options?.autoStash;
		const result: PullAllResult = { succeeded: [], failed: [] };
		for (const [index, repo] of repositories.entries()) {
			const root = repo.rootUri.fsPath;
			const name = this.repoDisplayName(root);
			onProgress?.(name, index + 1, repositories.length);
			let stashed = false;
			try {
				if (autoStash) {
					const stashRes = await this.execGitCommandWithRetry(root, [
						'stash',
						'push',
						'-u',
						'-m',
						'PinkHunkGit Auto-stash before Update',
					]);
					stashed = !/No local changes to save/i.test(`${stashRes.stdout}\n${stashRes.stderr}`);
				}

				if (mode === 'rebase') {
					await this.runGitApi(repo, 'pull --rebase', '', () =>
						this.execGit(root, ['pull', '--rebase'])
					);
				} else if (options?.mode === 'merge') {
					await this.runGitApi(repo, 'pull --no-rebase', '', () =>
						this.execGit(root, ['pull', '--no-rebase'])
					);
				} else {
					await this.runGitApi(repo, 'pull', '', () => repo.pull());
				}

				if (stashed) {
					stashed = false;
					await this.execGitCommandWithRetry(root, ['stash', 'pop']);
				}

				await this.runGitApi(repo, 'status', '', () => repo.status().catch(() => undefined));
				result.succeeded.push(name);
			} catch (err) {
				if (stashed) {
					await this.execGitCommandWithRetry(root, ['stash', 'pop']).catch(() => undefined);
				}
				await this.runGitApi(repo, 'status', '', () => repo.status().catch(() => undefined));
				result.failed.push({ repository: name, error: formatGitError(err) });
			}
		}

		this.bindRepositoryEvents();
		this._onDidChange.fire();
		return result;
	}

	/** Call before opening Commit so we keep the repo for the file being edited. */
	rememberEditorContext(): void {
		const uri = vscode.window.activeTextEditor?.document.uri;
		if (uri?.scheme === 'file') {
			this.contextUri = uri;
			this.rememberFileUri(uri);
			const repo = this.api?.getRepository(uri);
			if (repo) {
				this.setActiveRepository(repo.rootUri.fsPath);
			}
		}
	}

	setActiveRepository(root: string): void {
		const repo = this.listWorkspaceRepositories().find((r) => pathsEqual(r.rootUri.fsPath, root));
		if (!repo) {
			throw new Error('Repository not found in workspace.');
		}
		this.activeRepoRoot = repo.rootUri.fsPath;
		this.pinnedRepoRoot = repo.rootUri.fsPath;
	}

	getActiveRepository(): Repository | undefined {
		this.ensureActiveRepository();
		if (!this.activeRepoRoot) {
			return undefined;
		}
		return this.listWorkspaceRepositories().find((r) =>
			pathsEqual(r.rootUri.fsPath, this.activeRepoRoot!)
		);
	}

	/** True until `init()` reaches API-ready (success path) or fails. */
	isInitPending(): boolean {
		return this.initState === 'pending';
	}

	/** True while background repository discovery is still running. */
	isDiscovering(): boolean {
		return this.discovering;
	}

	getWorkspaceSnapshot(): WorkspaceSnapshot {
		const emptyActive: RepoSnapshot = {
			ok: false,
			rootPath: '',
			name: '',
			staged: [],
			unstaged: [],
			unversioned: [],
			ignored: [],
		};

		// Keep showing Loading while vscode.git is still activating.
		// After API ready we paint from whatever repositories are already open;
		// remaining roots stream in via onDidOpenRepository.
		if (this.initState === 'pending') {
			return {
				ok: false,
				loading: true,
				hint: 'Loading Git...',
				repositories: [],
				active: emptyActive,
			};
		}

		if (!this.api) {
			return {
				ok: false,
				error: this.initError || 'VS Code Git extension is not available.',
				repositories: [],
				active: emptyActive,
			};
		}

		const repos = this.listWorkspaceRepositories();
		if (!repos.length) {
			// Still hunting for roots — avoid flashing "not a Git repository".
			if (this.discovering) {
				return {
					ok: false,
					loading: true,
					hint: 'Loading Git...',
					repositories: [],
					active: emptyActive,
				};
			}
			// vscode.git may still hold external linked worktrees; treat as empty workspace.
			if (this.api.repositories.length > 0) {
				return {
					ok: false,
					error: 'No Git repository inside the current workspace folders.',
					repositories: [],
					active: emptyActive,
				};
			}
			return {
				ok: false,
				error: 'Current folder is not a Git repository.',
				repositories: [],
				active: emptyActive,
			};
		}

		this.ensureActiveRepository();
		const activeRepo = this.getActiveRepository();
		if (!activeRepo) {
			return {
				ok: false,
				error: 'No Git repository selected.',
				repositories: [],
				active: emptyActive,
			};
		}

		const repositories = repos.map((repo) => this.buildSnapshotForRepo(repo));
		const active =
			repositories.find((r) => pathsEqual(r.rootPath, activeRepo.rootUri.fsPath)) ??
			this.buildSnapshotForRepo(activeRepo);

		return {
			ok: true,
			activeRepoRoot: active.rootPath,
			repositories,
			active,
		};
	}

	/** @deprecated use getWorkspaceSnapshot */
	getSnapshot(): RepoSnapshot {
		return this.getWorkspaceSnapshot().active;
	}

	private ensureActiveRepository(): void {
		const repos = this.listWorkspaceRepositories();
		if (!repos.length) {
			return;
		}

		if (this.pinnedRepoRoot) {
			const pinned = repos.find((r) => pathsEqual(r.rootUri.fsPath, this.pinnedRepoRoot!));
			if (pinned) {
				this.activeRepoRoot = pinned.rootUri.fsPath;
				return;
			}
			this.pinnedRepoRoot = undefined;
		}

		const fromEditor = this.repoForUri(vscode.window.activeTextEditor?.document.uri);
		if (fromEditor && this.isRepoInWorkspaceFolders(fromEditor.rootUri.fsPath)) {
			this.activeRepoRoot = fromEditor.rootUri.fsPath;
			return;
		}

		const current = this.activeRepoRoot
			? repos.find((r) => pathsEqual(r.rootUri.fsPath, this.activeRepoRoot!))
			: undefined;
		if (current) {
			return;
		}

		const resolved = this.resolveRepositoryFromContext();
		if (resolved) {
			this.activeRepoRoot = resolved.rootUri.fsPath;
		}
	}

	private resolveRepositoryFromContext(): Repository | undefined {
		if (!this.api) {
			return undefined;
		}

		const candidates = [
			vscode.window.activeTextEditor?.document.uri,
			this.lastKnownFileUri,
			this.contextUri,
		];
		for (const uri of candidates) {
			const repo = this.repoForUri(uri);
			if (repo && this.isRepoInWorkspaceFolders(repo.rootUri.fsPath)) {
				return repo;
			}
		}

		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const repo = this.api.getRepository(folder.uri);
			if (repo && this.isRepoInWorkspaceFolders(repo.rootUri.fsPath)) {
				return repo;
			}
		}

		return this.listWorkspaceRepositories()[0];
	}

	private buildSnapshotForRepo(repo: Repository): RepoSnapshot {
		const root = repo.rootUri.fsPath;
		const head = repo.state.HEAD;
		const remotes = repo.state.remotes.map((r) => r.name);
		const staged = repo.state.indexChanges.map((c) => this.toChangeItem(c, root, true));

		const untrackedFromGit = [
			...(repo.state.untrackedChanges ?? []),
			...repo.state.workingTreeChanges.filter((c) => c.status === Status.UNTRACKED),
		];
		let unversioned = dedupeByPath(
			untrackedFromGit.map((c) => this.toChangeItem(c, root, false))
		);

		const trackedWorking = repo.state.workingTreeChanges.filter(
			(c) => c.status !== Status.UNTRACKED
		);
		// Keep WT entries even when the same path is already staged (MM). Hiding them made the
		// panel look "clean/staged" while disk still differed — Commit then missed later edits.
		const unstaged = dedupeByPath(
			[...trackedWorking, ...repo.state.mergeChanges].map((c) => this.toChangeItem(c, root, false))
		);

		const { staged: stagedVisible, unstaged: unstagedVisible } = this.omitPhantomAddedFiles(
			staged,
			unstaged
		);

		const knownPaths = new Set(
			[...stagedVisible, ...unstagedVisible, ...unversioned].map((item) => item.path.toLowerCase())
		);
		const untrackedPaths = new Set(
			untrackedFromGit.map((c) =>
				path.relative(root, c.uri.fsPath).replace(/\\/g, '/').toLowerCase()
			)
		);
		const dirtyItems = this.collectDirtyDocuments(root, knownPaths, untrackedPaths);
		const dirtyUnstaged = dirtyItems.filter((item) => item.status !== '?');
		const dirtyUnversioned = dirtyItems.filter((item) => item.status === '?');
		unversioned = dedupeByPath([...unversioned, ...dirtyUnversioned]);

		const allUnstaged = [...unstagedVisible, ...dirtyUnstaged];

		let hint: string | undefined;
		if (dirtyItems.some((item) => item.unsaved)) {
			hint = 'Unsaved edits (tab dot) are listed; save files before commit.';
		}

		const conflictFiles = this.getConflictItems(repo);
		const syncMode = this.detectSyncMode(repo);

		return {
			ok: true,
			hint,
			rootPath: root,
			name: this.repoDisplayName(root),
			branch: head?.name,
			ahead: head?.ahead,
			behind: head?.behind,
			upstream: head?.upstream ? `${head.upstream.remote}/${head.upstream.name}` : undefined,
			remotes,
			staged: stagedVisible,
			unstaged: allUnstaged,
			unversioned,
			ignored: this.ignoredByRoot.get(root) ?? [],
			conflictFiles,
			syncMode,
		};
	}

	/**
	 * New-to-index files that were deleted before ever reaching HEAD (`git add` then
	 * delete) are a no-op vs HEAD. Hide them immediately; `dropPhantomIndexAdds`
	 * unstages them so a later commit cannot pick up the leftover index blob.
	 */
	private omitPhantomAddedFiles(
		staged: ChangeItem[],
		unstaged: ChangeItem[]
	): { staged: ChangeItem[]; unstaged: ChangeItem[] } {
		const phantom = new Set<string>();
		for (const item of staged) {
			if (item.status === 'A' && !existsSync(item.fsPath)) {
				phantom.add(normalizePathKey(item.path));
			}
		}
		for (const item of unstaged) {
			if (item.status !== 'D') {
				continue;
			}
			const added = staged.some(
				(s) => s.status === 'A' && pathsEqual(s.path, item.path)
			);
			if (added && !existsSync(item.fsPath)) {
				phantom.add(normalizePathKey(item.path));
			}
		}
		if (!phantom.size) {
			return { staged, unstaged };
		}
		return {
			staged: staged.filter((item) => !phantom.has(normalizePathKey(item.path))),
			unstaged: unstaged.filter((item) => !phantom.has(normalizePathKey(item.path))),
		};
	}

	/**
	 * Unstage INDEX_ADDED / intent-to-add paths whose working tree file is gone.
	 * @returns true when the index was changed and status should run again.
	 */
	private async dropPhantomIndexAdds(repo: Repository): Promise<boolean> {
		const phantoms: string[] = [];
		for (const change of repo.state.indexChanges) {
			if (change.status !== Status.INDEX_ADDED && change.status !== Status.INTENT_TO_ADD) {
				continue;
			}
			if (await fileExists(change.uri.fsPath)) {
				continue;
			}
			phantoms.push(change.uri.fsPath);
		}
		if (!phantoms.length) {
			return false;
		}
		try {
			await this.runGitApi(repo, 'revert (drop phantom add)', this.formatPaths(phantoms), () =>
				repo.revert(phantoms)
			);
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logExtension(`dropPhantomIndexAdds failed: ${message}`);
			return false;
		}
	}

	/** Refresh ignored-file cache (traditional mode: dirs as single entries). */
	async refreshIgnoredFiles(repoRoots?: string[]): Promise<void> {
		const workspaceRepos = this.listWorkspaceRepositories();
		if (!workspaceRepos.length) {
			this.ignoredByRoot.clear();
			return;
		}
		const repos = repoRoots?.length
			? workspaceRepos.filter((repo) =>
					repoRoots.some((root) => pathsEqual(repo.rootUri.fsPath, root))
				)
			: workspaceRepos;
		if (!repos.length) {
			return;
		}

		const isFull = !repoRoots?.length;
		if (isFull && this.ignoredRefreshInFlight) {
			await this.ignoredRefreshInFlight;
			return;
		}
		if (!isFull && this.ignoredRefreshInFlight) {
			// A full scan already covers these roots.
			await this.ignoredRefreshInFlight;
			return;
		}

		const task = (async () => {
			await Promise.all(
				repos.map(async (repo) => {
					const root = repo.rootUri.fsPath;
					try {
						const items = await this.listIgnoredFiles(root);
						this.ignoredByRoot.set(root, items);
					} catch {
						if (!this.ignoredByRoot.has(root)) {
							this.ignoredByRoot.set(root, []);
						}
					}
				})
			);
			if (isFull) {
				const liveRoots = repos.map((r) => r.rootUri.fsPath);
				for (const key of [...this.ignoredByRoot.keys()]) {
					if (!liveRoots.some((root) => pathsEqual(root, key))) {
						this.ignoredByRoot.delete(key);
					}
				}
			}
		})();

		if (isFull) {
			this.ignoredRefreshInFlight = task;
		}
		try {
			await task;
		} finally {
			if (isFull && this.ignoredRefreshInFlight === task) {
				this.ignoredRefreshInFlight = undefined;
			}
		}
	}

	private async listIgnoredFiles(root: string): Promise<ChangeItem[]> {
		// Do NOT pass -uno: Git treats it as hiding ignored entries too.
		// traditional mode lists ignored dirs as a single `!! path/` line.
		const raw = await this.queryGit(root, [
			'status',
			'--porcelain=v1',
			'--ignored=traditional',
		]);
		if (!raw) {
			return [];
		}
		const items: ChangeItem[] = [];
		const seen = new Set<string>();
		for (const line of raw.split(/\r?\n/)) {
			if (!line.startsWith('!! ')) {
				continue;
			}
			let rel = unescapeGitPath(line.slice(3));
			rel = rel.replace(/\\/g, '/');
			const directory = rel.endsWith('/');
			if (directory) {
				rel = rel.replace(/\/+$/, '');
			}
			if (!rel) {
				continue;
			}
			const key = rel.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			items.push({
				path: rel,
				fsPath: path.join(root, ...rel.split('/')),
				status: 'I',
				staged: false,
				directory,
			});
		}
		return items.sort((a, b) => a.path.localeCompare(b.path));
	}

	private repoDisplayName(root: string): string {
		const folder = vscode.workspace.workspaceFolders?.find((f) =>
			pathsEqual(f.uri.fsPath, root)
		);
		if (folder) {
			return folder.name;
		}
		return path.basename(root);
	}

	private countChanges(repo: Repository): number {
		return (
			repo.state.indexChanges.length +
			repo.state.workingTreeChanges.length +
			repo.state.mergeChanges.length +
			(repo.state.untrackedChanges?.length ?? 0)
		);
	}

	/**
	 * Full status refresh for all repositories (manual refresh / after git ops).
	 * Ignored scan is included by default; pass `{ ignored: false }` for a faster first paint
	 * (call `refreshIgnoredFiles` afterwards when ignored entries are needed).
	 *
	 * Pass `{ discover: false }` to skip waiting on background root discovery (first paint).
	 */
	async refresh(options?: { ignored?: boolean; discover?: boolean }): Promise<void> {
		if (this.refreshSuspended > 0) {
			return;
		}
		if (options?.discover !== false) {
			await this.ensureWorkspaceRepositoriesDiscovered();
		}
		this.pendingStatusAll = true;
		if (options?.ignored !== false) {
			this.pendingIgnoredAll = true;
		}
		this.pendingStatusRoots.clear();
		this.pendingIgnoredRoots.clear();
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		await this.flushRefresh();
	}

	/**
	 * Debounced incremental refresh for a single changed file's repository.
	 * Always silent — the Commit panel keeps showing current names/counts/branches.
	 */
	scheduleRefresh(uri?: vscode.Uri, options?: { ignored?: boolean }): void {
		if (this.refreshSuspended > 0) {
			return;
		}

		if (!uri) {
			this.pendingStatusAll = true;
			if (options?.ignored) {
				this.pendingIgnoredAll = true;
			}
		} else {
			const needsIgnored = options?.ignored || pathNeedsIgnoredRefresh(uri.fsPath);
			const gitInternal = isGitInternalPath(uri.fsPath);
			const gitMetadata = gitInternal && isGitStatusMetadataPath(uri.fsPath);
			// Skip .git noise (objects, *.lock, logs) but keep HEAD/index/refs — external commits.
			if (gitInternal && !needsIgnored && !gitMetadata) {
				return;
			}
			const repo = this.resolveRepoForUri(uri);
			if (!repo) {
				return;
			}
			const root = repo.rootUri.fsPath;
			if (!gitInternal || gitMetadata) {
				this.pendingStatusRoots.add(root);
			}
			if (needsIgnored) {
				this.pendingIgnoredRoots.add(root);
			}
			if (
				!this.pendingStatusAll &&
				!this.pendingStatusRoots.size &&
				!this.pendingIgnoredAll &&
				!this.pendingIgnoredRoots.size
			) {
				return;
			}
		}

		this.armRefreshTimer();
	}

	/**
	 * Debounced status for specific repo roots only (no full-workspace status).
	 * Used after we openRepository ourselves — those roots need a UI catch-up without
	 * re-statusing every other repo vscode.git already loaded.
	 */
	scheduleRootsStatus(roots: string[]): void {
		if (this.refreshSuspended > 0 || !roots.length) {
			return;
		}
		for (const root of roots) {
			if (root.trim()) {
				this.pendingStatusRoots.add(root);
			}
		}
		if (!this.pendingStatusAll && !this.pendingStatusRoots.size) {
			return;
		}
		this.armRefreshTimer();
	}

	/** Debounced status for the focused repository only (panel soft reopen). */
	scheduleActiveRepoStatus(): void {
		const active = this.getActiveRepository();
		if (!active) {
			return;
		}
		this.scheduleRootsStatus([active.rootUri.fsPath]);
	}

	private armRefreshTimer(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.flushRefresh();
		}, 250);
	}

	/** Cheap UI update from dirty docs / active editor — no git process. */
	scheduleSnapshot(): void {
		if (this.refreshSuspended > 0) {
			this.changePendingWhileSuspended = true;
			return;
		}
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = undefined;
			this._onDidChange.fire();
		}, 50);
	}

	private async flushRefresh(): Promise<void> {
		if (this.refreshSuspended > 0) {
			return;
		}
		if (this.refreshInFlight) {
			this.refreshQueued = true;
			return;
		}

		const statusAll = this.pendingStatusAll;
		const statusRoots = [...this.pendingStatusRoots];
		const ignoredAll = this.pendingIgnoredAll;
		const ignoredRoots = [...this.pendingIgnoredRoots];
		this.pendingStatusAll = false;
		this.pendingStatusRoots.clear();
		this.pendingIgnoredAll = false;
		this.pendingIgnoredRoots.clear();

		const run = (async () => {
			const workspaceRepos = this.listWorkspaceRepositories();
			if (!workspaceRepos.length) {
				this.bindRepositoryEvents();
				this.ignoredByRoot.clear();
				this._onDidChange.fire();
				return;
			}

			const repos = statusAll
				? workspaceRepos
				: workspaceRepos.filter((repo) =>
						statusRoots.some((root) => pathsEqual(repo.rootUri.fsPath, root))
					);

			// Note: do NOT call the built-in 'git.refresh' command here. Without a repository
			// argument it opens a "Choose a repository" quick pick in multi-repo workspaces.
			if (repos.length) {
				await Promise.all(repos.map((repo) => this.statusRepository(repo)));
				const dropped = await Promise.all(repos.map((repo) => this.dropPhantomIndexAdds(repo)));
				const again = repos.filter((_, i) => dropped[i]);
				if (again.length) {
					await Promise.all(again.map((repo) => this.statusRepository(repo)));
				}
			}

			if (ignoredAll) {
				await this.refreshIgnoredFiles();
			} else if (ignoredRoots.length) {
				await this.refreshIgnoredFiles(ignoredRoots);
			}

			this.bindRepositoryEvents();
			this._onDidChange.fire();
		})();

		this.refreshInFlight = run;
		try {
			await run;
		} finally {
			if (this.refreshInFlight === run) {
				this.refreshInFlight = undefined;
			}
			if (this.refreshQueued) {
				this.refreshQueued = false;
				void this.flushRefresh();
			}
		}
	}

	async stage(fsPath: string, options?: { force?: boolean }): Promise<void> {
		await this.stageMany([fsPath], options);
	}

	/**
	 * Stage many paths in as few git writes as possible (group by repo, chunk args).
	 * Avoids per-file add+status races that produce index.lock errors on large modules.
	 */
	async stageMany(fsPaths: string[], options?: { force?: boolean }): Promise<void> {
		if (!fsPaths.length) {
			return;
		}

		for (const fsPath of fsPaths) {
			await this.ensureSaved(fsPath);
		}

		const byRepo = new Map<Repository, string[]>();
		for (const fsPath of fsPaths) {
			const repo = this.requireRepoForFsPath(fsPath);
			const list = byRepo.get(repo);
			if (list) {
				list.push(fsPath);
			} else {
				byRepo.set(repo, [fsPath]);
			}
		}

		const errors: string[] = [];
		for (const [repo, paths] of byRepo) {
			const root = repo.rootUri.fsPath;
			try {
				// Always derive relatives under THIS repo — never reuse another root's paths.
				const relatives = paths.map((fsPath) => this.relativePathInsideRepo(root, fsPath));
				if (options?.force) {
					await this.stageRelativePathsInRepo(root, relatives, true);
					await this.runGitApi(repo, 'status', '', () => repo.status().catch(() => undefined));
					continue;
				}
				await this.runGitApi(repo, 'add', this.formatPaths(paths), () => repo.add(paths));
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				errors.push(this.formatRepoError(this.repoDisplayName(root), detail));
			}
		}
		if (errors.length) {
			throw new Error(errors.join('\n'));
		}
	}

	async unstage(fsPath: string): Promise<void> {
		const repo = this.requireRepoForFsPath(fsPath);
		await this.runGitApi(repo, 'revert (unstage)', this.formatPaths([fsPath]), () =>
			repo.revert([fsPath])
		);
	}

	/**
	 * Apply Commit-panel checkboxes to the Git index (IDEA-style: WYSIWYG).
	 * Always re-adds checked paths from disk so a stale index (e.g. after Generate Message
	 * or mid-flight file writes) cannot leave working-tree edits out of the next commit.
	 * Each repository is staged independently — relative paths never cross repo roots.
	 */
	async applyCommitSelection(
		checked: Array<{ repoRoot: string; path: string }>,
		options?: {
			force?: boolean;
			forcePaths?: Array<{ repoRoot: string; path: string }>;
			/** When set, only these roots are staged/unstaged (other repos are left alone). */
			restrictToRoots?: string[];
		}
	): Promise<void> {
		const workspace = this.getWorkspaceSnapshot();
		if (!workspace.ok) {
			throw new Error(workspace.error ?? 'Repository unavailable');
		}

		const restrict = options?.restrictToRoots;
		const knownRoots = workspace.repositories
			.filter((r) => r.ok)
			.map((r) => r.rootPath);
		const orphan = checked.find((entry) => {
			if (restrict && !restrict.some((root) => pathsEqual(entry.repoRoot, root))) {
				return false;
			}
			return !knownRoots.some((root) => pathsEqual(entry.repoRoot, root));
		});
		if (orphan) {
			throw new Error(
				`Selected file is not in an open Git repository: ${orphan.path} (${orphan.repoRoot})`
			);
		}

		const forceAll = !!options?.force;
		const forceKeys = new Set(
			(options?.forcePaths ?? []).map(
				(entry) =>
					`${normalizePathKey(entry.repoRoot)}|${normalizePathKey(entry.path.replace(/\\/g, '/'))}`
			)
		);
		const rootsTouched = new Set<string>();
		const errors: string[] = [];

		for (const snap of workspace.repositories) {
			if (!snap.ok) {
				continue;
			}
			if (restrict && !restrict.some((root) => pathsEqual(root, snap.rootPath))) {
				continue;
			}

			const checkedEntries = checked.filter((entry) =>
				pathsEqual(entry.repoRoot, snap.rootPath)
			);
			const checkedSet = new Set(
				checkedEntries.map((entry) => normalizePathKey(entry.path.replace(/\\/g, '/')))
			);
			const repo = this.requireRepoByRoot(snap.rootPath);
			const relativeToStage: string[] = [];
			const forceRelatives: string[] = [];
			const normalRelatives: string[] = [];
			const toUnstage: string[] = [];
			const seenStage = new Set<string>();

			try {
				for (const entry of checkedEntries) {
					const rel = this.normalizeRepoRelativePath(snap.rootPath, entry.path);
					const key = normalizePathKey(rel);
					if (seenStage.has(key)) {
						continue;
					}
					seenStage.add(key);
					relativeToStage.push(rel);
					const forceThis =
						forceAll ||
						forceKeys.has(`${normalizePathKey(snap.rootPath)}|${key}`);
					if (forceThis) {
						forceRelatives.push(rel);
					} else {
						normalRelatives.push(rel);
					}
				}
				for (const item of snap.staged) {
					const key = normalizePathKey(item.path);
					if (checkedSet.has(key)) {
						continue;
					}
					toUnstage.push(item.fsPath);
				}

				if (relativeToStage.length) {
					for (const rel of relativeToStage) {
						await this.ensureSaved(path.join(snap.rootPath, ...rel.split('/')));
					}
					// Prefer `git add --` with relative paths: vscode `repo.add` has dropped
					// some paths in multi-root / binary refresh races, which breaks WYSIWYG.
					// Only force-add unversioned/ignored paths for THIS repo.
					if (normalRelatives.length) {
						await this.stageRelativePathsInRepo(snap.rootPath, normalRelatives, false);
					}
					if (forceRelatives.length) {
						await this.stageRelativePathsInRepo(snap.rootPath, forceRelatives, true);
					}
					rootsTouched.add(snap.rootPath);
				}
				if (toUnstage.length) {
					await this.runGitApi(repo, 'revert (unstage)', this.formatPaths(toUnstage), () =>
						repo.revert(toUnstage)
					);
					rootsTouched.add(snap.rootPath);
				}
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				errors.push(this.formatRepoError(snap.name, detail));
			}
		}

		if (errors.length) {
			throw new Error(errors.join('\n'));
		}

		if (!rootsTouched.size) {
			return;
		}

		await Promise.all(
			[...rootsTouched].map(async (root) => {
				const repo = this.requireRepoByRoot(root);
				await this.runGitApi(repo, 'status', '', () => repo.status().catch(() => undefined));
			})
		);

		const stillDirty = await this.findCheckedPathsStillUnstaged(checked);
		if (!stillDirty.length) {
			return;
		}

		// One retry covers index.lock / watcher races right after external writes (icons, etc.).
		for (const group of this.groupSelectedPathsByRepo(stillDirty)) {
			const root = group.repo.rootUri.fsPath;
			const normalRelatives: string[] = [];
			const forceRelatives: string[] = [];
			for (const raw of group.relativePaths) {
				const rel = this.normalizeRepoRelativePath(root, raw);
				await this.ensureSaved(path.join(root, ...rel.split('/')));
				const forceThis =
					forceAll ||
					forceKeys.has(`${normalizePathKey(root)}|${normalizePathKey(rel)}`);
				if (forceThis) {
					forceRelatives.push(rel);
				} else {
					normalRelatives.push(rel);
				}
			}
			try {
				if (normalRelatives.length) {
					await this.stageRelativePathsInRepo(root, normalRelatives, false);
				}
				if (forceRelatives.length) {
					await this.stageRelativePathsInRepo(root, forceRelatives, true);
				}
				await this.runGitApi(group.repo, 'status', '', () =>
					group.repo.status().catch(() => undefined)
				);
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				errors.push(this.formatRepoError(this.repoDisplayName(root), detail));
			}
		}
		if (errors.length) {
			throw new Error(errors.join('\n'));
		}

		const stillDirtyAfterRetry = await this.findCheckedPathsStillUnstaged(checked);
		if (stillDirtyAfterRetry.length) {
			const sample = stillDirtyAfterRetry
				.slice(0, 8)
				.map((e) => `${path.basename(e.repoRoot)}:${e.path}`)
				.join(', ');
			const more =
				stillDirtyAfterRetry.length > 8 ? ` (+${stillDirtyAfterRetry.length - 8} more)` : '';
			throw new Error(
				`Checked files were not fully staged (working tree still differs from index): ${sample}${more}. Retry Commit.`
			);
		}
	}

	/**
	 * Stage checkbox selection, then commit. Always re-applies selection immediately before
	 * commit so Fast Push / Generate Message cannot leave a stale index.
	 */
	async commitSelection(
		message: string,
		checkedChanges: Array<{ repoRoot: string; path: string }>,
		unversionedPaths?: Array<{ repoRoot: string; path: string }>,
		options?: { amend?: boolean }
	): Promise<CommitRepoResult[]> {
		const amend = !!options?.amend;
		const all = [...checkedChanges, ...(unversionedPaths ?? [])];
		if (!all.length && !amend) {
			throw new Error('No files selected for commit.');
		}
		const trimmed = message.trim();
		if (!trimmed) {
			throw new Error('Commit message cannot be empty.');
		}

		// When amending with no checked files, target active repo (or first workspace repo).
		const grouped = all.length
			? this.groupSelectedPathsByRepo(all)
			: (() => {
					const active = this.getActiveRepository() ?? this.listWorkspaceRepositories()[0];
					return active ? [{ repo: active, relativePaths: [] as string[] }] : [];
				})();
		if (!grouped.length) {
			throw new Error('No Git repository found to amend.');
		}
		const committed: CommitRepoResult[] = [];
		const errors: string[] = [];
		const perRepoMessage = parseMultiRepoCommitMessage(trimmed);

		for (const group of grouped) {
			const root = group.repo.rootUri.fsPath;
			const name = this.repoDisplayName(root);
			const entries = all.filter((entry) => pathsEqual(entry.repoRoot, root));
			const forcePaths = (unversionedPaths ?? []).filter((entry) =>
				pathsEqual(entry.repoRoot, root)
			);
			try {
				if (entries.length) {
					await this.applyCommitSelection(entries, {
						forcePaths,
						restrictToRoots: [root],
					});
				}
				const repoMessage = (perRepoMessage.get(normalizePathKey(root)) || trimmed).trim();
				await this.commitOneRepo(group.repo, name, repoMessage, { amend });
				committed.push({
					name,
					rootPath: root,
					branch: group.repo.state.HEAD?.name,
				});
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				errors.push(this.formatRepoError(name, detail));
			}
		}

		if (!committed.length) {
			throw new Error(errors.join('\n') || 'No files selected for commit.');
		}
		if (errors.length) {
			throw new Error(
				`Committed ${committed.map((c) => c.name).join(', ')}. Failed:\n${errors.join('\n')}`
			);
		}
		return committed;
	}

	async getLastCommitMessage(repoRoot?: string): Promise<string> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.getActiveRepository();
		if (!repo) {
			return '';
		}
		try {
			const { stdout } = await this.execGitCommand(repo.rootUri.fsPath, [
				'log',
				'-1',
				'--format=%B',
			]);
			return stdout.trim();
		} catch {
			return '';
		}
	}

	async addPathsToGitignore(repoRoot: string, relativePaths: string[]): Promise<number> {
		const normalized = relativePaths
			.map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').trim())
			.filter(Boolean);
		if (!normalized.length) {
			return 0;
		}
		const gitignorePath = path.join(repoRoot, '.gitignore');
		let existing = '';
		try {
			existing = await fs.readFile(gitignorePath, 'utf8');
		} catch {
			existing = '';
		}
		const existingLines = new Set(
			existing
				.split(/\r?\n/)
				.map((l) => l.trim().replace(/\\/g, '/'))
				.filter(Boolean)
		);
		const toAdd = normalized.filter((p) => !existingLines.has(p) && !existingLines.has(`/${p}`));
		if (!toAdd.length) {
			return 0;
		}
		const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
		await fs.writeFile(gitignorePath, `${existing}${prefix}${toAdd.join('\n')}\n`, 'utf8');
		await this.refreshRepositoriesNow([repoRoot]);
		return toAdd.length;
	}

	/** Checked paths whose working tree still differs from the index (add did not stick). */
	private async findCheckedPathsStillUnstaged(
		checked: Array<{ repoRoot: string; path: string }>
	): Promise<Array<{ repoRoot: string; path: string }>> {
		const dirty: Array<{ repoRoot: string; path: string }> = [];
		const grouped = this.groupSelectedPathsByRepo(checked);
		for (const group of grouped) {
			const root = group.repo.rootUri.fsPath;
			for (const args of chunkGitArgs(['status', '--porcelain=v1', '--'], group.relativePaths)) {
				const raw = await this.queryGit(root, args);
				if (!raw) {
					continue;
				}
				for (const line of raw.split(/\r?\n/)) {
					if (line.length < 4) {
						continue;
					}
					const wt = line.charAt(1);
					if (wt === ' ' || wt === '!') {
						continue;
					}
					let rel = unescapeGitPath(line.slice(3));
					if (rel.includes(' -> ')) {
						rel = rel.split(' -> ').pop() || rel;
					}
					rel = rel.replace(/\\/g, '/').replace(/\/+$/, '');
					if (!rel) {
						continue;
					}
					dirty.push({ repoRoot: root, path: rel });
				}
			}
		}
		return dirty;
	}

	/**
	 * Recent commit history for the Commit Log panel (follows selected repository).
	 */
	async getCommitLog(
		repoRoot?: string,
		limit = 40
	): Promise<{
		repoRoot: string;
		repoName: string;
		branch?: string;
		commits: CommitLogItem[];
	}> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		const root = repo.rootUri.fsPath;
		const name = path.basename(root);
		const branch = repo.state.HEAD?.name;
		const max = Math.max(1, Math.min(limit, 100));
		try {
			// %B = full message (subject + body). %x1e separates records so body newlines are safe.
			const raw = await this.queryGit(root, [
				'log',
				'-n',
				String(max),
				'--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ad%x1f%D%x1f%B%x1e',
				'--date=short',
			]);
			return { repoRoot: root, repoName: name, branch, commits: parseCommitLog(raw) };
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Failed to load commit log: ${detail}`);
		}
	}

	/** Open the selected commit's changes (multi-diff when available, otherwise patch preview). */
	async openCommitChanges(repoRoot: string, hash: string): Promise<void> {
		const repo = this.requireRepoByRoot(repoRoot);
		const commit = hash.trim();
		if (!commit) {
			throw new Error('Commit hash is empty.');
		}

		try {
			await vscode.commands.executeCommand('git.viewCommit', repo.rootUri, commit);
			return;
		} catch {
			// Fall through to patch preview when the built-in command is unavailable.
		}

		const patch = await this.queryGit(repo.rootUri.fsPath, [
			'show',
			'--stat',
			'--patch',
			'--format=fuller',
			commit,
		]);
		const doc = await vscode.workspace.openTextDocument({
			content: patch || `(empty commit ${commit})`,
			language: 'diff',
		});
		await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
	}

	async getCommitMessageText(repoRoot: string, hash: string): Promise<string> {
		const commit = hash.trim();
		if (!commit) {
			throw new Error('Commit hash is empty.');
		}
		const message = await this.queryGit(repoRoot, ['log', '-1', '--pretty=format:%B', commit]);
		return message.replace(/\s+$/u, '');
	}

	/** Full commit details for the Push dialog (message, author, changed files). */
	async getPushCommitDetails(repoRoot: string, hash: string): Promise<PushCommitDetails> {
		const commit = hash.trim();
		if (!commit) {
			throw new Error('Commit hash is empty.');
		}
		const repo = this.requireRepoByRoot(repoRoot);
		const root = repo.rootUri.fsPath;
		const metaRaw = await this.queryGit(root, [
			'log',
			'-1',
			'--pretty=format:%H%n%h%n%an%n%ae%n%ad%n%s',
			'--date=format:%Y/%m/%d at %H:%M',
			commit,
		]);
		const lines = metaRaw.split(/\r?\n/);
		const fullHash = (lines[0] || commit).trim();
		const shortHash = (lines[1] || fullHash.slice(0, 8)).trim();
		const author = (lines[2] || '').trim();
		const email = (lines[3] || '').trim();
		const date = (lines[4] || '').trim();
		const subject = (lines[5] || '').trim();
		const messageRaw = await this.queryGit(root, ['log', '-1', '--pretty=format:%B', commit]);
		const message = (messageRaw || subject).replace(/\s+$/u, '');

		const filesRaw = await this.queryGit(root, [
			'show',
			'--name-status',
			'--format=',
			'--find-renames',
			fullHash,
		]);
		const files = parseCommitNameStatus(filesRaw);

		return {
			repoRoot: root,
			repoName: this.repoDisplayName(root),
			hash: fullHash,
			shortHash,
			subject,
			message,
			author,
			email,
			date,
			files,
		};
	}

	/** Diff a file between parent and commit (or open commit content if newly added). */
	async openCommitFileDiff(repoRoot: string, hash: string, relativePath: string): Promise<void> {
		if (!this.api) {
			throw new Error('VS Code Git extension is not available.');
		}
		const commit = hash.trim();
		const rel = relativePath.replace(/\\/g, '/');
		if (!commit || !rel) {
			throw new Error('Commit hash or path is empty.');
		}
		const repo = this.requireRepoByRoot(repoRoot);
		const fsPath = path.join(repo.rootUri.fsPath, rel);
		const fileUri = vscode.Uri.file(fsPath);
		const right = this.api.toGitUri(fileUri, commit);
		const parentRef = `${commit}^`;
		let parentHasFile = false;
		try {
			await execFile(this.gitExecutable, ['cat-file', '-e', `${parentRef}:${rel}`], {
				cwd: repo.rootUri.fsPath,
				maxBuffer: 1024 * 1024,
				env: process.env,
			});
			parentHasFile = true;
		} catch {
			parentHasFile = false;
		}

		const title = `${path.basename(rel)} (${commit.slice(0, 8)})`;
		if (parentHasFile) {
			const left = this.api.toGitUri(fileUri, parentRef);
			await vscode.commands.executeCommand('vscode.diff', left, right, title, {
				preview: true,
				preserveFocus: false,
			});
			return;
		}
		const doc = await vscode.workspace.openTextDocument(right);
		await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
	}

	/**
	 * Generate a commit message for the current selection.
	 * 1) vscode.lm when available (VS Code + Copilot)
	 * 2) Cursor/Copilot SCM command with a temporary `.cursorrules` language hint
	 * 3) Locale fallback (Chinese summary) if AI still returns the wrong language
	 * @param customPrompt Optional mandatory user instruction forced into generation.
	 */
	async generateCommitMessageWithAi(
		checkedChanges: Array<{ repoRoot: string; path: string }>,
		unversionedPaths?: Array<{ repoRoot: string; path: string }>,
		customPrompt?: string
	): Promise<string> {
		const grouped = this.groupSelectedPathsByRepo(checkedChanges, unversionedPaths);
		if (!grouped.length) {
			throw new Error('No repository found.');
		}

		const prompt = (customPrompt || '').trim();
		const generatedByRepo: Array<{ repo: Repository; message: string }> = [];
		for (const item of grouped) {
			const message = await this.generateCommitMessageForRepo(item.repo, item.relativePaths, prompt);
			generatedByRepo.push({ repo: item.repo, message });
		}

		if (generatedByRepo.length === 1) {
			const single = generatedByRepo[0];
			single.repo.inputBox.value = single.message;
			return single.message;
		}

		const merged = this.formatMultiRepoCommitMessage(generatedByRepo);
		for (const item of generatedByRepo) {
			item.repo.inputBox.value = item.message;
		}
		return merged;
	}

	private groupSelectedPathsByRepo(
		checkedChanges: Array<{ repoRoot: string; path: string }>,
		unversionedPaths?: Array<{ repoRoot: string; path: string }>
	): Array<{ repo: Repository; relativePaths: string[] }> {
		const grouped = new Map<string, { repo: Repository; relativePaths: string[] }>();
		const all = [...checkedChanges, ...(unversionedPaths ?? [])];
		for (const entry of all) {
			const repo = this.requireRepoByRoot(entry.repoRoot);
			const rel = this.normalizeRepoRelativePath(repo.rootUri.fsPath, entry.path);
			const key = normalizePathKey(repo.rootUri.fsPath);
			const existing = grouped.get(key);
			if (existing) {
				if (!existing.relativePaths.some((p) => pathsEqual(p, rel))) {
					existing.relativePaths.push(rel);
				}
				continue;
			}
			grouped.set(key, { repo, relativePaths: [rel] });
		}
		return [...grouped.values()];
	}

	private async generateCommitMessageForRepo(
		repo: Repository,
		relativePaths: string[],
		customPrompt = ''
	): Promise<string> {
		const openAiConfig = getOpenAiCompatibleConfig();
		if (openAiConfig) {
			logExtension(`AI commit: invoking OpenAI-compatible API (${openAiConfig.model})`);
			const viaApi = await generateCommitMessageWithOpenAiApi(
				openAiConfig,
				repo,
				relativePaths,
				customPrompt
			);
			return await this.ensureLocaleCommitMessage(
				repo,
				viaApi.trim(),
				relativePaths,
				customPrompt
			);
		}

		try {
			const viaLm = await generateCommitMessageWithLanguageModel(
				repo,
				relativePaths,
				customPrompt
			);
			if (viaLm?.trim()) {
				return await this.ensureLocaleCommitMessage(
					repo,
					viaLm.trim(),
					relativePaths,
					customPrompt
				);
			}
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			if (typeof vscode.lm?.selectChatModels === 'function') {
				const models = await Promise.resolve(vscode.lm.selectChatModels()).catch(() => []);
				if (models.length) {
					throw new Error(`Failed to generate commit message: ${detail}`);
				}
			}
		}

		const viaScm = await withTemporaryCommitLanguageRule(
			repo.rootUri.fsPath,
			() => this.generateCommitMessageViaScmCommand(repo, customPrompt),
			customPrompt
		);
		return await this.ensureLocaleCommitMessage(
			repo,
			viaScm.trim(),
			relativePaths,
			customPrompt
		);
	}

	private formatMultiRepoCommitMessage(items: Array<{ repo: Repository; message: string }>): string {
		return items
			.map((item) => {
				const name = this.repoDisplayName(item.repo.rootUri.fsPath);
				const root = item.repo.rootUri.fsPath;
				return [
					`### [${name}] (${root})`,
					item.message.trim(),
				].join('\n');
			})
			.join('\n\n');
	}

	private async ensureLocaleCommitMessage(
		repo: Repository,
		message: string,
		relativePaths: string[],
		customPrompt = ''
	): Promise<string> {
		const locale = resolveEffectiveCommitMessageLocale(customPrompt);
		// Peel vYYYYMMDD#N so style/locale checks run on the conventional subject line.
		const peeled = peelLeadingVersionDatePrefix(message.trim());
		let text = peeled.body || message.trim();
		const needsFallback =
			(locale.wantsCjk && !isCommitMessageInTargetCjk(text)) || isGenericFileCountMessage(text);
		let diffs = '';
		if (needsFallback || locale.wantsCjk) {
			diffs = await collectDiffsForCommitMessage(repo, relativePaths).catch(() => '');
		}
		if (needsFallback) {
			text = buildLocaleFallbackMessage(relativePaths, text, customPrompt, diffs) ?? text;
		}
		text = formatCommitMessageStyle(text, relativePaths, diffs);
		// Keep peeled prefix only as a hint; CommitViewProvider enforces prompt/prefix settings.
		if (peeled.prefix && text && !/^v\d{8}#\d+\b/u.test(text)) {
			return `${peeled.prefix} ${text}`;
		}
		return text;
	}

	private async generateCommitMessageViaScmCommand(
		repo: Repository,
		customPrompt = ''
	): Promise<string> {
		const commandId = await this.resolveGenerateCommitMessageCommand();
		if (!commandId) {
			throw new Error(
				'No AI commit-message generator found in this IDE (checked vscode.lm and registered generate-commit commands).'
			);
		}

		logExtension(`AI commit: invoking SCM command "${commandId}"`);

		const previous = repo.inputBox.value;
		const sentinel = `__pink_hunk_git_generating_${Date.now()}__`;
		repo.inputBox.value = sentinel;

		const pullBackTimers: Array<ReturnType<typeof setTimeout>> = [];
		const schedulePullBack = () => {
			for (const delayMs of [150, 450]) {
				const timer = setTimeout(() => {
					void vscode.commands.executeCommand('workbench.view.extension.copyIdeaGitUi');
				}, delayMs);
				pullBackTimers.push(timer);
			}
		};

		try {
			schedulePullBack();
			try {
				await vscode.commands.executeCommand(commandId, repo.rootUri);
			} catch (firstErr) {
				// Some IDE commands take zero arguments instead of a repo Uri.
				await vscode.commands.executeCommand(commandId);
				if (repo.inputBox.value === sentinel) {
					logExtension(
						`AI commit: "${commandId}" ran with 0 args after Uri error: ${
							firstErr instanceof Error ? firstErr.message : String(firstErr)
						}`
					);
				}
			}
		} catch (err) {
			if (repo.inputBox.value === sentinel) {
				repo.inputBox.value = previous;
			}
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Failed to generate commit message (${commandId}): ${detail}`);
		}

		const generated = await this.waitForGeneratedCommitMessage(repo, sentinel, previous);
		for (const timer of pullBackTimers) {
			clearTimeout(timer);
		}
		// Some IDEs (e.g. Antigravity) switch the sidebar to built-in Source Control
		// when running their commit-message generator — switch right back.
		void vscode.commands.executeCommand('workbench.view.extension.copyIdeaGitUi');
		if (!generated.trim()) {
			throw new Error('No commit message was generated. Ensure there are staged changes.');
		}
		const rewritten = await rewriteCommitMessageForLocale(generated, customPrompt);
		if (rewritten?.trim()) {
			return rewritten.trim();
		}
		return generated;
	}

	private async resolveGenerateCommitMessageCommand(): Promise<string | undefined> {
		const commands = await vscode.commands.getCommands(true);
		const commandSet = new Set(commands);

		const knownCommands = [
			'cursor.generateGitCommitMessage',
			'github.copilot.git.generateCommitMessage',
			'antigravity.generateCommitMessage',
			'antigravity.git.generateCommitMessage',
			'windsurf.generateGitCommitMessage',
			'codeium.generateGitCommitMessage',
			'trae.generateGitCommitMessage',
		];
		for (const cmd of knownCommands) {
			if (commandSet.has(cmd)) {
				return cmd;
			}
		}

		// Dynamic auto-discovery for any VS Code-based IDE exposing a commit-message command.
		const excludedTokens = [
			'copyideagitui',
			'pinkhunkgit',
			'cancel',
			'stop',
			'abort',
			'settings',
			'prompt',
			'toggle',
			'open',
			'show',
			'copy',
		];
		const candidates = commands.filter((cmd) => {
			const lower = cmd.toLowerCase();
			if (!lower.includes('generate') || !lower.includes('commit')) {
				return false;
			}
			return !excludedTokens.some((tok) => lower.includes(tok));
		});

		if (candidates.length) {
			candidates.sort((a, b) => {
				const score = (id: string) => {
					const l = id.toLowerCase();
					let s = 0;
					if (l.includes('message')) {
						s += 4;
					}
					if (l.includes('git')) {
						s += 2;
					}
					if (l.includes('scm')) {
						s += 1;
					}
					return s;
				};
				return score(b) - score(a);
			});
			logExtension(
				`AI commit: auto-discovered candidate command(s): ${candidates.join(', ')}`
			);
			return candidates[0];
		}

		return undefined;
	}

	/**
	 * Whether AI commit-message generation can run in this environment.
	 * Needs a vscode.lm chat model, or any known/auto-discovered IDE generate-commit command.
	 */
	async getCommitMessageGeneratorAvailability(): Promise<{
		available: boolean;
		reason?: string;
		provider?: 'openai-compatible' | 'language-model' | 'cursor' | 'copilot' | 'scm-command';
	}> {
		if (getOpenAiCompatibleConfig()) {
			return { available: true, provider: 'openai-compatible' };
		}
		if (typeof vscode.lm?.selectChatModels === 'function') {
			try {
				const models = await Promise.resolve(vscode.lm.selectChatModels());
				if (models.length) {
					return { available: true, provider: 'language-model' };
				}
			} catch {
				// fall through to SCM commands
			}
		}

		const commandId = await this.resolveGenerateCommitMessageCommand();
		if (commandId === 'cursor.generateGitCommitMessage') {
			return { available: true, provider: 'cursor' };
		}
		if (commandId === 'github.copilot.git.generateCommitMessage') {
			return { available: true, provider: 'copilot' };
		}
		if (commandId) {
			return { available: true, provider: 'scm-command' };
		}

		return {
			available: false,
			reason:
				'Auto-generate commit requires a vscode.lm chat model or an IDE generate-commit-message command (e.g. Cursor, Antigravity, GitHub Copilot, Windsurf).',
		};
	}

	private async waitForGeneratedCommitMessage(
		repo: Repository,
		sentinel: string,
		previous: string,
		timeoutMs = 15_000
	): Promise<string> {
		const started = Date.now();
		while (Date.now() - started < timeoutMs) {
			const current = repo.inputBox.value;
			if (current !== sentinel) {
				return current;
			}
			await delay(100);
		}
		if (repo.inputBox.value === sentinel) {
			repo.inputBox.value = previous;
		}
		throw new Error(
			'Failed to generate commit message. Check the notification for details, or try again from the Source Control view.'
		);
	}

	private getTrackedChangeItems(snap: RepoSnapshot): ChangeItem[] {
		const map = new Map<string, ChangeItem>();
		for (const item of snap.staged) {
			map.set(item.path.toLowerCase(), { ...item, staged: true });
		}
		// Prefer WT when both staged + unstaged exist (same as commit.js getMergedChanges).
		for (const item of snap.unstaged) {
			if (item.status === '?') {
				continue;
			}
			map.set(item.path.toLowerCase(), { ...item, staged: false });
		}
		return [...map.values()];
	}

	async stageAll(stage: boolean): Promise<void> {
		const workspace = this.getWorkspaceSnapshot();
		if (!workspace.ok) {
			throw new Error(workspace.error ?? 'Repository unavailable');
		}

		for (const snap of workspace.repositories) {
			if (!snap.ok) {
				continue;
			}
			const repo = this.requireRepoByRoot(snap.rootPath);
			if (stage) {
				// Unversioned files must be added via right-click "Add to Git".
				for (const item of snap.unstaged) {
					if (item.unsaved) {
						await this.ensureSaved(item.fsPath);
					}
				}
				const paths = snap.unstaged.map((c) => c.fsPath);
				if (paths.length) {
					await this.runGitApi(repo, 'add', this.formatPaths(paths), () => repo.add(paths));
				}
			} else if (snap.staged.length) {
				const paths = snap.staged.map((c) => c.fsPath);
				await this.runGitApi(repo, 'revert (unstage all)', this.formatPaths(paths), () =>
					repo.revert(paths)
				);
			}
		}
	}

	/** Stage tracked Changes only (exclude Unversioned Files). Used by Ctrl+K open. */
	async stageTrackedChanges(): Promise<void> {
		const workspace = this.getWorkspaceSnapshot();
		if (!workspace.ok) {
			return;
		}

		for (const snap of workspace.repositories) {
			if (!snap.ok || !snap.unstaged.length) {
				continue;
			}
			const repo = this.requireRepoByRoot(snap.rootPath);
			for (const item of snap.unstaged) {
				if (item.unsaved) {
					await this.ensureSaved(item.fsPath);
				}
			}
			await this.runGitApi(
				repo,
				'add (tracked changes)',
				this.formatPaths(snap.unstaged.map((c) => c.fsPath)),
				() => repo.add(snap.unstaged.map((c) => c.fsPath))
			);
		}
	}

	/**
	 * Commit staged changes in every repo that has checked files (same message).
	 */
	async commitAllStaged(message: string): Promise<CommitRepoResult[]> {
		const trimmed = message.trim();
		if (!trimmed) {
			throw new Error('Commit message cannot be empty.');
		}

		// Re-read Git state after applyCommitSelection / add so we don't skip repos
		// whose files were only staged moments ago (stale snapshot).
		const workspaceRepos = this.listWorkspaceRepositories();
		if (workspaceRepos.length) {
			await Promise.all(workspaceRepos.map((repo) => repo.status()));
		}

		const workspace = this.getWorkspaceSnapshot();
		if (!workspace.ok) {
			throw new Error(workspace.error ?? 'Repository unavailable');
		}

		const targets = workspace.repositories.filter((r) => r.ok && r.staged.length > 0);
		if (!targets.length) {
			throw new Error('No files selected for commit.');
		}

		const committed: CommitRepoResult[] = [];
		const errors: string[] = [];
		const perRepoMessage = parseMultiRepoCommitMessage(trimmed);
		for (const snap of targets) {
			try {
				const repo = this.requireRepoByRoot(snap.rootPath);
				const repoMessage = (perRepoMessage.get(normalizePathKey(snap.rootPath)) || trimmed).trim();
				await this.commitOneRepo(repo, snap.name, repoMessage);
				committed.push({ name: snap.name, rootPath: snap.rootPath, branch: snap.branch });
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				errors.push(this.formatRepoError(snap.name, detail));
			}
		}
		if (errors.length) {
			const done = committed.length
				? `Committed ${committed.map((c) => c.name).join(', ')}. `
				: '';
			throw new Error(`${done}${errors.join('\n')}`.trim());
		}
		return committed;
	}

	private async commitOneRepo(
		repo: Repository,
		name: string,
		message: string,
		options?: { amend?: boolean }
	): Promise<void> {
		const amend = !!options?.amend;
		await this.runGitApi(repo, 'status', '', () => repo.status().catch(() => undefined));
		const snap = this.buildSnapshotForRepo(repo);
		if (!amend && (!snap.ok || !snap.staged.length)) {
			throw new Error(`No staged files to commit in ${name}.`);
		}
		const detail = `${amend ? '[amend] ' : ''}message="${this.summarizeCommitMessage(message)}"`;
		await this.runGitApi(repo, amend ? 'commit --amend' : 'commit', detail, () =>
			repo.commit(message, { amend, postCommitCommand: null })
		);
	}

	async commit(message: string): Promise<CommitRepoResult[]> {
		return this.commitAllStaged(message);
	}

	async push(
		repoRoot?: string,
		options?: { pushTags?: boolean; tagsMode?: 'none' | 'all' | 'current'; forceWithLease?: boolean }
	): Promise<void> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		// Keep the rejected repo pinned so Merge / Rebase / retry Push stay on the same repo.
		this.setActiveRepository(repo.rootUri.fsPath);
		const pushDetail = this.describePush(repo);
		const tagsMode: 'none' | 'all' | 'current' =
			options?.tagsMode ?? (options?.pushTags ? 'all' : 'none');
		const forceWithLease = !!options?.forceWithLease;
		const ahead = repo.state.HEAD?.ahead ?? 0;

		try {
			if (ahead === 0 && !forceWithLease) {
				if (tagsMode === 'all') {
					await this.pushAllTags(repo.rootUri.fsPath);
					return;
				}
				if (tagsMode === 'current') {
					await this.runGitApi(repo, 'push (--follow-tags)', pushDetail, () =>
						this.execGit(repo.rootUri.fsPath, ['push', '--follow-tags'])
					);
					return;
				}
				await this.runGitApi(repo, 'push', pushDetail, () => repo.push());
				return;
			}

			if (forceWithLease && this.canPushBranchWithTags(repo)) {
				const head = repo.state.HEAD!;
				const remote = head.upstream!.remote;
				const branch = head.name!;
				const upstreamBranch = head.upstream!.name;
				const args = ['push', '--force-with-lease', remote, branch];
				if (tagsMode === 'all') {
					args.push('--tags');
				} else if (tagsMode === 'current') {
					args.push('--follow-tags');
				}
				await this.runGitApi(
					repo,
					'push (--force-with-lease)',
					`${branch} -> ${remote}/${upstreamBranch}`,
					() => this.execGit(repo.rootUri.fsPath, args)
				);
				return;
			}

			if (tagsMode !== 'none' && this.canPushBranchWithTags(repo)) {
				const head = repo.state.HEAD!;
				const remote = head.upstream!.remote;
				const branch = head.name!;
				const upstreamBranch = head.upstream!.name;
				const tagFlag = tagsMode === 'all' ? '--tags' : '--follow-tags';
				await this.runGitApi(
					repo,
					`push (${tagFlag})`,
					`${branch} -> ${remote}/${upstreamBranch} ${tagFlag}`,
					() => this.execGit(repo.rootUri.fsPath, ['push', remote, branch, tagFlag])
				);
			} else {
				await this.runGitApi(repo, 'push', pushDetail, () => repo.push());
				if (tagsMode === 'all') {
					await this.pushAllTags(repo.rootUri.fsPath);
				} else if (tagsMode === 'current') {
					await this.runGitApi(repo, 'push (--follow-tags)', pushDetail, () =>
						this.execGit(repo.rootUri.fsPath, ['push', '--follow-tags'])
					);
				}
			}
		} catch (err) {
			if (isPushRejectedError(err)) {
				this.setActiveRepository(repo.rootUri.fsPath);
				throw new PushRejectedError(formatGitError(err));
			}
			throw err instanceof Error ? err : new Error(String(err));
		}
	}

	/** Create a lightweight tag at the current HEAD of the repository. */
	async createTagAtHead(repoRoot: string, tagName: string): Promise<void> {
		const repo = this.requireRepoByRoot(repoRoot);
		const name = tagName.trim();
		if (!name) {
			throw new Error('Tag name cannot be empty.');
		}
		if (!isValidTagName(name)) {
			throw new Error(`Invalid tag name: ${name}`);
		}

		await this.runGitApi(repo, 'tag', name, async () => {
			await this.execGit(repo.rootUri.fsPath, ['tag', name]);
		});
		this._onDidChange.fire();
	}

	/**
	 * Latest remote tag name for the default / upstream remote (version-sorted).
	 * Returns undefined when there is no remote, no tags, or the lookup fails.
	 */
	async getLatestRemoteTag(repoRoot: string): Promise<string | undefined> {
		const repo = this.requireRepoByRoot(repoRoot);
		const remote = this.resolveDefaultRemote(repo);
		if (!remote) {
			return undefined;
		}
		const raw = await this.queryGit(repo.rootUri.fsPath, ['ls-remote', '--tags', '--refs', remote]);
		if (!raw) {
			return undefined;
		}
		const tags: string[] = [];
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			const tab = trimmed.lastIndexOf('\t');
			const ref = tab >= 0 ? trimmed.slice(tab + 1) : trimmed.split(/\s+/).pop() || '';
			const prefix = 'refs/tags/';
			if (ref.startsWith(prefix)) {
				tags.push(ref.slice(prefix.length));
			}
		}
		if (!tags.length) {
			return undefined;
		}
		tags.sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
		return tags[0];
	}

	private canPushBranchWithTags(repo: Repository): boolean {
		const head = repo.state.HEAD;
		return !!(head?.upstream && head.name);
	}

	private resolveDefaultRemote(repo: Repository): string | undefined {
		const remotes = repo.state.remotes.map((r) => r.name);
		const upstreamRemote = repo.state.HEAD?.upstream?.remote;
		return (
			upstreamRemote ||
			(remotes.includes('origin') ? 'origin' : remotes[0])
		);
	}

	/** Push all local tags to the default / upstream remote. */
	private async pushAllTags(repoRoot: string): Promise<void> {
		const repo = this.requireRepoByRoot(repoRoot);
		const remote = this.resolveDefaultRemote(repo);
		const args = remote ? ['push', remote, '--tags'] : ['push', '--tags'];
		await this.execGit(repoRoot, args);
	}

	getPushContext(): {
		repoName: string;
		branch?: string;
		upstream?: string;
		ahead?: number;
		behind?: number;
	} {
		const snap = this.getSnapshot();
		return {
			repoName: snap.name,
			branch: snap.branch,
			upstream: snap.upstream,
			ahead: snap.ahead,
			behind: snap.behind,
		};
	}

	/** Build push targets with commits ahead of upstream for the Push dialog. */
	async getPushTargets(options?: {
		repoRoots?: string[];
		activeRepoRoot?: string;
		skipRefresh?: boolean;
	}): Promise<PushTarget[]> {
		if (!options?.skipRefresh) {
			await this.refresh();
		}
		const workspace = this.getWorkspaceSnapshot();
		const activeRoot = options?.activeRepoRoot ?? workspace.activeRepoRoot ?? workspace.active.rootPath;
		const requested = options?.repoRoots?.length ? options.repoRoots : undefined;

		let repos = workspace.repositories.filter((r) => r.ok && r.rootPath);
		if (requested?.length) {
			const wanted = new Set(requested.map((r) => r.replace(/\\/g, '/').toLowerCase()));
			repos = repos.filter((r) => wanted.has(r.rootPath.replace(/\\/g, '/').toLowerCase()));
		}

		const targets: PushTarget[] = [];
		for (const snap of repos) {
			targets.push(await this.buildPushTarget(snap));
		}
		return targets;
	}

	private async buildPushTarget(
		snap: RepoSnapshot
	): Promise<PushTarget> {
		const repo = this.requireRepoByRoot(snap.rootPath);
		const head = repo.state.HEAD;
		const branch = head?.name;
		const upstream = snap.upstream;
		const { remote, upstreamBranch } = parseUpstream(upstream, head?.upstream);

		const branchWithRepo = branch ? `${branch} (${snap.name})` : undefined;
		const label =
			branchWithRepo && remote && upstreamBranch
				? `${branchWithRepo} \u2192 ${remote} : ${upstreamBranch}`
				: branchWithRepo && upstream
					? `${branchWithRepo} \u2192 ${upstream}`
					: branchWithRepo ?? snap.name;

		let commits: PushCommitItem[] = [];
		if (head?.upstream) {
			try {
				const raw = await this.queryGit(snap.rootPath, [
					'log',
					`${head.upstream.remote}/${head.upstream.name}..HEAD`,
					'--pretty=format:%H|%h|%s|%an|%ad',
					'--date=short',
				]);
				commits = parsePushCommits(raw);
			} catch {
				commits = [];
			}
		}

		return {
			repoRoot: snap.rootPath,
			repoName: snap.name,
			branch,
			upstream,
			remote,
			upstreamBranch,
			ahead: snap.ahead,
			behind: snap.behind,
			label,
			commits,
		};
	}

	private async queryGit(cwd: string, args: string[]): Promise<string> {
		const command = formatGitShellCommand(args);
		logGitStart(cwd, command);
		const started = Date.now();
		try {
			const runArgs = this.withSessionProxyArgs(args);
			const { stdout, stderr } = await execFile(this.gitExecutable, runArgs, {
				cwd,
				maxBuffer: 10 * 1024 * 1024,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
			});
			const output = combineGitOutput(stdout, stderr);
			logGitOk(Date.now() - started, output);
			return bufferToString(stdout).trim();
		} catch (err) {
			const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string; code?: number };
			const stderr = bufferToString(e.stderr).trim();
			const stdout = bufferToString(e.stdout).trim();
			const output = combineGitOutput(stdout, stderr);
			logGitFail(err, Date.now() - started, output);
			if (e.code === 128 && /unknown revision|bad revision|no upstream/i.test(stderr || stdout)) {
				return '';
			}
			throw new Error(stderr || stdout || e.message || String(err));
		}
	}

	/** Commits on upstream that are not in HEAD (incoming when push is rejected). */
	async getIncomingCommits(repoRoot?: string): Promise<PushCommitItem[]> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		const head = repo.state.HEAD;
		if (!head?.upstream) {
			return [];
		}
		const root = repo.rootUri.fsPath;
		const upstreamRef = `${head.upstream.remote}/${head.upstream.name}`;
		try {
			await this.execGit(root, ['fetch', head.upstream.remote, head.upstream.name]);
		} catch {
			// Continue with possibly stale remote-tracking refs.
		}
		try {
			const raw = await this.queryGit(root, [
				'log',
				`HEAD..${upstreamRef}`,
				'--pretty=format:%H|%h|%s|%an|%ad',
				'--date=short',
			]);
			return parsePushCommits(raw);
		} catch {
			return [];
		}
	}

	/** Local tracked changes that would be overwritten by merging upstream. */
	async getMergeBlockers(repoRoot?: string): Promise<string[]> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		const head = repo.state.HEAD;
		if (!head?.upstream) {
			return [];
		}
		const root = repo.rootUri.fsPath;
		const upstreamRef = `${head.upstream.remote}/${head.upstream.name}`;
		const localChanged = new Set<string>();
		for (const change of [...repo.state.indexChanges, ...repo.state.workingTreeChanges]) {
			if (change.status === Status.UNTRACKED) {
				continue;
			}
			localChanged.add(path.relative(root, change.uri.fsPath).replace(/\\/g, '/'));
		}

		let incomingChanged: string[] = [];
		try {
			const raw = await this.queryGit(root, ['diff', '--name-only', 'HEAD', upstreamRef]);
			incomingChanged = raw
				.split('\n')
				.map((line) => unescapeGitPath(line.trim()).replace(/\\/g, '/'))
				.filter(Boolean);
		} catch {
			return [];
		}

		return incomingChanged.filter((file) => localChanged.has(file));
	}

	async syncWithUpstream(mode: SyncMode, repoRoot?: string): Promise<SyncResult> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		this.setActiveRepository(repo.rootUri.fsPath);
		await repo.status().catch(() => undefined);
		const existingConflicts = this.getConflictItems(repo);
		if (existingConflicts.length) {
			const activeMode = this.detectSyncMode(repo) ?? mode;
			return {
				status: 'conflict',
				mode: activeMode,
				conflicts: existingConflicts,
				message:
					activeMode === 'merge'
						? 'Merge already has unresolved conflicts. Resolve them, then continue.'
						: 'Rebase already has unresolved conflicts. Resolve them, then continue.',
			};
		}
		this.requireUpstreamName(repo);

		try {
			await this.pullUpstream(repo, mode);
		} catch (err) {
			await repo.status().catch(() => undefined);
			const conflicts = this.getConflictItems(repo);
			if (conflicts.length || isConflictError(err)) {
				return {
					status: 'conflict',
					mode,
					conflicts: conflicts.length ? conflicts : this.getConflictItems(repo),
					message: formatGitError(err),
				};
			}
			return {
				status: 'failed',
				mode,
				message: formatGitError(err),
			};
		}

		return this.finalizeSyncResult(repo, mode);
	}

	async continueSync(repoRoot?: string): Promise<SyncResult> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		this.setActiveRepository(repo.rootUri.fsPath);
		const mode = this.detectSyncMode(repo) ?? 'merge';
		const remaining = this.getConflictItems(repo);
		if (remaining.length) {
			throw new Error(`${remaining.length} unresolved conflict file(s) remain.`);
		}

		const root = repo.rootUri.fsPath;
		try {
			if (mode === 'rebase') {
				await this.execGit(
					root,
					['-c', 'core.editor=true', '-c', 'sequence.editor=true', 'rebase', '--continue'],
					{ GIT_EDITOR: 'true', EDITOR: 'true' }
				);
			} else {
				await this.execGit(root, ['commit', '--no-edit']);
			}
		} catch (err) {
			await repo.status().catch(() => undefined);
			const conflicts = this.getConflictItems(repo);
			if (conflicts.length || isConflictError(err)) {
				return {
					status: 'conflict',
					mode,
					conflicts,
					message: formatGitError(err),
				};
			}
			throw err instanceof Error ? err : new Error(String(err));
		}

		return this.finalizeSyncResult(repo, mode);
	}

	async abortSync(repoRoot?: string): Promise<void> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		this.setActiveRepository(repo.rootUri.fsPath);
		const mode = this.detectSyncMode(repo);
		const root = repo.rootUri.fsPath;

		if (mode === 'rebase' || repo.state.rebaseCommit) {
			await this.execGit(root, ['rebase', '--abort']);
			return;
		}

		if (typeof repo.mergeAbort === 'function') {
			await this.runGitApi(repo, 'mergeAbort', '', () => repo.mergeAbort!());
			return;
		}

		await this.execGit(root, ['merge', '--abort']);
	}

	private async finalizeSyncResult(repo: Repository, mode: SyncMode): Promise<SyncResult> {
		await repo.status().catch(() => undefined);
		const conflicts = this.getConflictItems(repo);
		if (conflicts.length) {
			return {
				status: 'conflict',
				mode,
				conflicts,
				message:
					mode === 'merge'
						? 'Merge produced conflicts. Resolve them, then continue.'
						: 'Rebase produced conflicts. Resolve them, then continue.',
			};
		}

		const behind = repo.state.HEAD?.behind;
		if (typeof behind === 'number' && behind > 0) {
			const modeLabel = mode === 'merge' ? 'Merge' : 'Rebase';
			return {
				status: 'failed',
				mode,
				message: `Still ${behind} commit(s) behind remote after ${modeLabel}. Cannot push. Check upstream branch or network and retry.`,
			};
		}

		return { status: 'ok', mode };
	}

	async openConflictFile(relativePath: string, repoRoot?: string): Promise<void> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		const fsPath = path.join(repo.rootUri.fsPath, relativePath);
		const uri = vscode.Uri.file(fsPath);

		try {
			await vscode.commands.executeCommand('git.openMergeEditor', uri);
			return;
		} catch {
			// Fall through to plain editor
		}

		const doc = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(doc, { preview: false });
	}

	/**
	 * Load conflict versions (working tree content + git stages :2: / :3:) for IDEA-style manual merge.
	 */
	async getConflictMergeData(
		relativePath: string,
		mode: SyncMode,
		repoRoot?: string
	): Promise<{
		repoRoot: string;
		repoName: string;
		relativePath: string;
		mode: SyncMode;
		workingContent: string;
		yoursContent: string;
		theirsContent: string;
		yoursLabel: string;
		theirsLabel: string;
	}> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		const root = repo.rootUri.fsPath;
		const normalizedPath = relativePath.replace(/\\/g, '/');
		const fsPath = path.join(root, relativePath);
		const detectedMode = this.detectSyncMode(repo) ?? mode;

		let workingContent = '';
		try {
			workingContent = await fs.readFile(fsPath, 'utf8');
		} catch {
			workingContent = '';
		}

		const readStage = async (stage: 1 | 2 | 3): Promise<string> => {
			try {
				const res = await this.execGitCommand(root, ['show', `:${stage}:${normalizedPath}`]);
				return res.stdout;
			} catch {
				return '';
			}
		};

		// In rebase, git swaps ours/theirs: :3: is local commit (yours), :2: is upstream (theirs).
		const [stage2, stage3] = await Promise.all([readStage(2), readStage(3)]);
		const yoursContent = detectedMode === 'rebase' ? stage3 : stage2;
		const theirsContent = detectedMode === 'rebase' ? stage2 : stage3;

		return {
			repoRoot: root,
			repoName: this.repoDisplayName(root),
			relativePath: normalizedPath,
			mode: detectedMode,
			workingContent,
			yoursContent,
			theirsContent,
			yoursLabel: detectedMode === 'rebase' ? 'Yours (Local commit)' : 'Yours (Local)',
			theirsLabel: detectedMode === 'rebase' ? 'Theirs (Upstream)' : 'Theirs (Remote)',
		};
	}

	/**
	 * Save manually merged content to disk and stage the file to mark the conflict resolved.
	 */
	async applyMergedContent(
		relativePath: string,
		content: string,
		repoRoot?: string
	): Promise<void> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		this.setActiveRepository(repo.rootUri.fsPath);
		const root = repo.rootUri.fsPath;
		const fsPath = path.join(root, relativePath);
		await fs.mkdir(path.dirname(fsPath), { recursive: true });
		await fs.writeFile(fsPath, content, 'utf8');
		await this.runGitApi(repo, 'apply merged file', relativePath, async () => {
			await this.execGit(root, ['add', '--', relativePath]);
		});
		await repo.status().catch(() => undefined);
		this._onDidChange.fire();
	}

	/**
	 * Resolve a merge/rebase conflict by taking one side.
	 * "yours" = local branch changes; "theirs" = incoming/upstream changes.
	 */
	async resolveConflictSide(
		relativePath: string,
		side: 'yours' | 'theirs',
		mode: SyncMode,
		repoRoot?: string
	): Promise<void> {
		const repo = repoRoot ? this.requireRepoByRoot(repoRoot) : this.requireActiveRepo();
		this.setActiveRepository(repo.rootUri.fsPath);
		const root = repo.rootUri.fsPath;
		const gitSide = mode === 'rebase'
			? side === 'yours' ? '--theirs' : '--ours'
			: side === 'yours' ? '--ours' : '--theirs';
		const label = side === 'yours' ? 'yours' : 'theirs';

		await this.runGitApi(repo, 'resolve conflict', `${label} ${relativePath}`, async () => {
			await this.execGit(root, ['checkout', gitSide, '--', relativePath]);
			await this.execGit(root, ['add', '--', relativePath]);
		});
		await repo.status().catch(() => undefined);
		this._onDidChange.fire();
	}

	getConflictSnapshot(): { mode?: SyncMode; conflicts: ChangeItem[] } {
		const repo = this.requireActiveRepo();
		return {
			mode: this.detectSyncMode(repo),
			conflicts: this.getConflictItems(repo),
		};
	}

	/**
	 * Pull from the tracked upstream with an explicit merge/rebase strategy.
	 * Prefer `git pull` over separate fetch+merge so remote-tracking refs and
	 * ahead/behind stay consistent (avoids false "already up to date").
	 */
	private async pullUpstream(repo: Repository, mode: SyncMode): Promise<void> {
		const head = repo.state.HEAD;
		if (!head?.upstream) {
			throw new Error('Current branch has no upstream. Set a tracking branch before syncing.');
		}
		const remote = head.upstream.remote;
		const remoteBranch = head.upstream.name;
		const args =
			mode === 'rebase'
				? ['pull', '--rebase', remote, remoteBranch]
				: ['pull', '--no-rebase', remote, remoteBranch];
		await this.execGit(repo.rootUri.fsPath, args);
	}

	private requireUpstreamName(repo: Repository): string {
		const head = repo.state.HEAD;
		if (!head?.upstream) {
			throw new Error('Current branch has no upstream. Set a tracking branch before syncing.');
		}
		return `${head.upstream.remote}/${head.upstream.name}`;
	}

	private detectSyncMode(repo: Repository): SyncMode | undefined {
		if (repo.state.rebaseCommit) {
			return 'rebase';
		}
		if (repo.state.mergeChanges.length) {
			return 'merge';
		}
		return undefined;
	}

	private getConflictItems(repo: Repository): ChangeItem[] {
		const root = repo.rootUri.fsPath;
		return dedupeByPath(
			repo.state.mergeChanges.map((c) => {
				const item = this.toChangeItem(c, root, false);
				item.conflict = true;
				item.status = conflictStatusLetter(c.status);
				return item;
			})
		);
	}

	async openDiffInEditor(relativePath: string, _staged: boolean, repoRoot?: string): Promise<void> {
		if (!this.api) {
			throw new Error('VS Code Git extension is not available.');
		}

		const repo = this.requireRepoByRoot(repoRoot);
		const root = repo.rootUri.fsPath;
		const fsPath = path.join(root, relativePath);
		await this.ensureSaved(fsPath);

		const fileName = path.basename(relativePath);
		const title = `Commit: ${fileName}  [F6 Previous / F7 Next]`;
		const diffOptions: vscode.TextDocumentShowOptions = {
			preview: false,
			preserveFocus: false,
			viewColumn: vscode.ViewColumn.Active,
		};

		await this.openHeadWorkingDiff(repo, relativePath, fsPath, title, diffOptions);
	}

	async navigateDiffNextChangeOrFile(): Promise<
		| {
				openedNextFile: false;
		  }
		| {
				openedNextFile: true;
				next: { repoRoot: string; path: string; staged: boolean };
		  }
	> {
		const current = this.resolveActiveDiffTarget();
		if (!current) {
			await vscode.commands.executeCommand('workbench.action.editor.nextChange');
			this.pendingDiffAdvance = undefined;
			return { openedNextFile: false };
		}
		const before = this.getActiveSelectionLineCharacter();
		await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
		const afterLine = this.getActiveSelectionLine();

		// VS Code compare-editor may wrap from the last change back to the first change.
		const wrappedToTop =
			before && afterLine != null && afterLine < before.line;

		if (!wrappedToTop) {
			// Still navigating within current file.
			this.pendingDiffAdvance = undefined;
			return { openedNextFile: false };
		}

		const shouldOpenNextFile =
			!!this.pendingDiffAdvance &&
			pathsEqual(this.pendingDiffAdvance.repoRoot, current.repoRoot) &&
			pathsEqual(this.pendingDiffAdvance.path, current.path);

		if (!shouldOpenNextFile) {
			// Restore caret back to the last change (we wrapped to the first).
			this.restoreActiveSelectionTo(before!.line, before!.character);
			this.pendingDiffAdvance = current;
			vscode.window.showInformationMessage(
				'You are at the last change in the current file. Press F7 again to jump to the first change of the next file.'
			);
			return { openedNextFile: false };
		}

		// Second F7 at boundary: open next file.
		this.pendingDiffAdvance = undefined;
		const files = this.getDiffNavigationFiles(current.repoRoot);
		const index = files.findIndex((item) => pathsEqual(item.path, current.path));
		if (index < 0 || index >= files.length - 1) {
			vscode.window.showInformationMessage('This is the last change file.');
			return { openedNextFile: false };
		}

		const next = files[index + 1];
		await this.openDiffInEditor(next.path, next.staged, current.repoRoot);
		// Ensure we land on the first change in the newly opened diff.
		await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
		return { openedNextFile: true, next: { repoRoot: current.repoRoot, path: next.path, staged: next.staged } };
	}

	async navigateDiffPreviousChangeOrFile(): Promise<
		| {
				openedPreviousFile: false;
		  }
		| {
				openedPreviousFile: true;
				previous: { repoRoot: string; path: string; staged: boolean };
		  }
	> {
		const current = this.resolveActiveDiffTarget();
		if (!current) {
			await vscode.commands.executeCommand('workbench.action.editor.previousChange');
			this.pendingDiffRetreat = undefined;
			return { openedPreviousFile: false };
		}
		const before = this.getActiveSelectionLineCharacter();
		await vscode.commands.executeCommand('workbench.action.compareEditor.previousChange');
		const afterLine = this.getActiveSelectionLine();

		// VS Code compare-editor may wrap from the first change back to the last change.
		const wrappedToBottom =
			before && afterLine != null && afterLine > before.line;

		if (!wrappedToBottom) {
			this.pendingDiffRetreat = undefined;
			return { openedPreviousFile: false };
		}

		const shouldOpenPreviousFile =
			!!this.pendingDiffRetreat &&
			pathsEqual(this.pendingDiffRetreat.repoRoot, current.repoRoot) &&
			pathsEqual(this.pendingDiffRetreat.path, current.path);

		if (!shouldOpenPreviousFile) {
			// Restore caret back to the first change (we wrapped to the last).
			this.restoreActiveSelectionTo(before!.line, before!.character);
			this.pendingDiffRetreat = current;
			vscode.window.showInformationMessage(
				'You are at the first change in the current file. Press F6 again to jump to the last change of the previous file.'
			);
			return { openedPreviousFile: false };
		}

		// Second F6 at boundary: open previous file.
		this.pendingDiffRetreat = undefined;
		const files = this.getDiffNavigationFiles(current.repoRoot);
		const index = files.findIndex((item) => pathsEqual(item.path, current.path));
		if (index <= 0) {
			vscode.window.showInformationMessage('This is the first change file.');
			return { openedPreviousFile: false };
		}

		const previous = files[index - 1];
		await this.openDiffInEditor(previous.path, previous.staged, current.repoRoot);
		// Ensure we land on the last change in the newly opened diff.
		await vscode.commands.executeCommand('workbench.action.compareEditor.previousChange');
		return {
			openedPreviousFile: true,
			previous: { repoRoot: current.repoRoot, path: previous.path, staged: previous.staged },
		};
	}

	private resolveActiveDiffTarget(): { repoRoot: string; path: string } | undefined {
		const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
		let uri: vscode.Uri | undefined;
		if (activeTab?.input instanceof vscode.TabInputTextDiff) {
			uri = activeTab.input.modified;
		}
		if (!uri && vscode.window.activeTextEditor?.document.uri.scheme === 'file') {
			uri = vscode.window.activeTextEditor.document.uri;
		}
		if (!uri || uri.scheme !== 'file') {
			return undefined;
		}

		const repo = this.repoForUri(uri);
		if (!repo) {
			return undefined;
		}
		const repoRoot = repo.rootUri.fsPath;
		const relativePath = path.relative(repoRoot, uri.fsPath).replace(/\\/g, '/');
		if (!relativePath || relativePath.startsWith('..')) {
			return undefined;
		}
		return { repoRoot, path: relativePath };
	}

	getActiveDiffTargetForPanelSync(): { repoRoot: string; path: string } | undefined {
		const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
		if (!(activeTab?.input instanceof vscode.TabInputTextDiff)) {
			return undefined;
		}
		const uri = activeTab.input.modified;
		if (uri.scheme !== 'file') {
			return undefined;
		}
		const repo = this.repoForUri(uri);
		if (!repo) {
			return undefined;
		}
		const repoRoot = repo.rootUri.fsPath;
		const relativePath = path.relative(repoRoot, uri.fsPath).replace(/\\/g, '/');
		if (!relativePath || relativePath.startsWith('..')) {
			return undefined;
		}
		return { repoRoot, path: relativePath };
	}

	getDiffEntryForPanelSync(
		repoRoot: string,
		relativePath: string
	): { path: string; staged: boolean } | undefined {
		const files = this.getDiffNavigationFiles(repoRoot);
		return files.find((item) => pathsEqual(item.path, relativePath));
	}

	private getDiffNavigationFiles(repoRoot: string): Array<{ path: string; staged: boolean }> {
		const repo = this.requireRepoByRoot(repoRoot);
		const snap = this.buildSnapshotForRepo(repo);
		const tracked = this.getTrackedChangeItems(snap).map((item) => ({
			path: item.path,
			staged: item.staged,
		}));
		const unversioned = snap.unversioned.map((item) => ({
			path: item.path,
			staged: false,
		}));
		const ordered = [...tracked, ...unversioned];
		const seen = new Set<string>();
		const files: Array<{ path: string; staged: boolean }> = [];
		for (const item of ordered) {
			const key = item.path.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			files.push(item);
		}
		return files;
	}

	private captureEditorCursorState(): string {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return '';
		}
		const selection = editor.selection.active;
		return [
			editor.document.uri.toString(),
			selection.line,
			selection.character,
			editor.visibleRanges.map((r) => `${r.start.line}:${r.end.line}`).join(','),
		].join('|');
	}

	private getActiveSelectionLine(): number | undefined {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return undefined;
		}
		return editor.selection.active.line;
	}

	private getActiveSelectionLineCharacter(): { line: number; character: number } | undefined {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return undefined;
		}
		return { line: editor.selection.active.line, character: editor.selection.active.character };
	}

	private restoreActiveSelectionTo(line: number, character: number): void {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return;
		}
		const lineText = editor.document.lineAt(line);
		const nextChar = Math.max(0, Math.min(character, lineText.range.end.character));
		const pos = new vscode.Position(line, nextChar);
		editor.selection = new vscode.Selection(pos, pos);
		editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.Default);
	}

	private didEditorCursorMove(before: string): boolean {
		if (!before) {
			return false;
		}
		return before !== this.captureEditorCursorState();
	}

	private async jumpToLastChangeInActiveDiff(): Promise<void> {
		let guard = 0;
		let before = this.captureEditorCursorState();
		while (guard < 100) {
			await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
			const after = this.captureEditorCursorState();
			if (!after || after === before) {
				return;
			}
			before = after;
			guard += 1;
		}
	}

	/**
	 * True when path is untracked or newly added and not present in HEAD
	 * (cannot open a valid HEAD-side diff URI).
	 */
	async isAbsentFromHead(relativePath: string, repoRoot: string): Promise<boolean> {
		if (this.isUntracked(relativePath, repoRoot)) {
			return true;
		}
		const repo = this.requireRepoByRoot(repoRoot);
		return this.isNewToHead(repo, relativePath);
	}

	/**
	 * Step back one level:
	 * - Unversioned → delete from disk
	 * - Staged Changes → unstage (INDEX_ADDED becomes Unversioned)
	 * - Unstaged tracked → restore working tree to HEAD
	 */
	async rollbackFile(relativePath: string, repoRoot: string, staged?: boolean): Promise<void> {
		await this.rollbackMany([{ path: relativePath, repoRoot, staged }]);
	}

	/**
	 * Batch rollback: group by repo and issue one clean / revert / restore (or checkout) per class.
	 */
	async rollbackMany(
		entries: Array<{ path: string; repoRoot: string; staged?: boolean }>
	): Promise<void> {
		if (!entries.length) {
			return;
		}

		type PathItem = { relativePath: string; fsPath: string };
		type Bucket = {
			repo: Repository;
			repoRoot: string;
			untracked: PathItem[];
			staged: PathItem[];
			unstaged: PathItem[];
		};
		const byRepo = new Map<string, Bucket>();

		for (const entry of entries) {
			const repo = this.requireRepoByRoot(entry.repoRoot);
			const key = repo.rootUri.fsPath.replace(/\\/g, '/').toLowerCase();
			let bucket = byRepo.get(key);
			if (!bucket) {
				bucket = { repo, repoRoot: entry.repoRoot, untracked: [], staged: [], unstaged: [] };
				byRepo.set(key, bucket);
			}
			const fsPath = path.join(repo.rootUri.fsPath, entry.path);
			if (this.isUntracked(entry.path, entry.repoRoot)) {
				bucket.untracked.push({ relativePath: entry.path, fsPath });
				continue;
			}
			const treatAsStaged = entry.staged ?? this.isStaged(entry.path, entry.repoRoot);
			if (treatAsStaged) {
				bucket.staged.push({ relativePath: entry.path, fsPath });
			} else {
				bucket.unstaged.push({ relativePath: entry.path, fsPath });
			}
		}

		for (const bucket of byRepo.values()) {
			const { repo, untracked, staged, unstaged } = bucket;
			if (untracked.length) {
				const fsPaths = untracked.map((item) => item.fsPath);
				await this.runGitApi(repo, 'clean (untracked)', this.formatPaths(fsPaths), () =>
					repo.clean(fsPaths)
				);
				for (const item of untracked) {
					if (await fileExists(item.fsPath)) {
						await fs.unlink(item.fsPath);
					}
				}
			}
			if (staged.length) {
				const fsPaths = staged.map((item) => item.fsPath);
				await this.runGitApi(repo, 'revert (unstage)', this.formatPaths(fsPaths), () =>
					repo.revert(fsPaths)
				);
			}
			if (unstaged.length) {
				await this.discardPathsToHead(repo, unstaged);
			}
		}

		await this.refresh();
	}

	isUntracked(relativePath: string, repoRoot: string): boolean {
		const repo = this.requireRepoByRoot(repoRoot);
		const snap = this.buildSnapshotForRepo(repo);
		return snap.unversioned.some((i) => pathsEqual(i.path, relativePath));
	}

	isStaged(relativePath: string, repoRoot: string): boolean {
		const repo = this.requireRepoByRoot(repoRoot);
		const snap = this.buildSnapshotForRepo(repo);
		return snap.staged.some((i) => pathsEqual(i.path, relativePath));
	}

	/** True when the path is untracked/new and does not exist in HEAD (no valid HEAD blob). */
	private async isNewToHead(repo: Repository, relativePath: string): Promise<boolean> {
		const root = repo.rootUri.fsPath;
		const matchesPath = (change: Change): boolean =>
			pathsEqual(path.relative(root, change.uri.fsPath).replace(/\\/g, '/'), relativePath);

		const allChanges = [
			...repo.state.indexChanges,
			...repo.state.workingTreeChanges,
			...(repo.state.untrackedChanges ?? []),
			...repo.state.mergeChanges,
		];
		const matched = allChanges.filter(matchesPath);
		const absentStatuses = new Set<Status>([
			Status.UNTRACKED,
			Status.INDEX_ADDED,
			Status.INTENT_TO_ADD,
			Status.BOTH_ADDED,
			Status.ADDED_BY_US,
			Status.ADDED_BY_THEM,
		]);
		// Any "added-like" status means HEAD has no blob (even if also MODIFIED after add).
		if (matched.some((c) => absentStatuses.has(c.status))) {
			return true;
		}

		// Authoritative check — do not trust status alone for tracked-looking paths.
		const headPath = relativePath.replace(/\\/g, '/');
		try {
			await execFile(this.gitExecutable, ['cat-file', '-e', `HEAD:${headPath}`], {
				cwd: root,
				maxBuffer: 1024 * 1024,
				env: process.env,
			});
			return false;
		} catch {
			return true;
		}
	}

	/** Restore working tree to HEAD for unstaged tracked changes (batched). */
	private async discardPathsToHead(
		repo: Repository,
		items: Array<{ relativePath: string; fsPath: string }>
	): Promise<void> {
		if (!items.length) {
			return;
		}
		const fsPaths = items.map((item) => item.fsPath);
		const restoreFn = (repo as Repository & { restore?: typeof repo.restore }).restore;
		if (typeof restoreFn === 'function') {
			try {
				await this.runGitApi(repo, 'restore (working tree)', this.formatPaths(fsPaths), () =>
					restoreFn.call(repo, fsPaths, { ref: 'HEAD' })
				);
				return;
			} catch {
				// Fall through to git checkout
			}
		}

		const relatives = items.map((item) => item.relativePath);
		for (const args of chunkGitArgs(['checkout', 'HEAD', '--'], relatives)) {
			await this.execGitWithIndexLockRetry(repo.rootUri.fsPath, args);
		}
	}

	private async runGitApi<T>(
		repo: Repository,
		operation: string,
		detail: string,
		fn: () => Promise<T>
	): Promise<T> {
		const repoRoot = repo.rootUri.fsPath;
		const command = detail
			? `vscode:${operation} ${detail}`
			: `vscode:${operation}`;
		logGitStart(repoRoot, command);
		const started = Date.now();
		try {
			const result = await fn();
			logGitOk(Date.now() - started);
			return result;
		} catch (err) {
			logGitFail(err, Date.now() - started);
			throw new Error(formatGitError(err));
		}
	}

	private formatPaths(paths: string[]): string {
		if (!paths.length) {
			return '';
		}
		if (paths.length === 1) {
			return paths[0];
		}
		return `${paths.length} files`;
	}

	private summarizeCommitMessage(message: string): string {
		const oneLine = message.replace(/\s+/g, ' ').trim();
		if (oneLine.length <= 80) {
			return oneLine;
		}
		return `${oneLine.slice(0, 77)}...`;
	}

	private describePush(repo: Repository): string {
		const head = repo.state.HEAD;
		const branch = head?.name ?? '(detached)';
		const upstream = head?.upstream
			? `${head.upstream.remote}/${head.upstream.name}`
			: '(no upstream)';
		return `${branch} -> ${upstream}`;
	}

	private async execGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
			const runArgs = this.withSessionProxyArgs(args);
			const command = formatGitShellCommand(runArgs);
		logGitStart(cwd, command);
		const started = Date.now();
		try {
				const { stdout, stderr } = await execFile(this.gitExecutable, runArgs, {
				cwd,
				maxBuffer: 10 * 1024 * 1024,
				env: env ? { ...process.env, ...env } : process.env,
			});
			const output = combineGitOutput(stdout, stderr);
			logGitOk(Date.now() - started, output);
		} catch (err) {
			const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
			const stderr = bufferToString(e.stderr).trim();
			const stdout = bufferToString(e.stdout).trim();
			const output = combineGitOutput(stdout, stderr);
			logGitFail(err, Date.now() - started, output);
			const gitMessage = stderr || stdout || e.message || String(err);
			if (/pathspec .+ did not match any files/i.test(gitMessage)) {
				throw new Error(`${gitMessage} (repo: ${cwd})`);
			}
			throw new Error(gitMessage);
		}
	}

	/** `git status` via vscode.git; retry briefly on a live index.lock, never delete it. */
	private async statusRepository(repo: Repository): Promise<void> {
		const maxAttempts = 6;
		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			try {
				await repo.status();
				return;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (!isIndexLockError(message) || attempt === maxAttempts) {
					return;
				}
				await sleep(40 * attempt);
			}
		}
	}

	/** Retry briefly when another git process (often VS Code's) holds index.lock. */
	private async execGitWithIndexLockRetry(
		cwd: string,
		args: string[],
		env?: NodeJS.ProcessEnv
	): Promise<void> {
		const maxAttempts = 6;
		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			try {
				await this.execGit(cwd, args, env);
				return;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (!isIndexLockError(message) || attempt === maxAttempts) {
					throw err;
				}
				await sleep(40 * attempt);
			}
		}
	}

	/**
	 * Stage relative paths in one repository.
	 * Existing files: `git add`. Missing files (tracked deletions): `git rm --ignore-unmatch`
	 * so already-staged deletions (gone from index AND disk) are a no-op instead of pathspec.
	 */
	private async stageRelativePathsInRepo(
		repoRoot: string,
		relatives: string[],
		force: boolean
	): Promise<void> {
		if (!relatives.length) {
			return;
		}
		const existing: string[] = [];
		const missing: string[] = [];
		for (const rel of relatives) {
			const fsPath = path.join(repoRoot, ...rel.split('/'));
			if (existsSync(fsPath)) {
				existing.push(rel);
			} else {
				missing.push(rel);
			}
		}
		if (existing.length) {
			const addArgs = force ? ['add', '-f', '--'] : ['add', '--'];
			for (const args of chunkGitArgs(addArgs, existing)) {
				await this.execGitWithIndexLockRetry(repoRoot, args);
			}
		}
		if (missing.length) {
			await this.stageMissingPathsAsDeletions(repoRoot, missing);
		}
	}

	/**
	 * Record working-tree deletions. `git add -- deleted` fails with pathspec once the
	 * path is already removed from the index (`D ` staged). `git rm --ignore-unmatch`
	 * stages remaining index entries and is a no-op for already-staged deletions.
	 */
	private async stageMissingPathsAsDeletions(repoRoot: string, relatives: string[]): Promise<void> {
		for (const args of chunkGitArgs(['rm', '--ignore-unmatch', '-q', '--'], relatives)) {
			await this.execGitWithIndexLockRetry(repoRoot, args);
		}
	}

	async openRollbackDiff(relativePath: string, repoRoot: string): Promise<void> {
		if (!this.api) {
			throw new Error('VS Code Git extension is not available.');
		}

		const repo = this.requireRepoByRoot(repoRoot);
		const fsPath = path.join(repo.rootUri.fsPath, relativePath);
		await this.ensureSaved(fsPath);

		const title = `${relativePath} (Rollback preview)  [F6 Previous / F7 Next]`;
		await this.openHeadWorkingDiff(repo, relativePath, fsPath, title);
	}

	private maybeShowDiffNavHint(): void {
		vscode.window.showInformationMessage(
			'Diff navigation: F6 previous change/file, F7 next change/file. Press F7 (or F6) again at file boundaries.'
		);
		this.applyDiffNavTopDecoration();
	}

	private applyDiffNavTopDecoration(): void {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return;
		}
		if (!this.diffNavDecorationType) {
			this.diffNavDecorationType = vscode.window.createTextEditorDecorationType({
				before: {
					contentText: ' F6/F7: Prev/Next change or file ',
					color: '#ffffff',
					backgroundColor: 'rgba(88, 122, 200, 0.35)',
					fontWeight: '600',
				},
			});
		}

		// Attach the label to the very first character of the document.
		const pos = new vscode.Position(0, 0);
		editor.setDecorations(this.diffNavDecorationType, [new vscode.Range(pos, pos)]);
	}

	/**
	 * Open left/right diff for HEAD vs working tree.
	 * When HEAD has no blob (new/untracked), open the working-tree file directly.
	 * Deleted tracked files use HEAD vs empty right document.
	 * @returns true when a compare editor was opened (F6/F7 apply).
	 */
	private async openHeadWorkingDiff(
		repo: Repository,
		relativePath: string,
		fsPath: string,
		title: string,
		diffOptions?: vscode.TextDocumentShowOptions
	): Promise<boolean> {
		if (!this.api) {
			throw new Error('VS Code Git extension is not available.');
		}

		const fileUri = vscode.Uri.file(fsPath);
		const workingExists = await fileExists(fsPath);
		const root = repo.rootUri.fsPath;
		const absentFromHead =
			this.isUntracked(relativePath, root) || (await this.isNewToHead(repo, relativePath));

		const showOpts: vscode.TextDocumentShowOptions = {
			preview: false,
			preserveFocus: false,
			viewColumn: vscode.ViewColumn.Active,
			...(diffOptions ?? {}),
		};

		// No version in HEAD → show file content (do not use toGitUri HEAD / empty-left diff).
		if (absentFromHead) {
			if (workingExists) {
				const doc = await vscode.workspace.openTextDocument(fileUri);
				await vscode.window.showTextDocument(doc, showOpts);
				return false;
			}
			const empty = await vscode.workspace.openTextDocument({ content: '' });
			await vscode.window.showTextDocument(empty, showOpts);
			return false;
		}

		const left = this.api.toGitUri(fileUri, 'HEAD');
		const right = workingExists
			? fileUri
			: (await vscode.workspace.openTextDocument({ content: '' })).uri;

		await vscode.commands.executeCommand('vscode.diff', left, right, title, diffOptions);
		this.maybeShowDiffNavHint();
		return true;
	}

	async getDiff(relativePath: string, staged: boolean, repoRoot?: string): Promise<DiffResult> {
		const repo = this.requireRepoByRoot(repoRoot);
		const root = repo.rootUri.fsPath;
		const fsPath = path.join(root, relativePath);

		try {
			if (staged) {
				const unified = await repo.diffIndexWithHEAD(relativePath);
				if (!unified || !unified.trim()) {
					return { path: relativePath, staged, kind: 'empty', message: 'No staged diff for this file.' };
				}
				if (Buffer.byteLength(unified, 'utf8') > MAX_DIFF_BYTES) {
					return { path: relativePath, staged, kind: 'too-large', message: 'Diff is larger than 1MB and was not rendered.' };
				}
				if (looksBinary(unified)) {
					return { path: relativePath, staged, kind: 'binary', message: 'Binary file diff is not shown.' };
				}
				return { path: relativePath, staged, kind: 'text', unified };
			}

			const workingExists = await fileExists(fsPath);
			const openDoc = vscode.workspace.textDocuments.find((d) => pathsEqual(d.uri.fsPath, fsPath));
			const useEditorText = openDoc?.isDirty === true;

			let indexText = '';
			let hasIndex = true;
			try {
				indexText = await repo.show('', relativePath);
			} catch {
				hasIndex = false;
			}

			if (!workingExists && !hasIndex && !useEditorText) {
				return { path: relativePath, staged, kind: 'missing', message: 'File no longer exists.' };
			}

			const workingText = useEditorText
				? Buffer.from(openDoc!.getText(), 'utf8')
				: workingExists
					? await fs.readFile(fsPath)
					: Buffer.alloc(0);
			if (workingExists && isBinaryBuffer(workingText)) {
				return { path: relativePath, staged, kind: 'binary', message: 'Binary file diff is not shown.' };
			}
			if (hasIndex && looksBinary(indexText)) {
				return { path: relativePath, staged, kind: 'binary', message: 'Binary file diff is not shown.' };
			}

			const workingStr = workingExists ? workingText.toString('utf8') : '';
			if (Buffer.byteLength(workingStr, 'utf8') > MAX_DIFF_BYTES || Buffer.byteLength(indexText, 'utf8') > MAX_DIFF_BYTES) {
				return { path: relativePath, staged, kind: 'too-large', message: 'File is larger than 1MB and was not rendered.' };
			}

			const oldLineCount = indexText === '' ? 0 : indexText.split(/\r?\n/).length;
			const newLineCount = workingStr === '' ? 0 : workingStr.split(/\r?\n/).length;
			if (oldLineCount > 4000 || newLineCount > 4000) {
				return {
					path: relativePath,
					staged,
					kind: 'too-large',
					message: 'File has too many lines for in-panel diff (limit 4000).',
				};
			}

			const unified = createUnifiedDiff(indexText, workingStr, relativePath);
			if (!unified.trim()) {
				return { path: relativePath, staged, kind: 'empty', message: 'No unstaged diff for this file.' };
			}
			return { path: relativePath, staged, kind: 'text', unified };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return { path: relativePath, staged, kind: 'missing', message };
		}
	}

	private collectDirtyDocuments(
		root: string,
		knownPaths: Set<string>,
		untrackedPaths: Set<string>
	): ChangeItem[] {
		const items: ChangeItem[] = [];
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.uri.scheme !== 'file' || !doc.isDirty) {
				continue;
			}
			if (!isPathInsideRoot(doc.uri.fsPath, root)) {
				continue;
			}
			const rel = path.relative(root, doc.uri.fsPath).replace(/\\/g, '/');
			if (knownPaths.has(rel.toLowerCase())) {
				continue;
			}
			items.push({
				path: rel,
				fsPath: doc.uri.fsPath,
				status: untrackedPaths.has(rel.toLowerCase()) ? '?' : 'M',
				staged: false,
				unsaved: true,
			});
		}
		return items;
	}

	private async ensureSaved(fsPath: string): Promise<void> {
		const doc = vscode.workspace.textDocuments.find((d) => pathsEqual(d.uri.fsPath, fsPath));
		if (!doc?.isDirty) {
			return;
		}
		if (await doc.save()) {
			return;
		}
		await vscode.workspace.fs.writeFile(doc.uri, Buffer.from(doc.getText(), 'utf8'));
	}

	private rememberFileUri(uri: vscode.Uri): void {
		this.lastKnownFileUri = uri;
		const repo = this.api?.getRepository(uri);
		if (!repo) {
			return;
		}
		// Focusing a workspace file resumes auto-follow for that file's repository.
		this.pinnedRepoRoot = undefined;
		this.activeRepoRoot = repo.rootUri.fsPath;
	}

	private repoForUri(uri: vscode.Uri | undefined): Repository | undefined {
		if (!this.api || !uri || uri.scheme !== 'file') {
			return undefined;
		}
		return this.api.getRepository(uri) ?? undefined;
	}

	/**
	 * Resolve repo for a path even when vscode.git has not mapped the URI yet
	 * (common for brand-new untracked files before the first status).
	 * Prefer the longest matching root so nested repos win over the parent.
	 */
	private resolveRepoForUri(uri: vscode.Uri): Repository | undefined {
		const fromApi = this.repoForUri(uri);
		if (fromApi) {
			return fromApi;
		}
		if (!this.api) {
			return undefined;
		}
		let best: Repository | undefined;
		let bestLen = -1;
		for (const repo of this.api.repositories) {
			const root = repo.rootUri.fsPath;
			if (!isPathInsideRoot(uri.fsPath, root)) {
				continue;
			}
			const len = normalizePathKey(root).length;
			if (len > bestLen) {
				best = repo;
				bestLen = len;
			}
		}
		return best;
	}

	private requireActiveRepo(): Repository {
		const repo = this.getActiveRepository();
		if (!repo) {
			throw new Error('No Git repository selected.');
		}
		return repo;
	}

	private requireRepoByRoot(repoRoot?: string): Repository {
		if (repoRoot) {
			const repo = this.api?.repositories.find((r) => pathsEqual(r.rootUri.fsPath, repoRoot));
			if (repo) {
				return repo;
			}
			// Never fall back to the active repo: that silently runs relative paths
			// (e.g. fsx/word_doc_test.go) in the wrong cwd and yields pathspec errors.
			throw new Error(`Git repository not found: ${repoRoot}`);
		}
		return this.requireActiveRepo();
	}

	private requireRepoForFsPath(fsPath: string): Repository {
		// Prefer longest-root match so deleted / brand-new paths still resolve correctly
		// in multi-root workspaces (vscode.git getRepository can miss them).
		const repo = this.resolveRepoForUri(vscode.Uri.file(fsPath));
		if (!repo) {
			throw new Error(`File is not inside a Git repository: ${fsPath}`);
		}
		return repo;
	}

	private formatRepoError(name: string, detail: string): string {
		const prefix = `[${name}] `;
		const trimmed = detail.trim();
		if (trimmed.startsWith(prefix) || trimmed.startsWith(`[${name}]`)) {
			return trimmed;
		}
		return `${prefix}${trimmed}`;
	}

	/**
	 * Normalize a repo-relative path and reject absolute / traversal paths so one
	 * repository's selection can never be applied under another repo's cwd.
	 */
	private normalizeRepoRelativePath(repoRoot: string, relativePath: string): string {
		const raw = (relativePath || '').trim();
		if (!raw) {
			throw new Error(`Empty path for repository ${repoRoot}`);
		}
		if (path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/')) {
			throw new Error(`Absolute path is not allowed for repository ${repoRoot}: ${raw}`);
		}
		const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
		if (!rel || rel === '.' || rel.split('/').some((part) => part === '..')) {
			throw new Error(`Path escapes repository ${repoRoot}: ${raw}`);
		}
		const fsPath = path.resolve(repoRoot, ...rel.split('/'));
		if (!isPathInsideRoot(fsPath, repoRoot)) {
			throw new Error(`Path escapes repository ${repoRoot}: ${raw}`);
		}
		return rel;
	}

	/** Relative path for an absolute fsPath that must remain inside the given repo. */
	private relativePathInsideRepo(repoRoot: string, fsPath: string): string {
		if (!isPathInsideRoot(fsPath, repoRoot)) {
			throw new Error(`File is outside repository ${repoRoot}: ${fsPath}`);
		}
		const rel = path.relative(repoRoot, fsPath).replace(/\\/g, '/');
		return this.normalizeRepoRelativePath(repoRoot, rel);
	}

	private bindRepositoryEvents(): void {
		this.repoDisposables.forEach((d) => d.dispose());
		this.repoDisposables = [];
		if (!this.api) {
			this.disposeGitMetadataWatchers();
			return;
		}
		for (const repo of this.listWorkspaceRepositories()) {
			this.repoDisposables.push(
				repo.state.onDidChange(() => {
					if (this.refreshSuspended > 0) {
						this.changePendingWhileSuspended = true;
						return;
					}
					this._onDidChange.fire();
				})
			);
			if (repo.onDidCommit) {
				this.repoDisposables.push(repo.onDidCommit(() => this.scheduleRefresh()));
			}
		}
		this.syncGitMetadataWatchers();
	}

	/**
	 * Watch .git HEAD / index / refs so IDEA (or git CLI) commits surface without
	 * a manual refresh. Idempotent: bindRepositoryEvents runs on every status flush.
	 */
	private syncGitMetadataWatchers(): void {
		if (!this.api) {
			this.disposeGitMetadataWatchers();
			return;
		}
		const wanted = new Map<string, string>();
		for (const repo of this.listWorkspaceRepositories()) {
			const root = repo.rootUri.fsPath;
			wanted.set(normalizePathKey(root), root);
		}
		for (const [key, disposable] of this.gitMetaWatchers) {
			if (!wanted.has(key)) {
				disposable.dispose();
				this.gitMetaWatchers.delete(key);
			}
		}
		for (const [key, root] of wanted) {
			if (this.gitMetaWatchers.has(key)) {
				continue;
			}
			this.gitMetaWatchers.set(key, this.watchGitMetadata(root));
		}
	}

	private disposeGitMetadataWatchers(): void {
		for (const disposable of this.gitMetaWatchers.values()) {
			disposable.dispose();
		}
		this.gitMetaWatchers.clear();
	}

	private watchGitMetadata(repoRoot: string): vscode.Disposable {
		const gitDir = resolveDotGitDir(repoRoot);
		if (!gitDir) {
			return new vscode.Disposable(() => undefined);
		}
		const dirs = [gitDir];
		const commonDir = resolveGitCommonDir(gitDir);
		if (commonDir && normalizePathKey(commonDir) !== normalizePathKey(gitDir)) {
			dirs.push(commonDir);
		}
		const refresh = (uri: vscode.Uri) => {
			if (isGitLockOrTempPath(uri.fsPath)) {
				return;
			}
			this.scheduleRootsStatus([repoRoot]);
		};
		const disposables: vscode.Disposable[] = [];
		for (const dir of dirs) {
			const base = vscode.Uri.file(dir);
			for (const glob of ['HEAD', 'index', 'packed-refs', 'FETCH_HEAD', 'refs/**'] as const) {
				const watcher = vscode.workspace.createFileSystemWatcher(
					new vscode.RelativePattern(base, glob)
				);
				disposables.push(
					watcher,
					watcher.onDidChange(refresh),
					watcher.onDidCreate(refresh),
					watcher.onDidDelete(refresh)
				);
			}
		}
		return vscode.Disposable.from(...disposables);
	}

	private toChangeItem(change: Change, root: string, staged: boolean): ChangeItem {
		const fsPath = change.uri.fsPath;
		return {
			path: path.relative(root, fsPath).replace(/\\/g, '/'),
			fsPath,
			status: statusLetter(change.status),
			staged,
		};
	}
}

/**
 * Decode a Git C-quoted path (core.quotepath).
 * Octal escapes are UTF-8 bytes (e.g. `\345\225\206` → 商), not Latin-1 code points.
 */
function unescapeGitPath(raw: string): string {
	const trimmed = raw.trim();
	if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		return trimmed;
	}
	const inner = trimmed.slice(1, -1);
	const bytes: number[] = [];
	for (let i = 0; i < inner.length; i += 1) {
		const ch = inner[i];
		if (ch !== '\\') {
			bytes.push(ch.charCodeAt(0) & 0xff);
			continue;
		}
		const next = inner[i + 1];
		if (next === undefined) {
			bytes.push(0x5c);
			break;
		}
		if (next === 'n') {
			bytes.push(0x0a);
			i += 1;
		} else if (next === 't') {
			bytes.push(0x09);
			i += 1;
		} else if (next === 'r') {
			bytes.push(0x0d);
			i += 1;
		} else if (next === '"' || next === '\\') {
			bytes.push(next.charCodeAt(0) & 0xff);
			i += 1;
		} else if (next >= '0' && next <= '7') {
			let oct = next;
			let consumed = 1;
			for (let j = 2; j <= 3 && i + j < inner.length; j += 1) {
				const d = inner[i + j];
				if (d < '0' || d > '7') {
					break;
				}
				oct += d;
				consumed += 1;
			}
			bytes.push(parseInt(oct, 8) & 0xff);
			i += consumed;
		} else {
			bytes.push(next.charCodeAt(0) & 0xff);
			i += 1;
		}
	}
	return Buffer.from(bytes).toString('utf8');
}

function statusLetter(status: Status): string {
	switch (status) {
		case Status.INDEX_MODIFIED:
		case Status.MODIFIED:
		case Status.TYPE_CHANGED:
		case Status.BOTH_MODIFIED:
			return 'M';
		case Status.INDEX_ADDED:
		case Status.INTENT_TO_ADD:
		case Status.ADDED_BY_US:
		case Status.ADDED_BY_THEM:
		case Status.BOTH_ADDED:
			return 'A';
		case Status.UNTRACKED:
			return '?';
		case Status.INDEX_DELETED:
		case Status.DELETED:
		case Status.DELETED_BY_US:
		case Status.DELETED_BY_THEM:
		case Status.BOTH_DELETED:
			return 'D';
		case Status.INDEX_RENAMED:
		case Status.INTENT_TO_RENAME:
			return 'R';
		case Status.INDEX_COPIED:
			return 'C';
		case Status.IGNORED:
			return 'I';
		default:
			return 'M';
	}
}

function conflictStatusLetter(status: Status): string {
	switch (status) {
		case Status.BOTH_ADDED:
		case Status.ADDED_BY_US:
		case Status.ADDED_BY_THEM:
			return 'A';
		case Status.BOTH_DELETED:
		case Status.DELETED_BY_US:
		case Status.DELETED_BY_THEM:
			return 'D';
		case Status.BOTH_MODIFIED:
		default:
			return 'C';
	}
}

function isPushRejectedError(err: unknown): boolean {
	const e = err as { gitErrorCode?: string; message?: string; stderr?: string | Buffer; stdout?: string | Buffer };
	if (
		e.gitErrorCode === GitErrorCodes.PushRejected ||
		e.gitErrorCode === 'PushRejected' ||
		e.gitErrorCode === 'ForcePushWithLeaseRejected' ||
		e.gitErrorCode === 'ForcePushWithLeaseIfIncludesRejected'
	) {
		return true;
	}
	const text = `${e.message ?? ''} ${bufferToString(e.stderr)} ${bufferToString(e.stdout)} ${String(err)}`.toLowerCase();
	return (
		text.includes('non-fast-forward') ||
		text.includes('[rejected]') ||
		text.includes('updates were rejected') ||
		text.includes('failed to push some refs') ||
		text.includes('tip of your current branch is behind') ||
		(text.includes('fetch first') && text.includes('rejected'))
	);
}

function isConflictError(err: unknown): boolean {
	const e = err as { gitErrorCode?: string; message?: string; stderr?: string };
	if (e.gitErrorCode === GitErrorCodes.Conflict || e.gitErrorCode === 'Conflict') {
		return true;
	}
	const text = `${e.message ?? ''} ${e.stderr ?? ''} ${String(err)}`.toLowerCase();
	return (
		text.includes('conflict') ||
		text.includes('you need to resolve') ||
		text.includes('fix conflict') ||
		text.includes('needs merge') ||
		text.includes('merge_head exists') ||
		text.includes('have not concluded your merge') ||
		text.includes('rebase in progress') ||
		text.includes('unmerged')
	);
}

function bufferToString(value: string | Buffer | undefined): string {
	if (!value) {
		return '';
	}
	return typeof value === 'string' ? value : value.toString('utf8');
}

function combineGitOutput(stdout: string | Buffer | undefined, stderr: string | Buffer | undefined): string {
	const parts = [bufferToString(stdout).trim(), bufferToString(stderr).trim()].filter(Boolean);
	return parts.join('\n');
}

function parseCloneProgressLine(rawLine: string): CloneProgress | undefined {
	const line = rawLine.replace(/^remote:\s*/i, '').trim();
	if (!line) {
		return undefined;
	}
	const make = (
		phase: CloneProgress['phase'],
		detail: string,
		percent?: number,
		meta?: { downloadedKB?: number; totalKB?: number; speedKBps?: number }
	): CloneProgress => ({
		phase,
		overallPercent: mapCloneOverallPercent(phase, percent),
		percent,
		downloadedKB: meta?.downloadedKB,
		totalKB: meta?.totalKB,
		speedKBps: meta?.speedKBps,
		detail: detail.trim(),
	});
	let m = /^(Enumerating|Counting) objects:\s*(\d+)%/.exec(line);
	if (m) {
		return make('counting', line, clampPercent(Number(m[2])));
	}
	m = /^Compressing objects:\s*(\d+)%/.exec(line);
	if (m) {
		return make('compressing', line, clampPercent(Number(m[1])));
	}
	m = /^Receiving objects:\s*(\d+)%/.exec(line);
	if (m) {
		const percent = clampPercent(Number(m[1]));
		const downloadedKB = parseSizeToKB(captureAmount(line));
		const speedKBps = parseSizeToKB(captureSpeed(line));
		const totalKB =
			typeof downloadedKB === 'number' && percent > 0
				? roundKB(downloadedKB / (percent / 100))
				: undefined;
		return make('receiving', line, percent, { downloadedKB, totalKB, speedKBps });
	}
	m = /^Resolving deltas:\s*(\d+)%/.exec(line);
	if (m) {
		return make('resolving', line, clampPercent(Number(m[1])));
	}
	if (/^Updating files:/i.test(line)) {
		const p = /(\d+)%/.exec(line);
		return make('updating', line, p ? clampPercent(Number(p[1])) : undefined);
	}
	if (/^Receiving objects:/i.test(line)) {
		const downloadedKB = parseSizeToKB(captureAmount(line));
		const speedKBps = parseSizeToKB(captureSpeed(line));
		return make('receiving', line, undefined, { downloadedKB, speedKBps });
	}
	if (/^Resolving deltas:/i.test(line)) {
		return make('resolving', line);
	}
	return make('other', line);
}

function clampPercent(v: number): number {
	if (!Number.isFinite(v)) {
		return 0;
	}
	return Math.max(0, Math.min(100, v));
}

function mapCloneOverallPercent(phase: CloneProgress['phase'], percent?: number): number | undefined {
	const p = typeof percent === 'number' ? clampPercent(percent) : undefined;
	switch (phase) {
		case 'counting':
			return p == null ? 2 : roundKB((p / 100) * 10);
		case 'compressing':
			return p == null ? 12 : roundKB(10 + (p / 100) * 12);
		case 'receiving':
			return p == null ? 24 : roundKB(22 + (p / 100) * 63);
		case 'resolving':
			return p == null ? 88 : roundKB(85 + (p / 100) * 13);
		case 'updating':
			return p == null ? 99 : roundKB(98 + (p / 100) * 2);
		default:
			return p;
	}
}

function captureAmount(line: string): string | undefined {
	const m = /,\s*([0-9.]+\s*[KMGT]?i?B)\s*(?:\||$)/i.exec(line);
	return m?.[1];
}

function captureSpeed(line: string): string | undefined {
	const m = /\|\s*([0-9.]+\s*[KMGT]?i?B)\/s/i.exec(line);
	return m?.[1];
}

function parseSizeToKB(raw?: string): number | undefined {
	if (!raw) {
		return undefined;
	}
	const m = /^([0-9.]+)\s*([KMGT]?i?B)$/i.exec(raw.trim());
	if (!m) {
		return undefined;
	}
	const value = Number(m[1]);
	if (!Number.isFinite(value)) {
		return undefined;
	}
	const unit = m[2].toUpperCase();
	let kb = value;
	if (unit === 'B') {
		kb = value / 1024;
	} else if (unit === 'KIB' || unit === 'KB') {
		kb = value;
	} else if (unit === 'MIB' || unit === 'MB') {
		kb = value * 1024;
	} else if (unit === 'GIB' || unit === 'GB') {
		kb = value * 1024 * 1024;
	} else if (unit === 'TIB' || unit === 'TB') {
		kb = value * 1024 * 1024 * 1024;
	}
	return roundKB(kb);
}

function roundKB(value: number): number {
	return Math.round(value * 100) / 100;
}

function dedupeByPath(items: ChangeItem[]): ChangeItem[] {
	const map = new Map<string, ChangeItem>();
	for (const item of items) {
		const key = normalizePathKey(item.path);
		map.set(key, item);
	}
	return [...map.values()];
}

function parseUpstream(
	upstream?: string,
	headUpstream?: { remote: string; name: string }
): { remote?: string; upstreamBranch?: string } {
	if (headUpstream) {
		return { remote: headUpstream.remote, upstreamBranch: headUpstream.name };
	}
	if (!upstream) {
		return {};
	}
	const slash = upstream.indexOf('/');
	if (slash > 0) {
		return {
			remote: upstream.slice(0, slash),
			upstreamBranch: upstream.slice(slash + 1),
		};
	}
	return { upstreamBranch: upstream };
}

function parsePushCommits(raw: string): PushCommitItem[] {
	if (!raw.trim()) {
		return [];
	}
	return raw.split('\n').map((line) => {
		const [hash = '', shortHash = '', subject = '', author = '', date = ''] = line.split('|');
		return { hash, shortHash, subject, author, date };
	});
}

function parseCommitNameStatus(raw: string): Array<{ path: string; status: string }> {
	if (!raw.trim()) {
		return [];
	}
	const files: Array<{ path: string; status: string }> = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		const tab = trimmed.indexOf('\t');
		if (tab < 0) {
			continue;
		}
		const statusRaw = trimmed.slice(0, tab).trim();
		const pathPart = trimmed.slice(tab + 1).trim();
		if (!pathPart) {
			continue;
		}
		// Renames: R100\told\tnew — unescape before normalizing separators, otherwise
		// Git's `\345\225\206` (UTF-8 octal for 中文) becomes fake path segments `345/225/206`.
		const paths = pathPart.split('\t').filter(Boolean);
		const filePath = unescapeGitPath(paths[paths.length - 1] || pathPart).replace(/\\/g, '/');
		const status = statusRaw.charAt(0) || 'M';
		files.push({ path: filePath, status });
	}
	return files;
}

function parseMultiRepoCommitMessage(message: string): Map<string, string> {
	const map = new Map<string, string>();
	const lines = message.replace(/\r\n/g, '\n').split('\n');
	let currentRootKey = '';
	let currentBody: string[] = [];

	const flush = () => {
		if (!currentRootKey) {
			return;
		}
		const text = currentBody.join('\n').trim();
		if (text) {
			map.set(currentRootKey, text);
		}
	};

	for (const line of lines) {
		const header = line.match(/^###\s+\[[^\]]+]\s+\((.+)\)\s*$/);
		if (header) {
			flush();
			currentRootKey = normalizePathKey(header[1].trim());
			currentBody = [];
			continue;
		}
		if (currentRootKey) {
			currentBody.push(line);
		}
	}
	flush();
	return map;
}

function parseCommitLog(raw: string): CommitLogItem[] {
	if (!raw.trim()) {
		return [];
	}
	return raw
		.split('\x1e')
		.map((record) => record.replace(/^\r?\n/, '').replace(/\s+$/u, ''))
		.filter((record) => record.trim())
		.map((record) => {
			const parts = record.split('\x1f');
			const hash = parts[0] || '';
			const shortHash = parts[1] || '';
			const subject = parts[2] || '';
			const author = parts[3] || '';
			const date = parts[4] || '';
			const refs = (parts[5] || '').trim();
			const message = (parts.slice(6).join('\x1f') || subject).replace(/\s+$/u, '');
			return {
				hash,
				shortHash,
				subject,
				message,
				author,
				date,
				refs: refs || undefined,
			};
		});
}

function pathsEqual(a: string, b: string): boolean {
	return normalizePathKey(a) === normalizePathKey(b);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePathKey(p: string): string {
	const normalized = p.replace(/\\/g, '/');
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(fsPath: string, root: string): boolean {
	const fileKey = normalizePathKey(fsPath);
	const rootKey = normalizePathKey(root).replace(/\/$/, '');
	return fileKey === rootKey || fileKey.startsWith(`${rootKey}/`);
}

/** Skip .git internals so status/index writes do not re-trigger our watchers. */
function isGitInternalPath(fsPath: string): boolean {
	const normalized = fsPath.replace(/\\/g, '/');
	return /(?:^|\/)\.git(?:\/|$)/.test(normalized);
}

/** Live Git lock/temp files — never treat as a status signal, and never delete them. */
function isGitLockOrTempPath(fsPath: string): boolean {
	const base = path.basename(fsPath);
	return base.endsWith('.lock') || base.endsWith('.tmp');
}

/**
 * .git files that mean another client changed repo state (commit / fetch / branch).
 * Excludes objects, logs, and *.lock (index.lock must be waited out, not deleted).
 */
function isGitStatusMetadataPath(fsPath: string): boolean {
	if (isGitLockOrTempPath(fsPath)) {
		return false;
	}
	const normalized = fsPath.replace(/\\/g, '/');
	if (
		/(?:^|\/)\.git\/(?:worktrees\/[^/]+\/)?(HEAD|index|packed-refs|FETCH_HEAD)$/i.test(
			normalized
		)
	) {
		return true;
	}
	return /(?:^|\/)\.git\/(?:worktrees\/[^/]+\/)?refs\//i.test(normalized);
}

/** `.git` directory, or the gitdir pointed to by a worktree `.git` file. */
function resolveDotGitDir(repoRoot: string): string | undefined {
	const dotGit = path.join(repoRoot, '.git');
	try {
		const stat = statSync(dotGit);
		if (stat.isDirectory()) {
			return dotGit;
		}
		if (!stat.isFile()) {
			return undefined;
		}
		const text = readFileSync(dotGit, 'utf8');
		const match = /^\s*gitdir:\s*(.+)\s*$/m.exec(text);
		if (!match) {
			return undefined;
		}
		const gitDir = match[1].trim();
		return path.isAbsolute(gitDir) ? gitDir : path.resolve(repoRoot, gitDir);
	} catch {
		return undefined;
	}
}

/** Worktree git dirs store refs in the main `.git` via `commondir`. */
function resolveGitCommonDir(gitDir: string): string | undefined {
	const commondirFile = path.join(gitDir, 'commondir');
	if (!existsSync(commondirFile)) {
		return undefined;
	}
	try {
		const raw = readFileSync(commondirFile, 'utf8').trim();
		if (!raw) {
			return undefined;
		}
		return path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
	} catch {
		return undefined;
	}
}

/** Create/delete/.gitignore-style paths may change the ignored list. */
function pathNeedsIgnoredRefresh(fsPath: string): boolean {
	const base = path.basename(fsPath);
	if (base === '.gitignore' || base === '.ignore') {
		return true;
	}
	const normalized = fsPath.replace(/\\/g, '/');
	return normalized.endsWith('/.git/info/exclude');
}

async function fileExists(fsPath: string): Promise<boolean> {
	try {
		await fs.access(fsPath);
		return true;
	} catch {
		return false;
	}
}

function isBinaryBuffer(buf: Buffer): boolean {
	const len = Math.min(buf.length, 8000);
	for (let i = 0; i < len; i++) {
		if (buf[i] === 0) {
			return true;
		}
	}
	return false;
}

function looksBinary(text: string): boolean {
	return text.includes('\u0000');
}

/** Minimal unified diff for unstaged (index vs working tree). */
function createUnifiedDiff(oldText: string, newText: string, filePath: string): string {
	const oldLines = oldText === '' ? [] : oldText.split(/\r?\n/);
	const newLines = newText === '' ? [] : newText.split(/\r?\n/);
	// Drop trailing empty line caused by split on final newline
	if (oldText.endsWith('\n') || oldText.endsWith('\r\n')) {
		if (oldLines[oldLines.length - 1] === '') {
			oldLines.pop();
		}
	}
	if (newText.endsWith('\n') || newText.endsWith('\r\n')) {
		if (newLines[newLines.length - 1] === '') {
			newLines.pop();
		}
	}

	const lcs = computeLcs(oldLines, newLines);
	const hunks: string[] = [];
	let i = 0;
	let j = 0;
	let k = 0;

	type Op = { type: 'equal' | 'remove' | 'add'; line: string };
	const ops: Op[] = [];
	while (i < oldLines.length || j < newLines.length) {
		if (k < lcs.length && i < oldLines.length && oldLines[i] === lcs[k] && j < newLines.length && newLines[j] === lcs[k]) {
			ops.push({ type: 'equal', line: oldLines[i] });
			i++;
			j++;
			k++;
		} else if (j < newLines.length && (k >= lcs.length || newLines[j] !== lcs[k])) {
			ops.push({ type: 'add', line: newLines[j] });
			j++;
		} else if (i < oldLines.length && (k >= lcs.length || oldLines[i] !== lcs[k])) {
			ops.push({ type: 'remove', line: oldLines[i] });
			i++;
		} else {
			break;
		}
	}

	if (!ops.some((o) => o.type !== 'equal')) {
		return '';
	}

	hunks.push(`diff --git a/${filePath} b/${filePath}`);
	hunks.push(`--- a/${filePath}`);
	hunks.push(`+++ b/${filePath}`);

	// Single hunk covering whole file for MVP simplicity
	const oldCount = oldLines.length;
	const newCount = newLines.length;
	hunks.push(`@@ -1,${oldCount || 0} +1,${newCount || 0} @@`);
	for (const op of ops) {
		if (op.type === 'equal') {
			hunks.push(` ${op.line}`);
		} else if (op.type === 'remove') {
			hunks.push(`-${op.line}`);
		} else {
			hunks.push(`+${op.line}`);
		}
	}
	return hunks.join('\n');
}

function computeLcs(a: string[], b: string[]): string[] {
	const n = a.length;
	const m = b.length;
	// Cap LCS matrix for very large files — caller already size-checks content
	const dp: number[][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			if (a[i] === b[j]) {
				dp[i][j] = dp[i + 1][j + 1] + 1;
			} else {
				dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
			}
		}
	}
	const result: string[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			result.push(a[i]);
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return result;
}

export function isValidTagName(name: string): boolean {
	if (!name || name.includes('..') || name.startsWith('-') || name.endsWith('.')) {
		return false;
	}
	return /^[^\s~^:?*[\]\\]+$/.test(name);
}

/**
 * If tag starts with `v` and ends with digits, return the same tag with the
 * trailing number incremented (e.g. `v1.0.3` → `v1.0.4`). Otherwise undefined.
 */
export function bumpTrailingVTag(tagName: string | undefined): string | undefined {
	const name = tagName?.trim();
	if (!name || !name.startsWith('v')) {
		return undefined;
	}
	const match = /^(.*)(\d+)$/.exec(name);
	if (!match) {
		return undefined;
	}
	const next = `${match[1]}${Number(match[2]) + 1}`;
	return isValidTagName(next) ? next : undefined;
}

function isIndexLockError(message: string): boolean {
	return /index\.lock/i.test(message) || /Another git process seems to be running/i.test(message);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Keep git argv under typical Windows CreateProcess length limits. */
function chunkGitArgs(baseArgs: string[], pathArgs: string[], maxLen = 7000): string[][] {
	if (!pathArgs.length) {
		return [];
	}
	const chunks: string[][] = [];
	let current = [...baseArgs];
	let len = current.reduce((sum, part) => sum + part.length + 1, 0);
	for (const pathArg of pathArgs) {
		const add = pathArg.length + 1;
		if (current.length > baseArgs.length && len + add > maxLen) {
			chunks.push(current);
			current = [...baseArgs];
			len = current.reduce((sum, part) => sum + part.length + 1, 0);
		}
		current.push(pathArg);
		len += add;
	}
	if (current.length > baseArgs.length) {
		chunks.push(current);
	}
	return chunks;
}
