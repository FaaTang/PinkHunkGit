import { ConflictOperation, RepoConflictState } from '../git/ConflictService';

export type ConflictsDialogPayload = {
	repos: RepoConflictState[];
	selectedRepoRoot?: string;
	busy: boolean;
	infoMessage?: string;
	errorMessage?: string;
};

export type ConflictsHostToWebview =
	| { type: 'state'; payload: ConflictsDialogPayload }
	| { type: 'busy'; busy: boolean; message?: string }
	| { type: 'error'; message: string }
	| { type: 'info'; message: string }
	| { type: 'close' };

export type ConflictsWebviewToHost =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'selectRepo'; repoRoot: string }
	| { type: 'acceptYours'; repoRoot: string; paths: string[] }
	| { type: 'acceptTheirs'; repoRoot: string; paths: string[] }
	| { type: 'openMerge'; repoRoot: string; path: string }
	| { type: 'openExternalMerge'; repoRoot: string; path: string }
	| { type: 'openFile'; repoRoot: string; path: string }
	| { type: 'continueOperation'; repoRoot: string; operation: ConflictOperation }
	| { type: 'abortOperation'; repoRoot: string; operation: ConflictOperation }
	| { type: 'close' };
