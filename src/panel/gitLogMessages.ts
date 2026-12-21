import {
	LogBranchTree,
	LogCommitDetails,
	LogCommitEntry,
	LogDateRange,
} from '../git/GitLogService';

export type GitLogRepoOption = {
	rootPath: string;
	name: string;
	branch?: string;
};

export type GitLogStatePayload = {
	repos: GitLogRepoOption[];
	selectedRepoRoot?: string;
	branchTree?: LogBranchTree;
	branchTrees: LogBranchTree[];
	commits: LogCommitEntry[];
	hasMore: boolean;
	selectedBranch: string;
	query: string;
	isRegex: boolean;
	caseSensitive: boolean;
	user: string;
	date: LogDateRange;
	path: string;
	loading: boolean;
	error?: string;
};

export type GitLogHostToWebview =
	| { type: 'state'; payload: GitLogStatePayload }
	| { type: 'appendCommits'; commits: LogCommitEntry[]; hasMore: boolean }
	| { type: 'commitDetails'; details: LogCommitDetails }
	| { type: 'busy'; busy: boolean; message?: string }
	| { type: 'error'; message: string };

export type GitLogWebviewToHost =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'selectRepo'; repoRoot: string }
	| { type: 'selectRepoBranch'; repoRoot: string; branch: string }
	| {
			type: 'applyFilter';
			branch: string;
			query: string;
			isRegex: boolean;
			caseSensitive?: boolean;
			user: string;
			date: LogDateRange;
			path: string;
	  }
	| { type: 'loadMore' }
	| { type: 'selectCommit'; hash: string }
	| {
			type: 'openCommitFileDiff';
			hash: string;
			parents: string[];
			path: string;
			status: string;
			oldPath?: string;
	  }
	| { type: 'cherryPick'; hash: string }
	| { type: 'revertCommit'; hash: string }
	| { type: 'resetToHere'; hash: string; shortHash: string }
	| { type: 'newBranchFromCommit'; hash: string; shortHash: string }
	| { type: 'newTagFromCommit'; hash: string; shortHash: string }
	| { type: 'compareWithLocal'; hash: string; shortHash: string }
	| { type: 'copyHash'; hash: string };
