import * as vscode from 'vscode';

export const SIDE_BY_SIDE_DIFF_SETTING = 'copyIdeaGitUi.forceSideBySideDiff';
const APPLIED_KEY = 'sideBySideDiff.applied';

/**
 * Enable VS Code's side-by-side Diff view (`diffEditor.renderSideBySide: true`)
 * and prevent auto-collapsing into inline view on narrower windows
 * (`diffEditor.useInlineViewWhenSpaceIsLimited: false`) once on install.
 * Uses globalState so a later manual toggle in VS Code settings is respected.
 */
export function registerSideBySideDiff(context: vscode.ExtensionContext): vscode.Disposable {
	void ensureSideBySideDiff(context, false);

	return vscode.workspace.onDidChangeConfiguration((e) => {
		if (!e.affectsConfiguration(SIDE_BY_SIDE_DIFF_SETTING)) {
			return;
		}
		void ensureSideBySideDiff(context, true);
	});
}

async function ensureSideBySideDiff(
	context: vscode.ExtensionContext,
	forceWhenEnabled: boolean
): Promise<void> {
	const enabled = vscode.workspace
		.getConfiguration()
		.get<boolean>(SIDE_BY_SIDE_DIFF_SETTING, true);
	if (!enabled) {
		return;
	}

	if (!forceWhenEnabled && context.globalState.get<boolean>(APPLIED_KEY) === true) {
		// Also apply useInlineViewWhenSpaceIsLimited once for upgrades from earlier version.
		const diffEditor = vscode.workspace.getConfiguration('diffEditor');
		if (diffEditor.inspect<boolean>('useInlineViewWhenSpaceIsLimited')?.globalValue === undefined) {
			await diffEditor.update(
				'useInlineViewWhenSpaceIsLimited',
				false,
				vscode.ConfigurationTarget.Global
			);
		}
		return;
	}

	const diffEditor = vscode.workspace.getConfiguration('diffEditor');
	if (diffEditor.inspect<boolean>('renderSideBySide')?.globalValue !== true) {
		await diffEditor.update('renderSideBySide', true, vscode.ConfigurationTarget.Global);
	}
	if (diffEditor.inspect<boolean>('useInlineViewWhenSpaceIsLimited')?.globalValue !== false) {
		await diffEditor.update(
			'useInlineViewWhenSpaceIsLimited',
			false,
			vscode.ConfigurationTarget.Global
		);
	}
	await context.globalState.update(APPLIED_KEY, true);
}
