import * as path from 'path';
import { existsSync, readFileSync } from 'fs';
import { GitService } from './GitService';

export type ConflictOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'unknown';

export type ConflictFileEntry = {
	path: string;
	fsPath: string;
	code: string;
	label: string;
	oursDeleted: boolean;
	theirsDeleted: boolean;
};

export type RepoConflictState = {
	repoRoot: string;
	repoName: string;
	branch: string;
	operation: ConflictOperation;
	operationLabel: string;
	incomingRef?: string;
	files: ConflictFileEntry[];
	canContinue: boolean;
	canAbort: boolean;
};

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export function operationDisplayLabel(op: ConflictOperation): string {
	switch (op) {
		case 'merge':
			return 'Merge';
		case 'rebase':
			return 'Rebase';
		case 'cherry-pick':
			return 'Cherry-Pick';
		case 'revert':
			return 'Revert';
		default:
			return 'Conflict';
	}
}

function conflictCodeMeta(
	code: string,
	operation: ConflictOperation
): { label: string; oursDeleted: boolean; theirsDeleted: boolean } {
	const isRebase = operation === 'rebase';
	const stage2Absent = code === 'DD' || code === 'DU' || code === 'UA';
	const stage3Absent = code === 'DD' || code === 'UD' || code === 'AU';

	// In rebase, Git swaps stage 2 (--ours = upstream/onto) and stage 3 (--theirs = local commit).
	const oursDeleted = isRebase ? stage3Absent : stage2Absent;
	const theirsDeleted = isRebase ? stage2Absent : stage3Absent;

	let label: string;
	switch (code) {
		case 'UU':
			label = 'Both Modified';
			break;
		case 'AA':
			label = 'Both Added';
			break;
		case 'DD':
			label = 'Both Deleted';
			break;
		case 'DU':
			label = isRebase ? 'Deleted by Them' : 'Deleted by Us';
			break;
		case 'UD':
			label = isRebase ? 'Deleted by Us' : 'Deleted by Them';
			break;
		case 'UA':
			label = isRebase ? 'Added by Us' : 'Added by Them';
			break;
		case 'AU':
			label = isRebase ? 'Added by Them' : 'Added by Us';
			break;
		default:
			label = 'Conflict';
			break;
	}

	return { label, oursDeleted, theirsDeleted };
}

function readFirstLineSafe(filePath: string): string | undefined {
	try {
		if (!existsSync(filePath)) {
			return undefined;
		}
		const content = readFileSync(filePath, 'utf8');
		const first = content
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l.length > 0 && !l.startsWith('#'));
		return first;
	} catch {
		return undefined;
	}
}

function shortCommit(text: string | undefined): string | undefined {
	if (!text) {
		return undefined;
	}
	const trimmed = text.trim();
	return /^[0-9a-f]{12,40}$/i.test(trimmed) ? trimmed.slice(0, 8) : trimmed;
}

export class ConflictService {
	constructor(private readonly git: GitService) {}

	async getAllConflictStates(): Promise<RepoConflictState[]> {
		const repos = this.git.getWorkspaceRepositoriesMeta();
		const results = await Promise.all(
			repos.map((repo) =>
				this.getRepoConflictState(repo.rootPath, repo.name, repo.branch).catch(() => undefined)
			)
		);
		return results.filter((state): state is RepoConflictState => !!state);
	}

	async getTotalConflictCount(): Promise<number> {
		const states = await this.getAllConflictStates();
		return states.reduce((sum, s) => sum + s.files.length, 0);
	}

	async getRepoConflictState(
		repoRoot: string,
		repoName: string,
		branch?: string
	): Promise<RepoConflictState | undefined> {
		const gitDir = await this.resolveGitDir(repoRoot);
		const { operation, incomingRef } = this.detectOperation(gitDir);
		const rawFiles = await this.readUnmergedPorcelain(repoRoot);

		if (rawFiles.length === 0 && operation === 'unknown') {
			return undefined;
		}

		const files: ConflictFileEntry[] = rawFiles.map(({ code, filePath }) => {
			const meta = conflictCodeMeta(code, operation);
			return {
				path: filePath,
				fsPath: path.join(repoRoot, filePath),
				code,
				label: meta.label,
				oursDeleted: meta.oursDeleted,
				theirsDeleted: meta.theirsDeleted,
			};
		});

		const canContinue = operation !== 'unknown';
		const canAbort = operation !== 'unknown';

		return {
			repoRoot,
			repoName,
			branch: branch || '(detached)',
			operation,
			operationLabel: operationDisplayLabel(operation),
			incomingRef,
			files,
			canContinue,
			canAbort,
		};
	}

	async resolveSide(
		repoRoot: string,
		paths: string[],
		side: 'yours' | 'theirs',
		operation: ConflictOperation
	): Promise<void> {
		const targets = paths.map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean);
		if (!targets.length) {
			return;
		}

		await this.git.runWithUserLogging(async () => {
			const rawFiles = await this.readUnmergedPorcelain(repoRoot);
			const codeByPath = new Map<string, string>();
			for (const entry of rawFiles) {
				codeByPath.set(entry.filePath.replace(/\\/g, '/'), entry.code);
			}

			for (const relPath of targets) {
				const code = codeByPath.get(relPath) ?? 'UU';
				const meta = conflictCodeMeta(code, operation);
				const chosenDeleted = side === 'yours' ? meta.oursDeleted : meta.theirsDeleted;

				if (chosenDeleted) {
					await this.git.execGitCommandWithRetry(repoRoot, ['rm', '-f', '--', relPath]);
				} else {
					const gitSide =
						operation === 'rebase'
							? side === 'yours'
								? '--theirs'
								: '--ours'
							: side === 'yours'
								? '--ours'
								: '--theirs';
					await this.git.execGitCommandWithRetry(repoRoot, [
						'checkout',
						gitSide,
						'--',
						relPath,
					]);
					await this.git.execGitCommandWithRetry(repoRoot, ['add', '--', relPath]);
				}
			}
		});

		await this.git.refreshRepositoriesNow([repoRoot]);
	}

	async openVisualMergeEditor(repoRoot: string, relativePath: string): Promise<void> {
		await this.git.openConflictFile(relativePath, repoRoot);
	}

	async openExternalMergeTool(repoRoot: string, relativePath: string): Promise<void> {
		let mergeTool = '';
		try {
			const { stdout } = await this.git.execGitCommand(repoRoot, ['config', '--get', 'merge.tool']);
			mergeTool = stdout.trim();
		} catch {
			mergeTool = '';
		}

		if (!mergeTool) {
			throw new Error(
				'No external merge tool configured (git config merge.tool). Configure IDEA (e.g. idea.exe merge), Meld, or WinMerge — or click "Merge..." to use the built-in 3-Way Merge Editor.'
			);
		}

		await this.git.runWithUserLogging(async () => {
			await this.git.execGitCommand(repoRoot, ['mergetool', '--no-prompt', '--', relativePath]);
		});
		await this.git.refreshRepositoriesNow([repoRoot]);
	}

	async continueOperation(
		repoRoot: string,
		operation: ConflictOperation
	): Promise<{ status: 'ok' } | { status: 'more-conflicts'; state: RepoConflictState }> {
		const repoMeta = this.git
			.getWorkspaceRepositoriesMeta()
			.find((r) => r.rootPath.replace(/\\/g, '/').toLowerCase() === repoRoot.replace(/\\/g, '/').toLowerCase());
		const repoName = repoMeta?.name ?? path.basename(repoRoot);
		const branch = repoMeta?.branch;

		const remainingBefore = await this.readUnmergedPorcelain(repoRoot);
		if (remainingBefore.length > 0) {
			throw new Error(`${remainingBefore.length} unresolved conflict file(s) remain.`);
		}

		const nonInteractiveEnv = { GIT_EDITOR: 'true', EDITOR: 'true' };

		try {
			await this.git.runWithUserLogging(async () => {
				switch (operation) {
					case 'merge':
						await this.git.execGitCommandWithRetry(repoRoot, ['commit', '--no-edit']);
						break;
					case 'rebase':
						await this.git.execGitCommandWithRetry(
							repoRoot,
							['-c', 'core.editor=true', '-c', 'sequence.editor=true', 'rebase', '--continue'],
							nonInteractiveEnv
						);
						break;
					case 'cherry-pick':
						await this.git.execGitCommandWithRetry(
							repoRoot,
							['-c', 'core.editor=true', 'cherry-pick', '--continue'],
							nonInteractiveEnv
						);
						break;
					case 'revert':
						await this.git.execGitCommandWithRetry(
							repoRoot,
							['-c', 'core.editor=true', 'revert', '--continue'],
							nonInteractiveEnv
						);
						break;
					default:
						throw new Error('No active Merge/Rebase/Cherry-Pick/Revert operation to continue.');
				}
			});
		} catch (err) {
			await this.git.refreshRepositoriesNow([repoRoot]);
			const after = await this.getRepoConflictState(repoRoot, repoName, branch);
			if (after && after.files.length > 0) {
				return { status: 'more-conflicts', state: after };
			}
			throw err instanceof Error ? err : new Error(String(err));
		}

		await this.git.refreshRepositoriesNow([repoRoot]);
		const after = await this.getRepoConflictState(repoRoot, repoName, branch);
		if (after && after.files.length > 0) {
			return { status: 'more-conflicts', state: after };
		}
		return { status: 'ok' };
	}

	async abortOperation(repoRoot: string, operation: ConflictOperation): Promise<void> {
		await this.git.runWithUserLogging(async () => {
			switch (operation) {
				case 'merge':
					await this.git.execGitCommandWithRetry(repoRoot, ['merge', '--abort']);
					break;
				case 'rebase':
					await this.git.execGitCommandWithRetry(repoRoot, ['rebase', '--abort']);
					break;
				case 'cherry-pick':
					await this.git.execGitCommandWithRetry(repoRoot, ['cherry-pick', '--abort']);
					break;
				case 'revert':
					await this.git.execGitCommandWithRetry(repoRoot, ['revert', '--abort']);
					break;
				default:
					throw new Error('No active Merge/Rebase/Cherry-Pick/Revert operation to abort.');
			}
		});

		await this.git.refreshRepositoriesNow([repoRoot]);
	}

	private async resolveGitDir(repoRoot: string): Promise<string> {
		try {
			const { stdout } = await this.git.execGitCommand(repoRoot, ['rev-parse', '--git-dir']);
			const raw = stdout.trim();
			if (raw) {
				return path.resolve(repoRoot, raw);
			}
		} catch {
			// Fall back to standard .git dir
		}
		return path.join(repoRoot, '.git');
	}

	private detectOperation(gitDir: string): { operation: ConflictOperation; incomingRef?: string } {
		const rebaseMergeDir = path.join(gitDir, 'rebase-merge');
		const rebaseApplyDir = path.join(gitDir, 'rebase-apply');
		const rebaseHead = path.join(gitDir, 'REBASE_HEAD');

		if (existsSync(rebaseMergeDir) || existsSync(rebaseApplyDir) || existsSync(rebaseHead)) {
			const headName = readFirstLineSafe(path.join(rebaseMergeDir, 'head-name'))?.replace(
				/^refs\/heads\//,
				''
			);
			const onto = shortCommit(readFirstLineSafe(path.join(rebaseMergeDir, 'onto')));
			const incomingRef = headName && onto ? `${headName} onto ${onto}` : headName || onto;
			return { operation: 'rebase', incomingRef };
		}

		const mergeHead = path.join(gitDir, 'MERGE_HEAD');
		if (existsSync(mergeHead)) {
			const msgLine = readFirstLineSafe(path.join(gitDir, 'MERGE_MSG'));
			const incomingRef = msgLine || shortCommit(readFirstLineSafe(mergeHead));
			return { operation: 'merge', incomingRef };
		}

		const cherryPickHead = path.join(gitDir, 'CHERRY_PICK_HEAD');
		if (existsSync(cherryPickHead)) {
			return {
				operation: 'cherry-pick',
				incomingRef: shortCommit(readFirstLineSafe(cherryPickHead)),
			};
		}

		const revertHead = path.join(gitDir, 'REVERT_HEAD');
		if (existsSync(revertHead)) {
			return {
				operation: 'revert',
				incomingRef: shortCommit(readFirstLineSafe(revertHead)),
			};
		}

		return { operation: 'unknown' };
	}

	private async readUnmergedPorcelain(
		repoRoot: string
	): Promise<Array<{ code: string; filePath: string }>> {
		const { stdout } = await this.git.execGitCommand(repoRoot, [
			'status',
			'--porcelain=v1',
			'-z',
			'--untracked-files=no',
		]);

		const entries: Array<{ code: string; filePath: string }> = [];
		const parts = stdout.split('\0');
		for (let i = 0; i < parts.length; i += 1) {
			const part = parts[i];
			if (part.length < 4) {
				continue;
			}
			const code = part.slice(0, 2);
			const filePath = part.slice(3).replace(/\\/g, '/');
			if (code[0] === 'R' || code[0] === 'C') {
				i += 1; // Skip original path token for rename/copy entries
				continue;
			}
			if (UNMERGED_CODES.has(code)) {
				entries.push({ code, filePath });
			}
		}

		entries.sort((a, b) => a.filePath.localeCompare(b.filePath));
		return entries;
	}
}
