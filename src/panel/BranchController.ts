import * as path from 'path';
import * as vscode from 'vscode';
import {
	BranchOpResult,
	BranchService,
	RemoteBranchInfo,
	RepoBranchesSnapshot,
} from '../git/BranchService';
import { ConflictService } from '../git/ConflictService';
import { GitService, WorkspaceRepoMeta } from '../git/GitService';
import { showTimedInfoMessage } from '../ui/notify';
import { ConflictsDialogProvider } from './ConflictsDialogProvider';

const SYNC_CONTROL_KEY = 'pinkHunkGit.branches.syncControl';
const RECENT_BRANCHES_KEY = 'pinkHunkGit.branches.recent';
const MAX_RECENT_BRANCHES = 5;

type BranchQuickPickItem = vscode.QuickPickItem & {
	action?:
		| 'conflicts'
		| 'new-branch'
		| 'fetch-all'
		| 'toggle-sync'
		| 'switch-scope'
		| 'local-branch'
		| 'remote-branch';
	branchName?: string;
	isCurrent?: boolean;
	remoteInfo?: RemoteBranchInfo;
};

type BranchActionItem = vscode.QuickPickItem & {
	id:
		| 'back'
		| 'checkout'
		| 'new-from'
		| 'checkout-rebase'
		| 'compare'
		| 'merge'
		| 'rebase-onto'
		| 'rename'
		| 'delete'
		| 'push'
		| 'update';
};

export class BranchController {
	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly git: GitService,
		private readonly branchService: BranchService,
		private readonly conflictService: ConflictService,
		private readonly conflictsDialog: ConflictsDialogProvider
	) {}

	async openBranchesPopup(preferredRepoRoot?: string): Promise<void> {
		const allRepos = this.git.getWorkspaceRepositoriesMeta();
		if (!allRepos.length) {
			vscode.window.showWarningMessage('No Git repositories detected in the current workspace.');
			return;
		}

		const isMultiRepo = allRepos.length > 1;
		let scopeRoot: string | 'all';
		if (!isMultiRepo) {
			scopeRoot = allRepos[0].rootPath;
		} else if (preferredRepoRoot) {
			scopeRoot = preferredRepoRoot;
		} else if (this.getSyncControl()) {
			scopeRoot = 'all';
		} else {
			scopeRoot = allRepos.find((r) => r.isActive)?.rootPath ?? allRepos[0].rootPath;
		}

		await this.showBranchesMenu(allRepos, scopeRoot);
	}

	private async showBranchesMenu(
		allRepos: WorkspaceRepoMeta[],
		scopeRoot: string | 'all'
	): Promise<void> {
		const isMultiRepo = allRepos.length > 1;
		const targetRepos =
			scopeRoot === 'all'
				? allRepos
				: allRepos.filter((r) => samePath(r.rootPath, scopeRoot));
		if (!targetRepos.length) {
			return;
		}

		const [snapshots, conflictCount] = await Promise.all([
			Promise.all(
				targetRepos.map((r) => this.branchService.listBranches(r.rootPath, r.name))
			),
			this.conflictService.getTotalConflictCount().catch(() => 0),
		]);

		const syncEnabled = this.getSyncControl();
		const scopeLabel =
			scopeRoot === 'all'
				? `All Repositories (${targetRepos.length})`
				: targetRepos[0].name;

		const items: BranchQuickPickItem[] = [];

		if (conflictCount > 0) {
			items.push({
				label: `$(warning) Resolve Conflicts (${conflictCount})...`,
				description: 'Open IDEA-style Conflicts dialog',
				action: 'conflicts',
			});
			items.push({ label: 'Actions', kind: vscode.QuickPickItemKind.Separator });
		}

		items.push({
			label: '$(add) New Branch...',
			description: scopeRoot === 'all' ? 'Create in all repositories' : `In ${targetRepos[0].name}`,
			action: 'new-branch',
		});
		items.push({
			label: '$(cloud-download) Fetch All',
			description: 'git fetch --all --prune',
			action: 'fetch-all',
		});

		if (isMultiRepo) {
			items.push({
				label: `$(repo-sync) Synchronous Branch Control: ${syncEnabled ? 'ON' : 'OFF'}`,
				description: syncEnabled ? 'Operations apply to all repos' : 'Single repo mode',
				action: 'toggle-sync',
			});
			items.push({
				label: `$(repo) Repository Scope: ${scopeLabel}`,
				description: 'Switch target repository',
				action: 'switch-scope',
			});
		}

		const localAgg = this.aggregateLocalBranches(snapshots);
		const remoteAgg = this.aggregateRemoteBranches(snapshots);

		const recentNames = this.getRecentBranches();
		const recentItems: BranchQuickPickItem[] = [];
		for (const recentName of recentNames) {
			const match = localAgg.find((b) => b.name === recentName && !b.allCurrent);
			if (!match) {
				continue;
			}
			recentItems.push(this.toLocalQuickPickItem(match, targetRepos.length));
		}
		if (recentItems.length) {
			items.push({ label: 'Recent', kind: vscode.QuickPickItemKind.Separator });
			items.push(...recentItems);
		}

		if (localAgg.length) {
			items.push({ label: 'Local', kind: vscode.QuickPickItemKind.Separator });
			for (const b of localAgg) {
				items.push(this.toLocalQuickPickItem(b, targetRepos.length));
			}
		}

		if (remoteAgg.length) {
			items.push({ label: 'Remote', kind: vscode.QuickPickItemKind.Separator });
			for (const r of remoteAgg) {
				const repoBadge =
					targetRepos.length > 1 ? ` (${r.repoCount}/${targetRepos.length} repos)` : '';
				items.push({
					label: `$(cloud) ${r.info.fullName}`,
					description: `${r.info.commit}${repoBadge}`,
					detail: r.info.subject,
					action: 'remote-branch',
					branchName: r.info.fullName,
					remoteInfo: r.info,
				});
			}
		}

		const picked = await vscode.window.showQuickPick(items, {
			title: `Git Branches — ${scopeLabel}`,
			placeHolder: 'Type to search branches or select an action…',
			matchOnDescription: true,
			matchOnDetail: false,
		});

		if (!picked || !picked.action) {
			return;
		}

		switch (picked.action) {
			case 'conflicts':
				await this.conflictsDialog.show();
				return;
			case 'toggle-sync': {
				const nextSync = !syncEnabled;
				await this.setSyncControl(nextSync);
				const nextScope = nextSync
					? 'all'
					: (allRepos.find((r) => r.isActive)?.rootPath ?? allRepos[0].rootPath);
				await this.showBranchesMenu(allRepos, nextScope);
				return;
			}
			case 'switch-scope': {
				const nextScope = await this.pickRepositoryScope(allRepos, scopeRoot);
				if (nextScope !== undefined) {
					await this.showBranchesMenu(allRepos, nextScope);
				}
				return;
			}
			case 'fetch-all':
				await this.handleFetchAll(targetRepos);
				return;
			case 'new-branch':
				await this.handleCreateBranch(targetRepos, undefined);
				return;
			case 'local-branch':
				if (picked.branchName) {
					await this.showLocalBranchActions(
						allRepos,
						scopeRoot,
						targetRepos,
						snapshots,
						picked.branchName,
						!!picked.isCurrent
					);
				}
				return;
			case 'remote-branch':
				if (picked.remoteInfo) {
					await this.showRemoteBranchActions(
						allRepos,
						scopeRoot,
						targetRepos,
						snapshots,
						picked.remoteInfo
					);
				}
				return;
		}
	}

	private async pickRepositoryScope(
		allRepos: WorkspaceRepoMeta[],
		currentScope: string | 'all'
	): Promise<string | 'all' | undefined> {
		const items: Array<vscode.QuickPickItem & { scope: string | 'all' }> = [
			{
				label: `${currentScope === 'all' ? '$(check) ' : ''}All Repositories`,
				description: `${allRepos.length} repositories`,
				scope: 'all',
			},
			...allRepos.map((repo) => ({
				label: `${currentScope !== 'all' && samePath(currentScope, repo.rootPath) ? '$(check) ' : ''}${repo.name}`,
				description: repo.branch ?? '(detached)',
				scope: repo.rootPath,
			})),
		];
		const picked = await vscode.window.showQuickPick(items, {
			title: 'Select Repository Scope',
			placeHolder: 'Choose one repository or all repositories…',
		});
		return picked?.scope;
	}

	private async showLocalBranchActions(
		allRepos: WorkspaceRepoMeta[],
		scopeRoot: string | 'all',
		targetRepos: WorkspaceRepoMeta[],
		snapshots: RepoBranchesSnapshot[],
		branchName: string,
		isCurrent: boolean
	): Promise<void> {
		const matchingSnapshots = snapshots.filter((s) =>
			s.local.some((b) => b.name === branchName)
		);
		const currentLabel =
			matchingSnapshots.length === 1
				? (matchingSnapshots[0].currentBranch ?? 'HEAD')
				: 'current';

		const actions: BranchActionItem[] = [
			{ id: 'back', label: '$(arrow-left) Back to Branches' },
		];

		if (isCurrent) {
			actions.push(
				{ id: 'new-from', label: `$(add) New Branch from '${branchName}'...` },
				{ id: 'rename', label: `$(edit) Rename '${branchName}'...` },
				{ id: 'push', label: '$(cloud-upload) Push...' },
				{ id: 'update', label: '$(sync) Update Project (Pull)...' }
			);
		} else {
			actions.push(
				{ id: 'checkout', label: '$(git-branch) Checkout' },
				{ id: 'new-from', label: `$(add) New Branch from '${branchName}'...` },
				{
					id: 'checkout-rebase',
					label: `$(git-pull-request) Checkout and Rebase onto '${currentLabel}'`,
				},
				{ id: 'compare', label: `$(diff) Compare with '${currentLabel}'` },
				{ id: 'merge', label: `$(git-merge) Merge '${branchName}' into '${currentLabel}'` },
				{ id: 'rebase-onto', label: `$(git-compare) Rebase '${currentLabel}' onto '${branchName}'` },
				{ id: 'rename', label: `$(edit) Rename '${branchName}'...` },
				{ id: 'delete', label: '$(trash) Delete' }
			);
		}

		const picked = await vscode.window.showQuickPick(actions, {
			title: `${branchName} — ${matchingSnapshots.length} repo(s)`,
			placeHolder: `Choose action for local branch '${branchName}'…`,
		});
		if (!picked) {
			return;
		}
		if (picked.id === 'back') {
			await this.showBranchesMenu(allRepos, scopeRoot);
			return;
		}

		const matchingRepos = targetRepos.filter((r) =>
			matchingSnapshots.some((s) => samePath(s.repoRoot, r.rootPath))
		);

		switch (picked.id) {
			case 'checkout':
				await this.runBatchRepoOp(
					matchingRepos,
					`Checking out '${branchName}'`,
					(repo) => this.branchService.checkoutLocalBranch(repo.rootPath, branchName, false),
					(repo) => this.branchService.checkoutLocalBranch(repo.rootPath, branchName, true)
				);
				await this.recordRecentBranch(branchName);
				break;
			case 'new-from':
				await this.handleCreateBranch(matchingRepos, branchName);
				break;
			case 'checkout-rebase':
				await this.runBatchRepoOp(
					matchingRepos,
					`Checkout '${branchName}' & Rebase`,
					(repo) => {
						const snap = matchingSnapshots.find((s) => samePath(s.repoRoot, repo.rootPath));
						const onto = snap?.currentBranch ?? 'HEAD';
						return this.branchService.checkoutAndRebaseOnto(
							repo.rootPath,
							repo.name,
							branchName,
							onto,
							false
						);
					},
					(repo) => {
						const snap = matchingSnapshots.find((s) => samePath(s.repoRoot, repo.rootPath));
						const onto = snap?.currentBranch ?? 'HEAD';
						return this.branchService.checkoutAndRebaseOnto(
							repo.rootPath,
							repo.name,
							branchName,
							onto,
							true
						);
					}
				);
				await this.recordRecentBranch(branchName);
				break;
			case 'compare':
				await this.handleCompare(matchingSnapshots, branchName);
				break;
			case 'merge':
				await this.runBatchRepoOp(
					matchingRepos,
					`Merging '${branchName}'`,
					(repo) => this.branchService.mergeBranch(repo.rootPath, repo.name, branchName)
				);
				break;
			case 'rebase-onto':
				await this.runBatchRepoOp(
					matchingRepos,
					`Rebasing onto '${branchName}'`,
					(repo) => this.branchService.rebaseOnto(repo.rootPath, repo.name, branchName)
				);
				break;
			case 'rename':
				await this.handleRenameBranch(matchingRepos, branchName);
				break;
			case 'delete':
				await this.handleDeleteLocalBranch(matchingRepos, branchName);
				break;
			case 'push':
				await vscode.commands.executeCommand('copyIdeaGitUi.openPush');
				break;
			case 'update':
				await vscode.commands.executeCommand('copyIdeaGitUi.updateAllRepositories');
				break;
		}
	}

	private async showRemoteBranchActions(
		allRepos: WorkspaceRepoMeta[],
		scopeRoot: string | 'all',
		targetRepos: WorkspaceRepoMeta[],
		snapshots: RepoBranchesSnapshot[],
		remoteInfo: RemoteBranchInfo
	): Promise<void> {
		const matchingSnapshots = snapshots.filter((s) =>
			s.remote.some((r) => r.fullName === remoteInfo.fullName)
		);
		const currentLabel =
			matchingSnapshots.length === 1
				? (matchingSnapshots[0].currentBranch ?? 'HEAD')
				: 'current';

		const actions: BranchActionItem[] = [
			{ id: 'back', label: '$(arrow-left) Back to Branches' },
			{ id: 'checkout', label: `$(git-branch) Checkout (track '${remoteInfo.shortName}')` },
			{ id: 'new-from', label: `$(add) New Branch from '${remoteInfo.fullName}'...` },
			{ id: 'compare', label: `$(diff) Compare with '${currentLabel}'` },
			{
				id: 'merge',
				label: `$(git-merge) Merge '${remoteInfo.fullName}' into '${currentLabel}'`,
			},
			{
				id: 'rebase-onto',
				label: `$(git-compare) Rebase '${currentLabel}' onto '${remoteInfo.fullName}'`,
			},
			{ id: 'delete', label: '$(trash) Delete Remote Branch' },
		];

		const picked = await vscode.window.showQuickPick(actions, {
			title: `${remoteInfo.fullName} — ${matchingSnapshots.length} repo(s)`,
			placeHolder: `Choose action for remote branch '${remoteInfo.fullName}'…`,
		});
		if (!picked) {
			return;
		}
		if (picked.id === 'back') {
			await this.showBranchesMenu(allRepos, scopeRoot);
			return;
		}

		const matchingRepos = targetRepos.filter((r) =>
			matchingSnapshots.some((s) => samePath(s.repoRoot, r.rootPath))
		);

		switch (picked.id) {
			case 'checkout':
				await this.runBatchRepoOp(
					matchingRepos,
					`Checking out '${remoteInfo.fullName}'`,
					(repo) =>
						this.branchService.checkoutRemoteBranch(
							repo.rootPath,
							remoteInfo.fullName,
							remoteInfo.shortName,
							false
						),
					(repo) =>
						this.branchService.checkoutRemoteBranch(
							repo.rootPath,
							remoteInfo.fullName,
							remoteInfo.shortName,
							true
						)
				);
				await this.recordRecentBranch(remoteInfo.shortName);
				break;
			case 'new-from':
				await this.handleCreateBranch(matchingRepos, remoteInfo.fullName);
				break;
			case 'compare':
				await this.handleCompare(matchingSnapshots, remoteInfo.fullName);
				break;
			case 'merge':
				await this.runBatchRepoOp(
					matchingRepos,
					`Merging '${remoteInfo.fullName}'`,
					(repo) => this.branchService.mergeBranch(repo.rootPath, repo.name, remoteInfo.fullName)
				);
				break;
			case 'rebase-onto':
				await this.runBatchRepoOp(
					matchingRepos,
					`Rebasing onto '${remoteInfo.fullName}'`,
					(repo) => this.branchService.rebaseOnto(repo.rootPath, repo.name, remoteInfo.fullName)
				);
				break;
			case 'delete':
				await this.handleDeleteRemoteBranch(matchingRepos, remoteInfo);
				break;
		}
	}

	private async handleCreateBranch(
		repos: WorkspaceRepoMeta[],
		startPoint?: string
	): Promise<void> {
		if (!repos.length) {
			return;
		}

		const name = await vscode.window.showInputBox({
			title: startPoint ? `New Branch from '${startPoint}'` : 'New Branch',
			prompt:
				repos.length > 1
					? `Enter new branch name (applies to ${repos.length} repositories)`
					: `Enter new branch name for ${repos[0].name}`,
			placeHolder: 'feature/my-branch',
			validateInput: (value) => {
				const trimmed = value.trim();
				if (!trimmed) {
					return 'Branch name is required.';
				}
				if (/\s/.test(trimmed)) {
					return 'Branch name cannot contain whitespace.';
				}
				return undefined;
			},
		});
		if (!name?.trim()) {
			return;
		}
		const trimmed = name.trim();
		const valid = await this.branchService.validateBranchName(repos[0].rootPath, trimmed);
		if (!valid) {
			vscode.window.showErrorMessage(`Invalid Git branch name: '${trimmed}'.`);
			return;
		}

		await this.runBatchRepoOp(
			repos,
			`Creating branch '${trimmed}'`,
			(repo) => this.branchService.createBranch(repo.rootPath, trimmed, startPoint, true, false),
			(repo) => this.branchService.createBranch(repo.rootPath, trimmed, startPoint, true, true)
		);
		await this.recordRecentBranch(trimmed);
	}

	private async handleRenameBranch(repos: WorkspaceRepoMeta[], oldName: string): Promise<void> {
		const newName = await vscode.window.showInputBox({
			title: `Rename Branch '${oldName}'`,
			value: oldName,
			prompt: 'Enter the new branch name',
			validateInput: (value) => {
				const trimmed = value.trim();
				if (!trimmed) {
					return 'Branch name is required.';
				}
				if (trimmed === oldName) {
					return 'New name must be different.';
				}
				if (/\s/.test(trimmed)) {
					return 'Branch name cannot contain whitespace.';
				}
				return undefined;
			},
		});
		if (!newName?.trim()) {
			return;
		}
		await this.runBatchRepoOp(repos, `Renaming '${oldName}'`, (repo) =>
			this.branchService.renameBranch(repo.rootPath, oldName, newName.trim())
		);
	}

	private async handleDeleteLocalBranch(
		repos: WorkspaceRepoMeta[],
		branchName: string
	): Promise<void> {
		const unmergedFailures: Array<{ repo: WorkspaceRepoMeta; error: string }> = [];
		const succeeded: string[] = [];
		const otherFailures: string[] = [];

		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Deleting branch '${branchName}'`,
				cancellable: false,
			},
			async (progress) => {
				for (let i = 0; i < repos.length; i += 1) {
					const repo = repos[i];
					progress.report({ message: `${repo.name} (${i + 1}/${repos.length})` });
					const res = await this.branchService.deleteLocalBranch(repo.rootPath, branchName, false);
					if (res.status === 'ok') {
						succeeded.push(repo.name);
					} else if (
						res.status === 'failed' &&
						/not fully merged/i.test(res.message)
					) {
						unmergedFailures.push({ repo, error: res.message });
					} else if (res.status === 'failed') {
						otherFailures.push(`${repo.name}: ${res.message}`);
					}
				}
			}
		);

		if (unmergedFailures.length) {
			const repoList = unmergedFailures.map((f) => f.repo.name).join(', ');
			const choice = await vscode.window.showWarningMessage(
				`Branch '${branchName}' is not fully merged in: ${repoList}. Force delete (-D)?`,
				{ modal: true },
				'Force Delete (-D)'
			);
			if (choice === 'Force Delete (-D)') {
				for (const item of unmergedFailures) {
					const res = await this.branchService.deleteLocalBranch(
						item.repo.rootPath,
						branchName,
						true
					);
					if (res.status === 'ok') {
						succeeded.push(item.repo.name);
					} else if (res.status === 'failed') {
						otherFailures.push(`${item.repo.name}: ${res.message}`);
					}
				}
			}
		}

		if (otherFailures.length) {
			vscode.window.showWarningMessage(
				`Delete '${branchName}' finished: ${succeeded.length} succeeded, ${otherFailures.length} failed.\n${otherFailures.join('\n')}`,
				{ modal: true }
			);
		} else if (succeeded.length) {
			showTimedInfoMessage(`Deleted branch '${branchName}' in ${succeeded.join(', ')}.`);
		}
	}

	private async handleDeleteRemoteBranch(
		repos: WorkspaceRepoMeta[],
		remoteInfo: RemoteBranchInfo
	): Promise<void> {
		const repoList = repos.map((r) => r.name).join(', ');
		const choice = await vscode.window.showWarningMessage(
			`Delete remote branch '${remoteInfo.fullName}' from ${repoList}? This cannot be undone.`,
			{ modal: true },
			'Delete Remote Branch'
		);
		if (choice !== 'Delete Remote Branch') {
			return;
		}
		await this.runBatchRepoOp(repos, `Deleting remote '${remoteInfo.fullName}'`, (repo) =>
			this.branchService.deleteRemoteBranch(
				repo.rootPath,
				remoteInfo.remote,
				remoteInfo.shortName
			)
		);
	}

	private async handleFetchAll(repos: WorkspaceRepoMeta[]): Promise<void> {
		const result = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: 'Fetching all remotes…',
				cancellable: false,
			},
			() => this.branchService.fetchAll(repos)
		);

		if (!result.failed.length) {
			showTimedInfoMessage(`Fetched ${result.succeeded.length} repository(ies).`);
			return;
		}
		const details = result.failed.map((f) => `${f.repo}: ${f.error}`).join('\n');
		vscode.window.showWarningMessage(
			`Fetch finished: ${result.succeeded.length} succeeded, ${result.failed.length} failed.\n${details}`,
			{ modal: true }
		);
	}

	private async handleCompare(
		matchingSnapshots: RepoBranchesSnapshot[],
		targetRef: string
	): Promise<void> {
		if (!matchingSnapshots.length) {
			return;
		}

		let targetSnap = matchingSnapshots[0];
		if (matchingSnapshots.length > 1) {
			const picked = await vscode.window.showQuickPick(
				matchingSnapshots.map((s) => ({
					label: s.repoName,
					description: `${s.currentBranch ?? 'HEAD'} vs ${targetRef}`,
					snap: s,
				})),
				{ title: `Select repository to compare with '${targetRef}'` }
			);
			if (!picked) {
				return;
			}
			targetSnap = picked.snap;
		}

		const currentRef = targetSnap.currentBranch ?? 'HEAD';
		const compare = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Comparing ${currentRef} with ${targetRef}…`,
			},
			() => this.branchService.compareWithCurrent(targetSnap.repoRoot, currentRef, targetRef)
		);

		type ComparePickItem = vscode.QuickPickItem & { filePath?: string };
		const items: ComparePickItem[] = [];

		if (!compare.changedFiles.length && !compare.commitsOnlyInTarget.length) {
			showTimedInfoMessage(`'${targetRef}' has no differences from '${currentRef}'.`);
			return;
		}

		if (compare.changedFiles.length) {
			items.push({
				label: `Changed Files (${compare.changedFiles.length}) — click to open Diff`,
				kind: vscode.QuickPickItemKind.Separator,
			});
			for (const file of compare.changedFiles) {
				items.push({
					label: `$(file-code) ${path.basename(file.path)}`,
					description: `${file.status}  ${path.dirname(file.path) === '.' ? '' : path.dirname(file.path)}`,
					filePath: file.path,
				});
			}
		}

		if (compare.commitsOnlyInTarget.length) {
			items.push({
				label: `Commits only in ${targetRef} (${compare.commitsOnlyInTarget.length})`,
				kind: vscode.QuickPickItemKind.Separator,
			});
			for (const c of compare.commitsOnlyInTarget) {
				items.push({
					label: `$(git-commit) ${c.shortHash}  ${c.subject}`,
					description: `${c.author} • ${c.date}`,
				});
			}
		}

		const picked = await vscode.window.showQuickPick(items, {
			title: `Compare ${targetSnap.repoName}: ${currentRef} ↔ ${targetRef}`,
			placeHolder: 'Select a changed file to view side-by-side Diff…',
			matchOnDescription: true,
		});

		if (!picked?.filePath) {
			return;
		}

		const fullPath = path.join(targetSnap.repoRoot, picked.filePath);
		const leftUri = this.git.toGitUriForRef(fullPath, currentRef);
		const rightUri = this.git.toGitUriForRef(fullPath, targetRef);
		if (!leftUri || !rightUri) {
			vscode.window.showWarningMessage('Git diff URI provider is unavailable.');
			return;
		}
		await vscode.commands.executeCommand(
			'vscode.diff',
			leftUri,
			rightUri,
			`${path.basename(picked.filePath)} (${currentRef} ↔ ${targetRef})`
		);
	}

	private async runBatchRepoOp(
		repos: WorkspaceRepoMeta[],
		title: string,
		op: (repo: WorkspaceRepoMeta) => Promise<BranchOpResult>,
		smartOp?: (repo: WorkspaceRepoMeta) => Promise<BranchOpResult>
	): Promise<void> {
		if (!repos.length) {
			return;
		}

		const succeeded: string[] = [];
		const failed: string[] = [];
		const dirtyRepos: WorkspaceRepoMeta[] = [];

		let firstConflictRepo = await vscode.window.withProgress<string | undefined>(
			{
				location: vscode.ProgressLocation.Notification,
				title,
				cancellable: false,
			},
			async (progress) => {
				let conflictRepo: string | undefined;
				for (let i = 0; i < repos.length; i += 1) {
					const repo = repos[i];
					progress.report({ message: `${repo.name} (${i + 1}/${repos.length})` });
					const res = await op(repo);
					if (res.status === 'ok') {
						succeeded.push(repo.name);
					} else if (res.status === 'dirty-worktree') {
						dirtyRepos.push(repo);
					} else if (res.status === 'conflict') {
						if (!conflictRepo) {
							conflictRepo = res.repoRoot;
						}
					} else {
						failed.push(`${repo.name}: ${res.message}`);
					}
				}
				return conflictRepo;
			}
		);

		if (dirtyRepos.length && smartOp) {
			const repoList = dirtyRepos.map((r) => r.name).join(', ');
			const choice = await vscode.window.showWarningMessage(
				`Local changes would be overwritten in: ${repoList}.\nUse Smart Checkout to temporarily stash and restore them?`,
				{ modal: true },
				'Smart Checkout (Stash & Pop)'
			);
			if (choice === 'Smart Checkout (Stash & Pop)') {
				const smartConflictRepo = await vscode.window.withProgress<string | undefined>(
					{
						location: vscode.ProgressLocation.Notification,
						title: `${title} (Smart Checkout)`,
						cancellable: false,
					},
					async (progress) => {
						let conflictRepo: string | undefined;
						for (let i = 0; i < dirtyRepos.length; i += 1) {
							const repo = dirtyRepos[i];
							progress.report({ message: `${repo.name} (${i + 1}/${dirtyRepos.length})` });
							const res = await smartOp(repo);
							if (res.status === 'ok') {
								succeeded.push(repo.name);
							} else if (res.status === 'conflict') {
								if (!conflictRepo) {
									conflictRepo = res.repoRoot;
								}
							} else if (res.status === 'failed') {
								failed.push(`${repo.name}: ${res.message}`);
							}
						}
						return conflictRepo;
					}
				);
				if (!firstConflictRepo && smartConflictRepo) {
					firstConflictRepo = smartConflictRepo;
				}
			}
		}

		if (firstConflictRepo) {
			await this.conflictsDialog.show(firstConflictRepo);
			return;
		}

		if (failed.length) {
			vscode.window.showWarningMessage(
				`${title}: ${succeeded.length} succeeded, ${failed.length} failed.\n${failed.join('\n')}`,
				{ modal: true }
			);
		} else if (succeeded.length) {
			showTimedInfoMessage(`${title}: done (${succeeded.join(', ')}).`);
		}
	}

	private aggregateLocalBranches(snapshots: RepoBranchesSnapshot[]): Array<{
		name: string;
		repoCount: number;
		allCurrent: boolean;
		anyCurrent: boolean;
		commit: string;
		upstream?: string;
		ahead: number;
		behind: number;
		subject?: string;
	}> {
		const map = new Map<
			string,
			{
				name: string;
				repoCount: number;
				currentCount: number;
				commit: string;
				upstream?: string;
				ahead: number;
				behind: number;
				subject?: string;
			}
		>();

		for (const snap of snapshots) {
			for (const b of snap.local) {
				const existing = map.get(b.name);
				if (!existing) {
					map.set(b.name, {
						name: b.name,
						repoCount: 1,
						currentCount: b.current ? 1 : 0,
						commit: b.commit,
						upstream: b.upstream,
						ahead: b.ahead,
						behind: b.behind,
						subject: b.subject,
					});
				} else {
					existing.repoCount += 1;
					if (b.current) {
						existing.currentCount += 1;
					}
				}
			}
		}

		return Array.from(map.values())
			.map((item) => ({
				name: item.name,
				repoCount: item.repoCount,
				allCurrent: item.currentCount === item.repoCount,
				anyCurrent: item.currentCount > 0,
				commit: item.commit,
				upstream: item.upstream,
				ahead: item.ahead,
				behind: item.behind,
				subject: item.subject,
			}))
			.sort((a, b) => {
				if (a.anyCurrent !== b.anyCurrent) {
					return a.anyCurrent ? -1 : 1;
				}
				if (a.repoCount !== b.repoCount) {
					return b.repoCount - a.repoCount;
				}
				return a.name.localeCompare(b.name);
			});
	}

	private aggregateRemoteBranches(snapshots: RepoBranchesSnapshot[]): Array<{
		info: RemoteBranchInfo;
		repoCount: number;
	}> {
		const map = new Map<string, { info: RemoteBranchInfo; repoCount: number }>();
		for (const snap of snapshots) {
			for (const r of snap.remote) {
				const existing = map.get(r.fullName);
				if (!existing) {
					map.set(r.fullName, { info: r, repoCount: 1 });
				} else {
					existing.repoCount += 1;
				}
			}
		}
		return Array.from(map.values()).sort((a, b) => {
			if (a.repoCount !== b.repoCount) {
				return b.repoCount - a.repoCount;
			}
			return a.info.fullName.localeCompare(b.info.fullName);
		});
	}

	private toLocalQuickPickItem(
		b: {
			name: string;
			repoCount: number;
			allCurrent: boolean;
			anyCurrent: boolean;
			commit: string;
			upstream?: string;
			ahead: number;
			behind: number;
			subject?: string;
		},
		totalRepos: number
	): BranchQuickPickItem {
		const parts: string[] = [];
		if (totalRepos === 1) {
			if (b.upstream) {
				parts.push(`→ ${b.upstream}`);
			}
			if (b.ahead > 0) {
				parts.push(`↑${b.ahead}`);
			}
			if (b.behind > 0) {
				parts.push(`↓${b.behind}`);
			}
			parts.push(b.commit);
		} else {
			parts.push(`${b.repoCount}/${totalRepos} repos`);
			if (b.anyCurrent && !b.allCurrent) {
				parts.push('partial current');
			}
		}

		return {
			label: `${b.allCurrent ? '$(check)' : '$(git-branch)'} ${b.name}`,
			description: parts.join('  '),
			detail: b.subject,
			action: 'local-branch',
			branchName: b.name,
			isCurrent: b.allCurrent,
		};
	}

	private getSyncControl(): boolean {
		return this.context.workspaceState.get<boolean>(SYNC_CONTROL_KEY, true);
	}

	private async setSyncControl(enabled: boolean): Promise<void> {
		await this.context.workspaceState.update(SYNC_CONTROL_KEY, enabled);
	}

	private getRecentBranches(): string[] {
		const raw = this.context.workspaceState.get<string[]>(RECENT_BRANCHES_KEY);
		if (!Array.isArray(raw)) {
			return [];
		}
		return raw.filter((b) => typeof b === 'string' && b.trim().length > 0);
	}

	private async recordRecentBranch(branchName: string): Promise<void> {
		const trimmed = branchName.trim();
		if (!trimmed) {
			return;
		}
		const next = [trimmed, ...this.getRecentBranches().filter((b) => b !== trimmed)].slice(
			0,
			MAX_RECENT_BRANCHES
		);
		await this.context.workspaceState.update(RECENT_BRANCHES_KEY, next);
	}
}

function samePath(a: string, b: string): boolean {
	return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
}
