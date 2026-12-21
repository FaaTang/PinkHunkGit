import * as vscode from 'vscode';
import { Repository } from '../git/git';
import {
	collectDiffsForCommitMessage,
	resolveEffectiveCommitMessageLocale,
} from './generateCommitMessage';

export const AI_BASE_URL_SETTING = 'copyIdeaGitUi.ai.baseUrl';
export const AI_API_KEY_SETTING = 'copyIdeaGitUi.ai.apiKey';
export const AI_MODEL_SETTING = 'copyIdeaGitUi.ai.model';

export type OpenAiCompatibleConfig = {
	baseUrl: string;
	apiKey: string;
	model: string;
};

export function getOpenAiCompatibleConfig(): OpenAiCompatibleConfig | undefined {
	const cfg = vscode.workspace.getConfiguration();
	const baseUrl = (cfg.get<string>(AI_BASE_URL_SETTING) ?? '').trim().replace(/\/+$/, '');
	const apiKey = (cfg.get<string>(AI_API_KEY_SETTING) ?? '').trim();
	const model = (cfg.get<string>(AI_MODEL_SETTING) ?? '').trim();
	if (!baseUrl || !apiKey || !model) {
		return undefined;
	}
	return { baseUrl, apiKey, model };
}

function resolveChatCompletionsUrl(baseUrl: string): string {
	if (/\/chat\/completions$/i.test(baseUrl)) {
		return baseUrl;
	}
	return `${baseUrl}/chat/completions`;
}

/**
 * Generate a commit message silently via any OpenAI-compatible HTTP endpoint
 * (zero sidebar switching, works across all VS Code-based IDEs).
 */
export async function generateCommitMessageWithOpenAiApi(
	config: OpenAiCompatibleConfig,
	repo: Repository,
	relativePaths: string[],
	customPrompt = ''
): Promise<string> {
	const diffs = await collectDiffsForCommitMessage(repo, relativePaths);
	if (!diffs.trim()) {
		throw new Error('No diff content found for the selected files.');
	}

	const locale = resolveEffectiveCommitMessageLocale(customPrompt);
	const languageRule = locale.wantsCjk
		? 'Write the commit subject and bullet points strictly in Simplified Chinese.'
		: 'Write a clear, concise conventional commit message.';

	const systemParts = [
		'You are a senior software engineer writing a concise, accurate Git commit message based strictly on the provided diff.',
		languageRule,
		'Format: first line is a conventional commit subject (e.g. feat(scope): ... / fix(scope): ...), followed by a blank line and 1-5 short bullet points starting with "- ".',
		'Do NOT wrap output in markdown code fences. Do NOT write vague subjects like "update N files".',
	];
	if (customPrompt.trim()) {
		systemParts.push(`Additional mandatory rules:\n${customPrompt.trim()}`);
	}

	const maxDiffChars = 24_000;
	const trimmedDiff =
		diffs.length > maxDiffChars
			? `${diffs.slice(0, maxDiffChars)}\n\n... (diff truncated)`
			: diffs;

	const userContent = [
		`Selected files (${relativePaths.length}):`,
		...relativePaths.slice(0, 60).map((p) => `- ${p}`),
		'',
		'Git diff:',
		trimmedDiff,
	].join('\n');

	const url = resolveChatCompletionsUrl(config.baseUrl);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30_000);

	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${config.apiKey}`,
			},
			body: JSON.stringify({
				model: config.model,
				temperature: 0.2,
				messages: [
					{ role: 'system', content: systemParts.join('\n\n') },
					{ role: 'user', content: userContent },
				],
			}),
			signal: controller.signal,
		});

		if (!response.ok) {
			const errText = await response.text().catch(() => '');
			throw new Error(
				`AI API returned HTTP ${response.status}: ${errText.slice(0, 300) || response.statusText}`
			);
		}

		const data = (await response.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
		};
		const content = data?.choices?.[0]?.message?.content?.trim() ?? '';
		if (!content) {
			throw new Error('AI API returned an empty commit message.');
		}
		return content.replace(/^```[\w-]*\s*|\s*```$/g, '').trim();
	} catch (err) {
		if (err instanceof Error && err.name === 'AbortError') {
			throw new Error('AI API request timed out after 30s.');
		}
		throw err;
	} finally {
		clearTimeout(timer);
	}
}
