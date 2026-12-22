import { ChangeItem, SyncMode } from './messages';

export type PushCommitItem = {
	hash: string;
	shortHash: string;
	subject: string;
	author: string;
	date: string;
};

export type PushCommitFileItem = {
	path: string;
	status: string;
};

export type PushCommitDetails = {
	repoRoot: string;
	repoName: string;
	hash: string;
	shortHash: string;
	subject: string;
	message: string;
	author: string;
	email: string;
	date: string;
	files: PushCommitFileItem[];
};

export type PushTarget = {
	repoRoot: string;
	repoName: string;
	branch?: string;
	upstream?: string;
	remote?: string;
	upstreamBranch?: string;
	ahead?: number;
	behind?: number;
	/** IDEA-style label with repo name, e.g. `main (PinkHunkDB) → origin : main` */
	label: string;
	commits: PushCommitItem[];
};

export type PushDialogPayload = {
	targets: PushTarget[];
	activeRepoRoot?: string;
	/** Remaining roots for conflict / multi-push resume (host queue). Not UI checkmarks. */
	pendingRepoRoots?: string[];
	/**
	 * Roots that should stay checked in the confirm list.
	 * Frozen when the dialog opens with a selection or when Push starts.
	 */
	selectionRepoRoots?: string[];
	/** One-shot: re-apply selectionRepoRoots / pendingRepoRoots as checkmarks. */
	applyPendingSelection?: boolean;
	busy?: boolean;
};

export type PushRejectedPayload = {
	message: string;
	repoRoot?: string;
	repoName: string;
	branch?: string;
	upstream?: string;
	behind?: number;
	ahead?: number;
};

export type SyncConflictPayload = {
	mode: SyncMode;
	message: string;
	conflicts: ChangeItem[];
	repoRoot?: string;
	repoName: string;
	branch?: string;
	upstream?: string;
};

export type AskPushPayload = {
	repoRoot?: string;
	repoName: string;
	branch?: string;
	upstream?: string;
	ahead?: number;
	behind?: number;
	summary: string;
};

export type SyncPreviewPayload = {
	mode: SyncMode;
	repoRoot?: string;
	repoName: string;
	branch?: string;
	upstream?: string;
	commits: PushCommitItem[];
	blockers: string[];
};

export type PreviousRemoteTagItem = {
	repoRoot: string;
	repoName: string;
	tagName?: string;
	error?: string;
};

export type PushHostToWebview =
	| { type: 'state'; payload: PushDialogPayload }
	| { type: 'busy'; busy: boolean; message?: string }
	| { type: 'error'; message: string }
	| { type: 'tagResult'; success: boolean; message: string }
	| { type: 'previousRemoteTags'; requestId: number; items: PreviousRemoteTagItem[] }
	| { type: 'openNewTag'; repoRoots: string[] }
	| { type: 'showRejected'; payload: PushRejectedPayload }
	| { type: 'showSyncPreview'; payload: SyncPreviewPayload }
	| { type: 'showSyncConflict'; payload: SyncConflictPayload }
	| { type: 'showAskPush'; payload: AskPushPayload }
	| { type: 'commitDetails'; payload: PushCommitDetails }
	| { type: 'close' };

export type PushTagsMode = 'none' | 'all' | 'current';

export type PushWebviewToHost =
	| { type: 'ready' }
	| { type: 'cancel' }
	| { type: 'pull'; repoRoots: string[] }
	| { type: 'push'; repoRoots: string[]; pushTags?: boolean; tagsMode?: PushTagsMode; forceWithLease?: boolean }
	| { type: 'pushSyncPreview'; mode: SyncMode; repoRoot?: string }
	| { type: 'pushSyncConfirm'; mode: SyncMode; repoRoot?: string }
	| { type: 'pushSync'; mode: SyncMode; repoRoot?: string }
	/** From Rejected: merge current + remaining repos without per-repo preview; stop at Ask Push. */
	| { type: 'pushBatchMerge'; repoRoot?: string }
	| { type: 'syncAbort'; repoRoot?: string }
	| { type: 'syncContinue'; repoRoot?: string }
	| { type: 'openConflict'; path: string; repoRoot?: string }
	| { type: 'resolveConflict'; path: string; side: 'yours' | 'theirs'; mode: SyncMode; repoRoot?: string }
	| { type: 'askPushConfirm'; repoRoot?: string; pushTags?: boolean; tagsMode?: PushTagsMode; forceWithLease?: boolean }
	| { type: 'askPushCancel' }
	| {
			type: 'createTag';
			tags: Array<{ repoRoot: string; tagName: string }>;
	  }
	| { type: 'getPreviousRemoteTags'; repoRoots: string[]; requestId: number }
	| { type: 'selectTarget'; repoRoot: string }
	| { type: 'getCommitDetails'; repoRoot: string; hash: string }
	| { type: 'openCommitFileDiff'; repoRoot: string; hash: string; path: string }
	| { type: 'refresh' };
