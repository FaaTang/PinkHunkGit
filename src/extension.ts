import * as vscode from 'vscode';
import { GitService } from './git/GitService';
import { ConflictService } from './git/ConflictService';
import { BranchService } from './git/BranchService';
import { GitLogService } from './git/GitLogService';
import {
	installRecommendedKeybindings,
	promptInstallKeybindings,
} from './keybindings/installRecommendedKeybindings';
import { BranchController } from './panel/BranchController';
import { CloneDialogProvider } from './panel/CloneDialogProvider';
import { CommitViewProvider } from './panel/CommitViewProvider';
import { ConflictsDialogProvider } from './panel/ConflictsDialogProvider';
import { GitLogViewProvider } from './panel/GitLogViewProvider';
import { PushDialogProvider } from './panel/PushDialogProvider';
import { initGitOutput, logExtension } from './git/gitOutput';
import { registerSoftExclusiveGit } from './git/softExclusive';
import { registerSideBySideDiff } from './ui/sideBySideDiff';
import { showTimedInfoMessage } from './ui/notify';

let gitService: GitService | undefined;
let conflictService: ConflictService | undefined;
let branchService: BranchService | undefined;
let gitLogService: GitLogService | undefined;
let commitViewProvider: CommitViewProvider | undefined;
let gitLogViewProvider: GitLogViewProvider | undefined;
let pushDialogProvider: PushDialogProvider | undefined;
let cloneDialogProvider: CloneDialogProvider | undefined;
let conflictsDialogProvider: ConflictsDialogProvider | undefined;
let branchController: BranchController | undefined;
let branchesStatusBarItem: vscode.StatusBarItem | undefined;
let conflictsStatusBarItem: vscode.StatusBarItem | undefined;
let statusBarRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let gitReady = false;
let gitInitError = 'Git service is not initialized.';
let gitInitPromise: Promise<void> | undefined;
let outputChannel: vscode.OutputChannel | undefined;
let gitInitStarted = false;
let extensionContextRef: vscode.ExtensionContext | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	extensionContextRef = context;
	outputChannel = vscode.window.createOutputChannel('Pink Hunk Git');
	context.subscriptions.push(outputChannel);
	initGitOutput(outputChannel);

	try {
		gitService = new GitService();
		conflictService = new ConflictService(gitService);
		branchService = new BranchService(gitService, conflictService);
		gitLogService = new GitLogService(gitService, conflictService);
		pushDialogProvider = new PushDialogProvider(context.extensionUri, gitService);
		cloneDialogProvider = new CloneDialogProvider(context.extensionUri, gitService, context);
		conflictsDialogProvider = new ConflictsDialogProvider(
			context.extensionUri,
			gitService,
			conflictService
		);
		branchController = new BranchController(
			context,
			gitService,
			branchService,
			conflictService,
			conflictsDialogProvider
		);
		gitLogViewProvider = new GitLogViewProvider(
			context.extensionUri,
			gitService,
			gitLogService,
			conflictsDialogProvider,
			async () => {
				ensureGitInitStarted(context);
				await (gitInitPromise ?? Promise.resolve());
			}
		);
		commitViewProvider = new CommitViewProvider(
			context.extensionUri,
			gitService,
			pushDialogProvider,
			async () => {
				const result = await installRecommendedKeybindings(context);
				if (!result.ok) {
					vscode.window.showErrorMessage(result.error);
				}
			},
			async () => {
				ensureGitInitStarted(context);
				await (gitInitPromise ?? Promise.resolve());
			},
			context,
			async (repoRoot, filePath) => {
				if (gitLogViewProvider) {
					await gitLogViewProvider.revealForFile(repoRoot, filePath);
				}
			}
		);

		context.subscriptions.push(
			gitService,
			pushDialogProvider,
			cloneDialogProvider,
			conflictsDialogProvider,
			gitLogViewProvider,
			commitViewProvider
		);
		context.subscriptions.push(registerSoftExclusiveGit(context));
		context.subscriptions.push(registerSideBySideDiff(context));

		void vscode.commands.executeCommand('setContext', 'copyIdeaGitUi.hasSelection', false);
		void vscode.commands.executeCommand('setContext', 'copyIdeaGitUi.hasConflicts', false);

		branchesStatusBarItem = vscode.window.createStatusBarItem(
			vscode.StatusBarAlignment.Right,
			100
		);
		branchesStatusBarItem.command = 'copyIdeaGitUi.openBranches';
		branchesStatusBarItem.name = 'Pink Hunk Git: Branches';

		conflictsStatusBarItem = vscode.window.createStatusBarItem(
			vscode.StatusBarAlignment.Right,
			101
		);
		conflictsStatusBarItem.command = 'copyIdeaGitUi.openConflicts';
		conflictsStatusBarItem.name = 'Pink Hunk Git: Conflicts';
		conflictsStatusBarItem.backgroundColor = new vscode.ThemeColor(
			'statusBarItem.warningBackground'
		);

		context.subscriptions.push(branchesStatusBarItem, conflictsStatusBarItem);

		// Register view + commands before Git init so the panel and Ctrl+K are
		// available even when the built-in Git extension starts slowly.
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(CommitViewProvider.viewType, commitViewProvider, {
				webviewOptions: { retainContextWhenHidden: true },
			}),
			vscode.window.registerWebviewViewProvider(GitLogViewProvider.viewType, gitLogViewProvider, {
				webviewOptions: { retainContextWhenHidden: true },
			})
		);

		context.subscriptions.push(
			vscode.commands.registerCommand('copyIdeaGitUi.openCommit', async () => {
				ensureGitInitStarted(context);
				await ensureGitReady(true);
				if (!gitService || !commitViewProvider) {
					return;
				}
				gitService.rememberEditorContext();
				try {
					await gitService.runWithUserLogging(() => gitService!.stageTrackedChanges());
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					vscode.window.showWarningMessage(`Failed to auto-stage Changes: ${message}`);
				}
				await commitViewProvider.reveal(true, true);
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openPush', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!gitService || !pushDialogProvider) {
					return;
				}
				gitService.rememberEditorContext();
				await pushDialogProvider.show();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openClone', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!gitService || !cloneDialogProvider) {
					return;
				}
				await cloneDialogProvider.show();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openBranches', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!gitService || !branchController) {
					return;
				}
				gitService.rememberEditorContext();
				await branchController.openBranchesPopup();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openConflicts', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!gitService || !conflictsDialogProvider) {
					return;
				}
				gitService.rememberEditorContext();
				await conflictsDialogProvider.show();
			}),
			vscode.commands.registerCommand(
				'copyIdeaGitUi.openGitLog',
				async (repoRoot?: string, options?: { toggle?: boolean }) => {
					ensureGitInitStarted(context);
					await ensureGitReady(false);
					if (gitService) {
						gitService.rememberEditorContext();
					}
					if (gitLogViewProvider) {
						await gitLogViewProvider.revealForRepo(
							typeof repoRoot === 'string' ? repoRoot : undefined,
							options
						);
					}
				}
			),
			vscode.commands.registerCommand('copyIdeaGitUi.updateAllRepositories', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true)) || !gitService || !commitViewProvider) {
					return;
				}

				if (commitViewProvider.isUpdateAllDialogOpen()) {
					commitViewProvider.submitUpdateAllDialog();
					return;
				}

				const repos = gitService.getRepositoryList();
				if (!repos.length) {
					vscode.window.showWarningMessage('No Git repositories detected in the current workspace.');
					return;
				}

				const updateChoice = await commitViewProvider.confirmUpdateAll(repos);
				if (!updateChoice) {
					return;
				}
				const selectedRoots = updateChoice.repoRoots;
				if (!selectedRoots.length) {
					vscode.window.showWarningMessage('Select at least one repository to pull.');
					return;
				}

				const modeLabel = updateChoice.mode === 'rebase' ? 'Rebase' : 'Merge';
				const result = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Updating Git repositories (${modeLabel})`,
						cancellable: false,
					},
					async (progress) =>
						gitService!.runWithUserLogging(() =>
							gitService!.pullAllRepositories(
								(repository, index, total) => {
									progress.report({ message: `${repository} (${index}/${total})` });
								},
								selectedRoots,
								{ mode: updateChoice.mode, autoStash: updateChoice.autoStash }
							)
						)
				);

				if (!result.failed.length) {
					showTimedInfoMessage(
						`Updated ${result.succeeded.length} Git repositories.`
					);
					return;
				}

				const details = result.failed
					.map(({ repository, error }) => `${repository}: ${error}`)
					.join('\n');
				const conflictStates = conflictService
					? await conflictService.getAllConflictStates().catch(() => [])
					: [];
				const hasConflicts = conflictStates.some((s) => s.files.length > 0);
				if (hasConflicts) {
					const choice = await vscode.window.showWarningMessage(
						`Repository update finished: ${result.succeeded.length} succeeded, ${result.failed.length} failed (conflicts detected).\n${details}`,
						{ modal: true },
						'Resolve Conflicts'
					);
					if (choice === 'Resolve Conflicts' && conflictsDialogProvider) {
						await conflictsDialogProvider.show(conflictStates[0]?.repoRoot);
					}
				} else {
					vscode.window.showWarningMessage(
						`Repository update finished: ${result.succeeded.length} succeeded, ${result.failed.length} failed.\n${details}`,
						{ modal: true }
					);
				}
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openExplorer', async () => {
				await vscode.commands.executeCommand('workbench.view.explorer');
				await vscode.commands.executeCommand('workbench.files.action.focusFilesExplorer');
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.showDiff', async () => {
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.showDiffForSelection();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.diffNextChangeOrFile', async () => {
				if (!gitService) {
					return;
				}
				const result = await gitService.navigateDiffNextChangeOrFile();
				if (
					result.openedNextFile &&
					commitViewProvider
				) {
					await commitViewProvider.selectFileInPanel(
						result.next.repoRoot,
						result.next.path,
						result.next.staged
					);
				}
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.diffPreviousChangeOrFile', async () => {
				if (!gitService) {
					return;
				}
				const result = await gitService.navigateDiffPreviousChangeOrFile();
				if (
					result.openedPreviousFile &&
					commitViewProvider
				) {
					await commitViewProvider.selectFileInPanel(
						result.previous.repoRoot,
						result.previous.path,
						result.previous.staged
					);
				}
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.openFile', async () => {
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.openFileForSelection();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.revealInExplorer', async () => {
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.revealSelectionInExplorer();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.rollback', async () => {
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.rollbackForSelection();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.addToGit', async () => {
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.addToGit();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.commit', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.triggerCommit();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.commitAndPush', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!commitViewProvider) {
					return;
				}
				await commitViewProvider.triggerCommitAndPush();
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.fastPush', async () => {
				ensureGitInitStarted(context);
				if (!(await ensureGitReady(true))) {
					return;
				}
				if (!commitViewProvider) {
					return;
				}
				if (commitViewProvider.isFastPushConfirmOpen()) {
					commitViewProvider.submitFastPushConfirm();
					return;
				}
				await commitViewProvider.triggerFastPush({ requireConfirm: true });
			}),
			vscode.commands.registerCommand('copyIdeaGitUi.installKeybindings', async () => {
				const choice = await vscode.window.showWarningMessage(
					'Installing extension keybindings will write to your user keybindings.json and may override existing bindings (Ctrl+K, Ctrl+Shift+K, Ctrl+Shift+`, Ctrl+T, Ctrl+D, F4, F6, F7, Ctrl+Alt+Z, Ctrl+Alt+K). Continue?',
					{ modal: true },
					'Install'
				);
				if (choice !== 'Install') {
					return;
				}
				const result = await installRecommendedKeybindings(context);
				if (!result.ok) {
					vscode.window.showErrorMessage(result.error);
				}
			})
		);

		const syncPanelSelectionFromActiveDiff = async (): Promise<void> => {
			if (!gitService || !commitViewProvider) {
				return;
			}
			if (!commitViewProvider.isVisible()) {
				return;
			}
			const target = gitService.getActiveDiffTargetForPanelSync();
			if (!target) {
				return;
			}
			const entry = gitService.getDiffEntryForPanelSync(target.repoRoot, target.path);
			if (!entry) {
				return;
			}
			await commitViewProvider.selectFileInPanel(target.repoRoot, entry.path, entry.staged);
		};
		context.subscriptions.push(
			gitService.onDidChange(() => {
				scheduleStatusBarRefresh();
			}),
			vscode.window.onDidChangeActiveTextEditor(() => {
				void syncPanelSelectionFromActiveDiff();
				scheduleStatusBarRefresh();
			}),
			vscode.window.tabGroups.onDidChangeTabs(() => {
				void syncPanelSelectionFromActiveDiff();
			}),
			{
				dispose: () => {
					if (statusBarRefreshTimer) {
						clearTimeout(statusBarRefreshTimer);
						statusBarRefreshTimer = undefined;
					}
				},
			}
		);

		// Warm up Git shortly after activate (non-blocking). Do not await here —
		// awaiting vscode.git can stall the Extension Host debugger past 10s.
		const warmupTimer = setTimeout(() => {
			ensureGitInitStarted(context, { startupWarmup: true });
		}, 0);
		context.subscriptions.push({
			dispose: () => clearTimeout(warmupTimer),
		});

		logExtension(`Activated v${context.extension.packageJSON.version ?? 'unknown'}`);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logExtension(`Activation failed: ${message}`);
		vscode.window.showErrorMessage(`Pink Hunk Git activation failed: ${message}`);
		throw err;
	}
}

function ensureGitInitStarted(
	context: vscode.ExtensionContext,
	options?: { startupWarmup?: boolean }
): void {
	if (gitInitStarted) {
		return;
	}
	gitInitStarted = true;
	gitInitPromise = initializeGit(context, { suppressWarning: !!options?.startupWarmup });
}

async function initializeGit(
	context: vscode.ExtensionContext,
	options?: { suppressWarning?: boolean }
): Promise<void> {
	if (!gitService) {
		gitReady = false;
		gitInitError = 'Git service is not initialized.';
		return;
	}

	try {
		const init = await gitService.init();
		gitReady = init.ok;
		gitInitError = init.ok ? '' : init.error;
		logExtension(gitReady ? 'Git service initialized.' : `Git init failed: ${gitInitError}`);
	} catch (err) {
		gitReady = false;
		gitInitError = err instanceof Error ? err.message : String(err);
		gitService.markInitFailed(gitInitError);
		logExtension(`Git init error: ${gitInitError}`);
	}

	if (gitReady) {
		scheduleStatusBarRefresh();
		void promptInstallKeybindings(context);
	} else if (!options?.suppressWarning) {
		vscode.window.showWarningMessage(
			`Pink Hunk Git: ${gitInitError || 'Git not ready'}. Keybindings remain available; details will be shown when opening the panel.`
		);
	}
}

async function ensureGitReady(showError: boolean): Promise<boolean> {
	if (!gitInitStarted && extensionContextRef) {
		// Best effort lazy init when commands run before warmup fires.
		ensureGitInitStarted(extensionContextRef);
	}
	if (gitInitPromise) {
		await gitInitPromise;
	}
	if (gitReady) {
		return true;
	}
	if (showError) {
		const choice = await vscode.window.showErrorMessage(
			gitInitError || 'Git service is not initialized.',
			'Open Extensions'
		);
		if (choice === 'Open Extensions') {
			await vscode.commands.executeCommand('workbench.extensions.search', '@builtin git');
		}
	}
	return false;
}

function scheduleStatusBarRefresh(): void {
	if (statusBarRefreshTimer) {
		clearTimeout(statusBarRefreshTimer);
	}
	statusBarRefreshTimer = setTimeout(() => {
		statusBarRefreshTimer = undefined;
		void refreshStatusBarItems();
	}, 250);
}

async function refreshStatusBarItems(): Promise<void> {
	if (!gitService || !gitReady || !branchesStatusBarItem || !conflictsStatusBarItem) {
		return;
	}

	const repos = gitService.getWorkspaceRepositoriesMeta();
	if (!repos.length) {
		branchesStatusBarItem.hide();
		conflictsStatusBarItem.hide();
		void vscode.commands.executeCommand('setContext', 'copyIdeaGitUi.hasConflicts', false);
		return;
	}

	const active = repos.find((r) => r.isActive) ?? repos[0];
	const activeBranchLabel = active.branch ?? '(detached)';
	if (repos.length === 1) {
		const aheadPart = active.ahead > 0 ? ` ↑${active.ahead}` : '';
		const behindPart = active.behind > 0 ? ` ↓${active.behind}` : '';
		branchesStatusBarItem.text = `$(git-branch) ${activeBranchLabel}${aheadPart}${behindPart}`;
	} else {
		const allSameBranch = repos.every((r) => (r.branch ?? '(detached)') === activeBranchLabel);
		branchesStatusBarItem.text = allSameBranch
			? `$(git-branch) ${activeBranchLabel} (${repos.length} repos)`
			: `$(git-branch) ${active.name}: ${activeBranchLabel} (+${repos.length - 1})`;
	}

	const tip = new vscode.MarkdownString();
	tip.appendMarkdown('**Pink Hunk Git — Branches**\n\n');
	for (const r of repos) {
		const b = r.branch ?? '(detached)';
		const arrows = `${r.ahead > 0 ? ` ↑${r.ahead}` : ''}${r.behind > 0 ? ` ↓${r.behind}` : ''}`;
		const activeMark = r.isActive ? ' *(active)*' : '';
		tip.appendMarkdown(`- **${r.name}**: \`${b}\`${arrows}${activeMark}\n`);
	}
	tip.appendMarkdown('\nClick or press ``Ctrl+Shift+` `` to manage branches.');
	branchesStatusBarItem.tooltip = tip;
	branchesStatusBarItem.show();

	if (!conflictService) {
		return;
	}
	const states = await conflictService.getAllConflictStates().catch(() => []);
	const totalFiles = states.reduce((sum, s) => sum + s.files.length, 0);
	const hasAnyPending = states.length > 0;

	void vscode.commands.executeCommand('setContext', 'copyIdeaGitUi.hasConflicts', hasAnyPending);

	if (!hasAnyPending) {
		conflictsStatusBarItem.hide();
		return;
	}

	if (totalFiles > 0) {
		conflictsStatusBarItem.text = `$(warning) Conflicts (${totalFiles})`;
		conflictsStatusBarItem.tooltip = `${totalFiles} unresolved conflict file(s) across ${states.length} repository(ies). Click to resolve.`;
	} else {
		const firstOp = states[0].operationLabel;
		conflictsStatusBarItem.text = `$(warning) ${firstOp} Pending`;
		conflictsStatusBarItem.tooltip = `All conflicts resolved. Click to continue or abort ${firstOp}.`;
	}
	conflictsStatusBarItem.show();
}

export function deactivate(): void {
	if (statusBarRefreshTimer) {
		clearTimeout(statusBarRefreshTimer);
		statusBarRefreshTimer = undefined;
	}
	gitService = undefined;
	conflictService = undefined;
	branchService = undefined;
	gitLogService = undefined;
	commitViewProvider = undefined;
	gitLogViewProvider = undefined;
	pushDialogProvider = undefined;
	cloneDialogProvider = undefined;
	conflictsDialogProvider = undefined;
	branchController = undefined;
	branchesStatusBarItem = undefined;
	conflictsStatusBarItem = undefined;
	gitInitPromise = undefined;
	extensionContextRef = undefined;
	gitInitStarted = false;
	gitReady = false;
}
