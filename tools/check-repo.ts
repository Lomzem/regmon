import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const FORBIDDEN_LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] as const;
const FORBIDDEN_DIRS = ['src-tauri', '.husky', '.opencode', '.vscode'] as const;
const REQUIRED_FIXTURES = ['examples/example_uart.txt', 'examples/fpgara_output.txt'] as const;

const NPM_COMMAND_RE = /\b(?:npm|npx)\s+/;
const RAW_HEX_COLOR_RE =
	/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F])/;
const ARBITRARY_UTILITY_RE =
	/^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|w|min-w|max-w|h|min-h|max-h|size|text|bg|border|border-t|border-r|border-b|border-l|ring|outline|fill|stroke|top|right|bottom|left|inset|inset-x|inset-y|rounded|leading|tracking|translate-x|translate-y)-\[[^\]]+\]!?$/;

function checkForbiddenPaths(rootDir: string, entries: readonly string[], kind: string): string[] {
	const errors: string[] = [];
	for (const entry of entries) {
		if (existsSync(join(rootDir, entry))) {
			errors.push(`Forbidden ${kind} present: ${entry}`);
		}
	}
	return errors;
}

function checkRequiredFiles(rootDir: string, entries: readonly string[]): string[] {
	const errors: string[] = [];
	for (const entry of entries) {
		if (!existsSync(join(rootDir, entry))) {
			errors.push(`Required fixture missing: ${entry}`);
		}
	}
	return errors;
}

function collectWorkflowFiles(rootDir: string): string[] {
	const workflowDir = join(rootDir, '.github', 'workflows');
	if (!existsSync(workflowDir)) return [];
	return readdirSync(workflowDir)
		.filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
		.map((name) => join('.github', 'workflows', name));
}

function findNpmInvocations(relativePath: string, content: string): string[] {
	const errors: string[] = [];
	const lines = content.split('\n');
	for (let index = 0; index < lines.length; index += 1) {
		if (NPM_COMMAND_RE.test(lines[index])) {
			errors.push(`Forbidden npm/npx invocation in ${relativePath}:${index + 1}`);
		}
	}
	return errors;
}

function checkNoNpmInvocations(rootDir: string): string[] {
	const targets = ['package.json', 'lefthook.yml', ...collectWorkflowFiles(rootDir)];
	const errors: string[] = [];
	for (const target of targets) {
		const fullPath = join(rootDir, target);
		if (!existsSync(fullPath)) continue;
		errors.push(...findNpmInvocations(target, readFileSync(fullPath, 'utf8')));
	}
	return errors;
}

function collectSvelteFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectSvelteFiles(fullPath));
		} else if (entry.isFile() && entry.name.endsWith('.svelte')) {
			results.push(fullPath);
		}
	}
	return results;
}

function stripScriptAndStyle(source: string): string {
	return source.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, (block) =>
		block.replace(/[^\n]/g, ' ')
	);
}

function lineNumberAt(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset; index += 1) {
		if (text.charCodeAt(index) === 10) line += 1;
	}
	return line;
}

function stripTailwindVariants(token: string): string {
	let bracketDepth = 0;
	let lastColon = -1;
	for (let index = 0; index < token.length; index += 1) {
		const ch = token[index];
		if (ch === '[') bracketDepth += 1;
		else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
		else if (ch === ':' && bracketDepth === 0) lastColon = index;
	}
	return lastColon === -1 ? token : token.slice(lastColon + 1);
}

function extractStringLiterals(expression: string): string[] {
	const strings: string[] = [];
	const literalRe = /'([^']*)'|"([^"]*)"|`([^`]*)`/g;
	for (const match of expression.matchAll(literalRe)) {
		const value = match[1] ?? match[2] ?? match[3] ?? '';
		if (value.length > 0) strings.push(value);
	}
	return strings;
}

function checkClassTokens(relativePath: string, line: number, classText: string): string[] {
	const errors: string[] = [];
	const tokens = classText.split(/\s+/).filter(Boolean);
	for (const token of tokens) {
		const utility = stripTailwindVariants(token);
		if (RAW_HEX_COLOR_RE.test(utility)) {
			errors.push(`Raw hex color in Svelte markup ${relativePath}:${line}: ${token}`);
		} else if (ARBITRARY_UTILITY_RE.test(utility)) {
			errors.push(`Arbitrary Tailwind value in Svelte markup ${relativePath}:${line}: ${token}`);
		}
	}
	return errors;
}

function scanSvelteMarkup(rootDir: string, filePath: string): string[] {
	const relativePath = relative(rootDir, filePath);
	const markup = stripScriptAndStyle(readFileSync(filePath, 'utf8'));
	const errors: string[] = [];
	const attrRe = /\bclass\s*=\s*(?:"([^"]*)"|\{([^{}]*)\})/g;
	for (const match of markup.matchAll(attrRe)) {
		const line = lineNumberAt(markup, match.index);
		const classFragments =
			match[1] !== undefined ? [match[1]] : extractStringLiterals(match[2] ?? '');
		for (const fragment of classFragments) {
			errors.push(...checkClassTokens(relativePath, line, fragment));
		}
	}
	return errors;
}

function checkSvelteMarkup(rootDir: string): string[] {
	const svelteFiles = collectSvelteFiles(join(rootDir, 'src'));
	const errors: string[] = [];
	for (const filePath of svelteFiles) {
		errors.push(...scanSvelteMarkup(rootDir, filePath));
	}
	return errors;
}

function main(): void {
	const rootDir = process.cwd();
	const errors = [
		...checkForbiddenPaths(rootDir, FORBIDDEN_LOCKFILES, 'lockfile'),
		...checkForbiddenPaths(rootDir, FORBIDDEN_DIRS, 'legacy directory'),
		...checkNoNpmInvocations(rootDir),
		...checkRequiredFiles(rootDir, REQUIRED_FIXTURES),
		...checkSvelteMarkup(rootDir)
	];

	if (errors.length === 0) {
		console.log('check:repo passed');
		return;
	}

	for (const error of errors) {
		console.error(`ERROR: ${error}`);
	}
	process.exit(1);
}

main();
