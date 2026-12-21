import * as path from 'path';
import * as vscode from 'vscode';
import { ConflictService } from './ConflictService';
import { GitService } from './GitService';

export type LogDateRange = 'all' | '24h' | '7d' | '30d' | '90d';

export type LogFilter = {
	repoRoot: string;
	branch?: string;
	query?: string;
	isRegex?: boolean;
	caseSensitive?: boolean;
	user?: string;
	date?: LogDateRange;
	path?: string;
	skip?: number;
	limit?: number;
};

export type LogRefBadge = {
	name: string;
	kind: 'head' | 'local' | 'remote' | 'tag';
};

export type LogCommitEntry = {
	hash: string;
	shortHash: string;
	parents: string[];
	subject: string;
	author: string;
	authorEmail: string;
	date: string;
	isoDate: string;
	refs: LogRefBadge[];
};

export type LogBranchTree = {
	repoRoot: string;
	repoName: string;
	currentBranch?: string;
	local: Array<{ name: string; current: boolean; ahead?: number; behind?: number }>;
	remote: Array<{ fullName: string; remote: string; shortName: string }>;
	tags: string[];
};

export type LogCommitFile = {
	status: string;
	path: string;
	oldPath?: string;
};

export type LogCommitDetails = {
	hash: string;
	shortHash: string;
	parents: string[];
	author: string;
	authorEmail: string;
	date: string;
	message: string;
	files: LogCommitFile[];
};

export type LogActionResult =
	| { status: 'ok'; message?: string }
	| { status: 'conflict'; repoRoot: string; message: string }
	| { status: 'failed'; message: string };

const DEFAULT_PAGE_LIMIT = 150;

function parseDecorationRefs(raw: string): LogRefBadge[] {
	const trimmed = raw.trim();
	if (!trimmed) {
		return [];
	}
	const badges: LogRefBadge[] = [];
	const parts = trimmed
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean);

	for (const part of parts) {
		if (part.startsWith('HEAD -> ')) {
			const branch = part.slice('HEAD -> '.length).trim();
			badges.push({ name: branch, kind: 'head' });
			continue;
		}
		if (part === 'HEAD') {
			badges.push({ name: 'HEAD', kind: 'head' });
			continue;
		}
		if (part.startsWith('tag: ')) {
			badges.push({ name: part.slice('tag: '.length).trim(), kind: 'tag' });
			continue;
		}
		if (part.includes('/')) {
			if (part.endsWith('/HEAD')) {
				continue;
			}
			badges.push({ name: part, kind: 'remote' });
			continue;
		}
		badges.push({ name: part, kind: 'local' });
	}

	return badges;
}

function dateRangeToSinceArg(date?: LogDateRange): string | undefined {
	switch (date) {
		case '24h':
			return '24 hours ago';
		case '7d':
			return '7 days ago';
		case '30d':
			return '30 days ago';
		case '90d':
			return '90 days ago';
		default:
			return undefined;
	}
}

function isConflictText(message: string): boolean {
	return (
		/conflict/i.test(message) ||
		/fix conflicts/i.test(message) ||
		/could not apply/i.test(message) ||
		/could not revert/i.test(message)
	);
}

export class GitLogService {
	constructor(
		private readonly git: GitService,
		private readonly conflictService: ConflictService
	) {}

	async getBranchTree(repoRoot: string, repoName: string): Promise<LogBranchTree> {
		const { stdout } = await this.git.execGitCommand(repoRoot, [
			'for-each-ref',
			'--sort=-committerdate',
			'--format=%(refname)%1f%(refname:short)%1f%(HEAD)%1f%(upstream:track)',
			'refs/heads',
			'refs/remotes',
			'refs/tags',
		]);

		const local: Array<{ name: string; current: boolean; ahead?: number; behind?: number }> = [];
		const remote: Array<{ fullName: string; remote: string; shortName: string }> = [];
		const tags: string[] = [];
		let currentBranch: string | undefined;

		for (const line of stdout.split(/\r?\n/)) {
			if (!line) {
				continue;
			}
			const [refname, shortName, headFlag, trackRaw] = line.split('\x1f');
			if (!refname) {
				continue;
			}

			if (refname.startsWith('refs/heads/')) {
				const name = refname.slice('refs/heads/'.length);
				const current = (headFlag ?? '').trim() === '*';
				if (current) {
					currentBranch = name;
				}
				const track = trackRaw ?? '';
				const aheadMatch = /ahead\s+(\d+)/i.exec(track);
				const behindMatch = /behind\s+(\d+)/i.exec(track);
				local.push({
					name,
					current,
					ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
					behind: behindMatch ? Number(behindMatch[1]) : 0,
				});
			} else if (refname.startsWith('refs/remotes/')) {
				if (refname.endsWith('/HEAD')) {
					continue;
				}
				const rest = refname.slice('refs/remotes/'.length);
				const slash = rest.indexOf('/');
				if (slash <= 0) {
					continue;
				}
				const remoteName = rest.slice(0, slash);
				const branchShort = rest.slice(slash + 1);
				if (!branchShort || branchShort === 'HEAD') {
					continue;
				}
				remote.push({
					fullName: (shortName ?? rest).trim(),
					remote: remoteName,
					shortName: branchShort,
				});
			} else if (refname.startsWith('refs/tags/')) {
				const tagName = refname.slice('refs/tags/'.length);
				if (tagName) {
					tags.push(tagName);
				}
			}
		}

		local.sort((a, b) => {
			if (a.current !== b.current) {
				return a.current ? -1 : 1;
			}
			return a.name.localeCompare(b.name);
		});

		return {
			repoRoot,
			repoName,
			currentBranch,
			local,
			remote,
			tags: tags.slice(0, 100),
		};
	}

	async queryCommits(
		filter: LogFilter
	): Promise<{ commits: LogCommitEntry[]; hasMore: boolean }> {
		const limit = Math.max(20, Math.min(500, filter.limit ?? DEFAULT_PAGE_LIMIT));
		const skip = Math.max(0, filter.skip ?? 0);

		const args: string[] = [
			'log',
			'--topo-order',
			'--decorate=short',
			`--max-count=${limit + 1}`,
			`--skip=${skip}`,
			'--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%cr%x1f%ai%x1f%D%x1f%s%x1e',
		];

		const branch = filter.branch?.trim();
		if (branch && branch !== '__ALL__') {
			args.push(branch);
		} else {
			args.push('--all');
		}

		const query = filter.query?.trim();
		if (query) {
			if (!filter.caseSensitive) {
				args.push('--regexp-ignore-case');
			}
			if (filter.isRegex) {
				args.push('--extended-regexp');
			} else {
				args.push('--fixed-strings');
			}
			args.push(`--grep=${query}`);
		}

		const user = filter.user?.trim();
		if (user) {
			args.push('--regexp-ignore-case');
			args.push(`--author=${user}`);
		}

		const since = dateRangeToSinceArg(filter.date);
		if (since) {
			args.push(`--since=${since}`);
		}

		const pathFilter = filter.path?.trim();
		if (pathFilter) {
			args.push('--', pathFilter);
		}

		let stdout = '';
		try {
			const res = await this.git.execGitCommand(filter.repoRoot, args);
			stdout = res.stdout;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// Empty repository with no commits yet
			if (/does not have any commits yet/i.test(msg) || /bad default revision/i.test(msg)) {
				return { commits: [], hasMore: false };
			}
			throw err;
		}

		const records = stdout.split('\x1e');
		const commits: LogCommitEntry[] = [];

		for (const rec of records) {
			const clean = rec.replace(/^[\r\n]+/, '');
			if (!clean) {
				continue;
			}
			const fields = clean.split('\x1f');
			if (fields.length < 9) {
				continue;
			}
			const [hash, shortHash, parentsRaw, author, authorEmail, date, isoDate, deco, subject] =
				fields;
			const parents = parentsRaw
				.trim()
				.split(/\s+/)
				.filter(Boolean);

			commits.push({
				hash: hash.trim(),
				shortHash: shortHash.trim(),
				parents,
				author: author.trim(),
				authorEmail: authorEmail.trim(),
				date: date.trim(),
				isoDate: isoDate.trim(),
				refs: parseDecorationRefs(deco),
				subject: subject.replace(/[\r\n]+$/, ''),
			});
		}

		const hasMore = commits.length > limit;
		return {
			commits: hasMore ? commits.slice(0, limit) : commits,
			hasMore,
		};
	}

	async getCommitDetails(repoRoot: string, hash: string): Promise<LogCommitDetails> {
		const [metaRes, filesRes] = await Promise.all([
			this.git.execGitCommand(repoRoot, [
				'show',
				'--no-patch',
				'--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%ai%x1f%B',
				hash,
			]),
			this.git.execGitCommand(repoRoot, [
				'diff-tree',
				'--no-commit-id',
				'--name-status',
				'-r',
				'--root',
				'-M',
				hash,
			]),
		]);

		const parts = metaRes.stdout.split('\x1f');
		const commitHash = (parts[0] ?? hash).trim();
		const shortHash = (parts[1] ?? hash.slice(0, 8)).trim();
		const parents = (parts[2] ?? '')
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		const author = (parts[3] ?? '').trim();
		const authorEmail = (parts[4] ?? '').trim();
		const date = (parts[5] ?? '').trim();
		const message = (parts.slice(6).join('\x1f') ?? '').trim();

		const files: LogCommitFile[] = [];
		for (const line of filesRes.stdout.split(/\r?\n/)) {
			if (!line.trim()) {
				continue;
			}
			const cols = line.split('\t');
			if (cols.length < 2) {
				continue;
			}
			const rawStatus = cols[0].trim();
			const letter = rawStatus[0] || 'M';
			if ((letter === 'R' || letter === 'C') && cols.length >= 3) {
				files.push({
					status: letter,
					oldPath: cols[1].trim().replace(/\\/g, '/'),
					path: cols[2].trim().replace(/\\/g, '/'),
				});
			} else {
				files.push({
					status: letter,
					path: cols[1].trim().replace(/\\/g, '/'),
				});
			}
		}

		return {
			hash: commitHash,
			shortHash,
			parents,
			author,
			authorEmail,
			date,
			message,
			files,
		};
	}

	async openCommitFileDiff(
		repoRoot: string,
		hash: string,
		parents: string[],
		filePath: string,
		status: string,
		oldPath?: string
	): Promise<void> {
		const rightFsPath = path.join(repoRoot, filePath);
		const leftFsPath = path.join(repoRoot, oldPath || filePath);
		const shortHash = hash.slice(0, 8);
		const baseName = path.basename(filePath);
		const hasParent = parents.length > 0;
		const parentRef = hasParent ? parents[0] : '';

		if (!hasParent || status === 'A') {
			const rightUri = this.git.toGitUriForRef(rightFsPath, hash);
			if (!rightUri) {
				vscode.window.showWarningMessage('Git diff URI provider is unavailable.');
				return;
			}
			const doc = await vscode.workspace.openTextDocument(rightUri);
			await vscode.window.showTextDocument(doc, { preview: true });
			return;
		}

		if (status === 'D') {
			const leftUri = this.git.toGitUriForRef(leftFsPath, parentRef);
			if (!leftUri) {
				vscode.window.showWarningMessage('Git diff URI provider is unavailable.');
				return;
			}
			const doc = await vscode.workspace.openTextDocument(leftUri);
			await vscode.window.showTextDocument(doc, { preview: true });
			return;
		}

		const leftUri = this.git.toGitUriForRef(leftFsPath, parentRef);
		const rightUri = this.git.toGitUriForRef(rightFsPath, hash);
		if (!leftUri || !rightUri) {
			vscode.window.showWarningMessage('Git diff URI provider is unavailable.');
			return;
		}
		await vscode.commands.executeCommand(
			'vscode.diff',
			leftUri,
			rightUri,
			`${baseName} (${parentRef.slice(0, 8)} ↔ ${shortHash})`
		);
	}

	async cherryPick(
		repoRoot: string,
		repoName: string,
		hash: string
	): Promise<LogActionResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['cherry-pick', hash]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Cherry-picked ${hash.slice(0, 8)}.` };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await this.git.refreshRepositoriesNow([repoRoot]);
			const state = await this.conflictService
				.getRepoConflictState(repoRoot, repoName)
				.catch(() => undefined);
			if ((state && state.files.length > 0) || isConflictText(message)) {
				return { status: 'conflict', repoRoot, message };
			}
			return { status: 'failed', message };
		}
	}

	async revertCommit(
		repoRoot: string,
		repoName: string,
		hash: string
	): Promise<LogActionResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['revert', '--no-edit', hash]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Reverted ${hash.slice(0, 8)}.` };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await this.git.refreshRepositoriesNow([repoRoot]);
			const state = await this.conflictService
				.getRepoConflictState(repoRoot, repoName)
				.catch(() => undefined);
			if ((state && state.files.length > 0) || isConflictText(message)) {
				return { status: 'conflict', repoRoot, message };
			}
			return { status: 'failed', message };
		}
	}

	async resetBranchTo(
		repoRoot: string,
		hash: string,
		mode: 'soft' | 'mixed' | 'hard'
	): Promise<LogActionResult> {
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['reset', `--${mode}`, hash]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return {
				status: 'ok',
				message: `Reset current branch (${mode}) to ${hash.slice(0, 8)}.`,
			};
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async createBranchFromCommit(
		repoRoot: string,
		branchName: string,
		hash: string,
		checkout: boolean
	): Promise<LogActionResult> {
		const trimmed = branchName.trim();
		try {
			await this.git.runWithUserLogging(async () => {
				const args = checkout
					? ['checkout', '-b', trimmed, hash]
					: ['branch', trimmed, hash];
				await this.git.execGitCommandWithRetry(repoRoot, args);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Created branch '${trimmed}' at ${hash.slice(0, 8)}.` };
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async createTagFromCommit(
		repoRoot: string,
		tagName: string,
		hash: string
	): Promise<LogActionResult> {
		const trimmed = tagName.trim();
		try {
			await this.git.runWithUserLogging(async () => {
				await this.git.execGitCommandWithRetry(repoRoot, ['tag', trimmed, hash]);
			});
			await this.git.refreshRepositoriesNow([repoRoot]);
			return { status: 'ok', message: `Created tag '${trimmed}' at ${hash.slice(0, 8)}.` };
		} catch (err) {
			return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
		}
	}

	async getDiffAgainstLocal(repoRoot: string, hash: string): Promise<LogCommitFile[]> {
		const { stdout } = await this.git.execGitCommand(repoRoot, ['diff', '--name-status', hash]);
		const files: LogCommitFile[] = [];
		for (const line of stdout.split(/\r?\n/)) {
			if (!line.trim()) {
				continue;
			}
			const cols = line.split('\t');
			if (cols.length < 2) {
				continue;
			}
			const letter = cols[0].trim()[0] || 'M';
			files.push({
				status: letter,
				path: (cols[2] ?? cols[1]).trim().replace(/\\/g, '/'),
			});
		}
		return files;
	}
}
