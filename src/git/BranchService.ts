import { ConflictService } from './ConflictService';
import { GitService } from './GitService';

export type LocalBranchInfo = {
	name: string;
	current: boolean;
	commit: string;
	upstream?: string;
	track?: string;
	ahead: number;
	behind: number;
	subject?: string;
};

export type RemoteBranchInfo = {
	fullName: string;
	remote: string;
	shortName: string;
	commit: string;
	subject?: string;
};

export type RepoBranchesSnapshot = {
	repoRoot: string;
	repoName: string;
	currentBranch?: string;
	detached: boolean;
	local: LocalBranchInfo[];
	remote: RemoteBranchInfo[];
};

export type BranchOpResult =
	| { status: 'ok'; message?: string }
	| { status: 'conflict'; repoRoot: string; message: string }
	| { status: 'dirty-worktree'; repoRoot: string; message: string }
	| { status: 'failed'; message: string };

export type BranchCompareCommit = {
	hash: string;
	shortHash: string;
	subject: string;
	author: string;
	date: string;
};

export type BranchCompareFile = {
	status: string;
	path: string;
};

export type BranchCompareResult = {
	baseRef: string;
	targetRef: string;
	commitsOnlyInTarget: BranchCompareCommit[];
	changedFiles: BranchCompareFile[];
};

function parseTrackCounts(track: string): { ahead: number; behind: number } {
	if (!track) {
		return { ahead: 0, behind: 0 };
	}
	const aheadMatch = /ahead\s+(\d+)/i.exec(track);
	const behindMatch = /behind\s+(\d+)/i.exec(track);
	return {
		ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
		behind: behindMatch ? Number(behindMatch[1]) : 0,
	};
}

function isDirtyWorktreeError(message: string): boolean {
	return (
		/would be overwritten by checkout/i.test(message) ||
		/Please commit your changes or stash them/i.test(message) ||
		/local changes to the following files/i.test(message) ||
		/untracked working tree files would be overwritten/i.test(message)
	);
}

function isConflictText(message: string): boolean {
	return /conflict/i.test(message) || /fix conflicts/i.test(message) || /automatic merge failed/i.test(message);
}

export class BranchService {
	constructor(
		private readonly git: GitService,
		private readonly conflictService: ConflictService
	) {}

	async listBranches(repoRoot: string, repoName: string): Promise<RepoBranchesSnapshot> {
		const { stdout } = await this.git.execGitCommand(repoRoot, [
			'for-each-ref',
			'--sort=-committerdate',
			'--format=%(refname)%1f%(refname:short)%1f%(HEAD)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(subject)',
			'refs/heads',
			'refs/remotes',
		]);

		const local: LocalBranchInfo[] = [];
		const remote: RemoteBranchInfo[] = [];
		let currentBranch: string | undefined;

		for (const rawLine of stdout.split(/\r?\n/)) {
			if (!rawLine) {
				continue;
			}
			const parts = rawLine.split('\x1f');
			if (parts.length < 7) {
				continue;
			}
			const [refname, shortRef, headFlag, commit, upstream, track, subject] = parts;

			if (refname.startsWith('refs/heads/')) {
				const name = refname.slice('refs/heads/'.length);
				const current = headFlag.trim() === '*';
				if (current) {
					currentBranch = name;
				}
				const counts = parseTrackCounts(track);
				local.push({
					name,
					current,
					commit: commit.trim(),
					upstream: upstream.trim() || undefined,
					track: track.trim() || undefined,
					ahead: counts.ahead,
					behind: counts.behind,
					subject: subject.trim() || undefined,
				});
				continue;
			}

			if (refname.startsWith('refs/remotes/')) {
				if (refname.endsWith('/HEAD')) {
					continue;
				}
				const rest = refname.slice('refs/remotes/'.length);
				const slashIdx = rest.indexOf('/');
				if (slashIdx <= 0) {
					continue;
				}
				const remoteName = rest.slice(0, slashIdx);
				const branchShortName = rest.slice(slashIdx + 1);
				if (!branchShortName || branchShortName === 'HEAD') {
					continue;
				}
				remote.push({
					fullName: shortRef.trim() || rest,
					remote: remoteName,
					shortName: branchShortName,
					commit: commit.trim(),
					subject: subject.trim() || undefined,
				});
			}
		}

		// Sort local branches with current first, keeping committerdate order within each group.
		local.sort((a, b) => {
			if (a.current !== b.current) {
				return a.current ? -1 : 1;
			}
			return 0;
		});

		return {
			repoRoot,
			repoName,
			currentBranch,
			detached: !currentBranch,
			local,
			remote,
		};
	}

	async validateBranchName(repoRoot: string, name: string): Promise<boolean> {
		const trimmed = name.trim();
		if (!trimmed) {
			return false;
		}
		try {
			await this.git.execGitCommand(repoRoot, ['check-ref-format', '--branch', trimmed]);
			return true;
		} catch {
			return false;
		}
	}

	async checkoutLocalBranch(
		repoRoot: string,
		branchName: string,
		smartCheckout = false
	): Promise<BranchOpResult> {
		return this.runCheckoutWithOptionalSmartStash(
			repoRoot,
			['checkout', branchName],
			branchName,
			smartCheckout
		);
	}

	async checkoutRemoteBranch(
		repoRoot: string,
		remoteFullName: string,
		localName: string,
		smartCheckout = false
	): Promise<BranchOpResult> {
		const localExists = await this.localBranchExists(repoRoot, localName);
		if (localExists) {
			return this.checkoutLocalBranch(repoRoot, localName, smartCheckout);
		}
		return this.runCheckoutWithOptionalSmartStash(
			repoRoot,
			['checkout', '-b', localName, '--track', remoteFullName],
			localName,
			smartCheckout
		);
	}

	async createBranch(
		repoRoot: string,
		newName: string,
		startPoint?: string,
		checkout = true,
		smartCheckout = false
	): Promise<BranchOpResult> {
		const trimmed = newName.trim();
		if (!checkout) {
			try {
				const args = startPoint ? ['branch', trimmed, startPoint] : ['branch', trimmed];
				await this.git.runWithUserLogging(async () => {
					await this.git.execGitCommandWithRetry(repoRoot, args);
				});
				await this.git.refreshRepositoriesNow([repoRoot]);
				return { status: 'ok', message: `Created branch '${trimmed}'.` };
			} catch (err) {
				return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
			}
		}

		const args = startPoint
			? ['checkout', '-b', trimmed, startPoint]
			: ['checkout', '-b', trimmed];
		return this.runCheckoutWithOptionalSmartStash(repoRoot, args, trimmed, smartCheckout);
	}

	async mergeBranch(repoRoot: string, repoName: string, ref: string): Promise<BranchOpResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['merge', ref]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Merged '${ref}'.` };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await this.git.refreshRepositoriesNow([repoRoot]);
			const conflictState = await this.conflictService
				.getRepoConflictState(repoRoot, repoName)
				.catch(() => undefined);
			if ((conflictState && conflictState.files.length > 0) || isConflictText(message)) {
				return { status: 'conflict', repoRoot, message };
			}
			return { status: 'failed', message };
		}
	}

	async rebaseOnto(repoRoot: string, repoName: string, ref: string): Promise<BranchOpResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['rebase', ref]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Rebased onto '${ref}'.` };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await this.git.refreshRepositoriesNow([repoRoot]);
			const conflictState = await this.conflictService
				.getRepoConflictState(repoRoot, repoName)
				.catch(() => undefined);
			if ((conflictState && conflictState.files.length > 0) || isConflictText(message)) {
				return { status: 'conflict', repoRoot, message };
			}
			return { status: 'failed', message };
		}
	}

	async checkoutAndRebaseOnto(
		repoRoot: string,
		repoName: string,
		branchName: string,
		ontoRef: string,
		smartCheckout = false
	): Promise<BranchOpResult> {
		const checkoutRes = await this.checkoutLocalBranch(repoRoot, branchName, smartCheckout);
		if (checkoutRes.status !== 'ok') {
			return checkoutRes;
		}
		return this.rebaseOnto(repoRoot, repoName, ontoRef);
	}

	async renameBranch(repoRoot: string, oldName: string, newName: string): Promise<BranchOpResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['branch', '-m', oldName, newName.trim()]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Renamed '${oldName}' to '${newName.trim()}'.` };
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async deleteLocalBranch(
		repoRoot: string,
		branchName: string,
		force = false
	): Promise<BranchOpResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, [
					'branch',
					force ? '-D' : '-d',
					branchName,
				]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Deleted branch '${branchName}'.` };
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async deleteRemoteBranch(
		repoRoot: string,
		remote: string,
		shortName: string
	): Promise<BranchOpResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommand(repoRoot, ['push', remote, '--delete', shortName]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Deleted remote branch '${remote}/${shortName}'.` };
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async fetchAll(
		repos: Array<{ rootPath: string; name: string }>
	): Promise<{ succeeded: string[]; failed: Array<{ repo: string; error: string }> }> {
		const succeeded: string[] = [];
		const failed: Array<{ repo: string; error: string }> = [];

		await this.git.runWithUserLogging(async () => {
			for (const repo of repos) {
				try {
					await this.git.execGitCommand(repo.rootPath, ['fetch', '--all', '--prune']);
					succeeded.push(repo.name);
				} catch (err) {
					failed.push({
						repo: repo.name,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		});

		await this.git.refreshRepositoriesNow(repos.map((r) => r.rootPath));
		return { succeeded, failed };
	}

	async compareWithCurrent(
		repoRoot: string,
		currentRef: string,
		targetRef: string
	): Promise<BranchCompareResult> {
		const [logRes, diffRes] = await Promise.all([
			this.git.execGitCommand(repoRoot, [
				'log',
				'--format=%H%x1f%h%x1f%s%x1f%an%x1f%cr',
				'--max-count=100',
				`${currentRef}..${targetRef}`,
			]),
			this.git.execGitCommand(repoRoot, [
				'diff',
				'--name-status',
				`${currentRef}...${targetRef}`,
			]),
		]);

		const commitsOnlyInTarget: BranchCompareCommit[] = [];
		for (const line of logRes.stdout.split(/\r?\n/)) {
			if (!line) {
				continue;
			}
			const parts = line.split('\x1f');
			if (parts.length < 5) {
				continue;
			}
			commitsOnlyInTarget.push({
				hash: parts[0],
				shortHash: parts[1],
				subject: parts[2],
				author: parts[3],
				date: parts[4],
			});
		}

		const changedFiles: BranchCompareFile[] = [];
		for (const line of diffRes.stdout.split(/\r?\n/)) {
			if (!line) {
				continue;
			}
			const parts = line.split('\t');
			if (parts.length < 2) {
				continue;
			}
			const status = parts[0].trim();
			const filePath = (parts[2] ?? parts[1]).trim().replace(/\\/g, '/');
			if (filePath) {
				changedFiles.push({ status, path: filePath });
			}
		}

		return {
			baseRef: currentRef,
			targetRef,
			commitsOnlyInTarget,
			changedFiles,
		};
	}

	private async localBranchExists(repoRoot: string, localName: string): Promise<boolean> {
		try {
			await this.git.execGitCommand(repoRoot, [
				'show-ref',
				'--verify',
				'--quiet',
				`refs/heads/${localName}`,
			]);
			return true;
		} catch {
			return false;
		}
	}

	private async runCheckoutWithOptionalSmartStash(
		repoRoot: string,
		checkoutArgs: string[],
		targetLabel: string,
		smartCheckout: boolean
	): Promise<BranchOpResult> {
		if (!smartCheckout) {
			try {
				await this.git.runWithUserLogging(async () => {
					await this.git.execGitCommandWithRetry(repoRoot, checkoutArgs);
				});
				await this.git.refreshRepositoriesNow([repoRoot]);
				return { status: 'ok', message: `Checked out '${targetLabel}'.` };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (isDirtyWorktreeError(message)) {
					return { status: 'dirty-worktree', repoRoot, message };
				}
				return { status: 'failed', message };
			}
		}

		let outcome: {
			stashed: boolean;
			stashPopConflict: boolean;
			stashPopError?: string;
		};

		try {
			outcome = await this.git.runWithUserLogging(async () => {
				let stashed = false;
				let stashPopConflict = false;
				let stashPopError: string | undefined;

				const stashRes = await this.git.execGitCommandWithRetry(repoRoot, [
					'stash',
					'push',
					'-u',
					'-m',
					`PinkHunkGit Smart Checkout -> ${targetLabel}`,
				]);
				const stashText = `${stashRes.stdout}\n${stashRes.stderr}`;
				stashed = !/No local changes to save/i.test(stashText);

				try {
					await this.git.execGitCommandWithRetry(repoRoot, checkoutArgs);
				} catch (checkoutErr) {
					if (stashed) {
						await this.git
							.execGitCommandWithRetry(repoRoot, ['stash', 'pop'])
							.catch(() => undefined);
					}
					throw checkoutErr;
				}

				if (stashed) {
					try {
						await this.git.execGitCommandWithRetry(repoRoot, ['stash', 'pop']);
					} catch (popErr) {
						const msg = popErr instanceof Error ? popErr.message : String(popErr);
						if (isConflictText(msg)) {
							stashPopConflict = true;
						} else {
							stashPopError = msg;
						}
					}
				}

				return { stashed, stashPopConflict, stashPopError };
			});
		} catch (err) {
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}

		await this.git.refreshRepositoriesNow([repoRoot]);

		if (outcome.stashPopConflict) {
			return {
				status: 'conflict',
				repoRoot,
				message: `Checked out '${targetLabel}', but restoring stashed changes caused conflicts.`,
			};
		}
		if (outcome.stashPopError) {
			return {
				status: 'failed',
				message: `Checked out '${targetLabel}', but stash pop failed: ${outcome.stashPopError}`,
			};
		}
		return {
			status: 'ok',
			message: outcome.stashed
				? `Smart checked out '${targetLabel}' (changes restored).`
				: `Checked out '${targetLabel}'.`,
		};
	}
}
