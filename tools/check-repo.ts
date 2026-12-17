import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { checkFeatureBoundaries } from './feature-boundaries';
import { checkLayoutStability } from './layout-stability';
import { checkUiContrast } from './ui-contrast';
import { checkUiProse } from './ui-prose';
import { checkUiTruncation } from './ui-truncation';

const FORBIDDEN_LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] as const;
const FORBIDDEN_DIRS = ['src-tauri', '.husky', '.opencode', '.vscode'] as const;
const FORBIDDEN_LEGACY_FILES = ['static/bridge.js', 'scripts/bridge.ts'] as const;
const REQUIRED_FIXTURES = ['examples/example_uart.txt', 'examples/fpgara_output.txt'] as const;
const REQUIRED_STRUCTURAL_FILES = ['server/main.ts', 'Dockerfile', 'compose.yaml'] as const;

const NON_BUN_COMMAND_RE = /\b(?:npm|npx|yarn|pnpm)\s+/;
const RAW_HEX_COLOR_RE =
	/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F])/;
const ARBITRARY_VALUE_RE = /-\[[^\]]+\]|^\[[^\]]+\]$/;

interface ClassAttributeMatch {
	readonly line: number;
	readonly fragments: readonly string[];
}

function checkForbiddenPaths(rootDir: string, entries: readonly string[], kind: string): string[] {
	const errors: string[] = [];
	for (const entry of entries) {
		if (existsSync(join(rootDir, entry))) {
			errors.push(`Forbidden ${kind} present: ${entry}`);
		}
	}
	return errors;
}

function checkRequiredFiles(rootDir: string, entries: readonly string[], kind: string): string[] {
	const errors: string[] = [];
	for (const entry of entries) {
		if (!existsSync(join(rootDir, entry))) {
			errors.push(`Required ${kind} missing: ${entry}`);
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

function findNonBunInvocations(relativePath: string, content: string): string[] {
	const errors: string[] = [];
	const lines = content.split('\n');
	for (let index = 0; index < lines.length; index += 1) {
		if (NON_BUN_COMMAND_RE.test(lines[index])) {
			errors.push(`Forbidden non-Bun command invocation in ${relativePath}:${index + 1}`);
		}
	}
	return errors;
}

function checkNoNonBunInvocations(rootDir: string): string[] {
	const targets = ['package.json', 'lefthook.yml', ...collectWorkflowFiles(rootDir)];
	const errors: string[] = [];
	for (const target of targets) {
		const fullPath = join(rootDir, target);
		if (!existsSync(fullPath)) continue;
		errors.push(...findNonBunInvocations(target, readFileSync(fullPath, 'utf8')));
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

function readQuotedLiteral(
	source: string,
	start: number,
	quote: string
): { readonly value: string; readonly end: number } {
	let value = '';
	let index = start + 1;
	while (index < source.length) {
		const ch = source[index];
		if (ch === '\\' && index + 1 < source.length) {
			value += source[index + 1];
			index += 2;
			continue;
		}
		if (ch === quote) return { value, end: index };
		value += ch;
		index += 1;
	}
	return { value, end: source.length - 1 };
}

function skipTemplateLiteral(source: string, start: number): number {
	let index = start + 1;
	while (index < source.length) {
		const ch = source[index];
		if (ch === '\\') {
			index += 2;
			continue;
		}
		if (ch === '$' && source[index + 1] === '{') {
			index = findBalancedBraceEnd(source, index + 1) + 1;
			continue;
		}
		if (ch === '`') return index;
		index += 1;
	}
	return source.length - 1;
}

function pushNonEmpty(target: string[], value: string): void {
	if (value.length > 0) target.push(value);
}

function findBalancedBraceEnd(source: string, openIndex: number): number {
	let depth = 0;
	let index = openIndex;
	while (index < source.length) {
		const ch = source[index];
		if (ch === "'" || ch === '"') {
			index = readQuotedLiteral(source, index, ch).end + 1;
			continue;
		}
		if (ch === '`') {
			index = skipTemplateLiteral(source, index) + 1;
			continue;
		}
		if (ch === '{') depth += 1;
		if (ch === '}') depth -= 1;
		if (ch === '}' && depth === 0) return index;
		index += 1;
	}
	return source.length - 1;
}

function extractTemplateFragments(source: string, start: number, fragments: string[]): number {
	let chunk = '';
	let index = start + 1;
	while (index < source.length) {
		const ch = source[index];
		if (ch === '\\' && index + 1 < source.length) {
			chunk += source[index + 1];
			index += 2;
			continue;
		}
		if (ch === '$' && source[index + 1] === '{') {
			pushNonEmpty(fragments, chunk);
			chunk = '';
			const closeBrace = findBalancedBraceEnd(source, index + 1);
			extractExpressionStrings(source.slice(index + 2, closeBrace), fragments);
			index = closeBrace + 1;
			continue;
		}
		if (ch === '`') {
			pushNonEmpty(fragments, chunk);
			return index;
		}
		chunk += ch;
		index += 1;
	}
	pushNonEmpty(fragments, chunk);
	return source.length - 1;
}

function extractExpressionStrings(expression: string, fragments: string[]): void {
	let index = 0;
	while (index < expression.length) {
		const ch = expression[index];
		if (ch === "'" || ch === '"') {
			const parsed = readQuotedLiteral(expression, index, ch);
			pushNonEmpty(fragments, parsed.value);
			index = parsed.end + 1;
			continue;
		}
		if (ch === '`') {
			index = extractTemplateFragments(expression, index, fragments) + 1;
			continue;
		}
		index += 1;
	}
}

function extractClassExpressions(markup: string): ClassAttributeMatch[] {
	const matches: ClassAttributeMatch[] = [];
	const attrRe = /\bclass\s*=\s*/g;
	for (const match of markup.matchAll(attrRe)) {
		const valueStart = match.index + match[0].length;
		const opener = markup[valueStart];
		const line = lineNumberAt(markup, match.index);
		if (opener === '"' || opener === "'") {
			const parsed = readQuotedLiteral(markup, valueStart, opener);
			matches.push({ line, fragments: [parsed.value] });
			continue;
		}
		if (opener === '{') {
			const closeIndex = findBalancedBraceEnd(markup, valueStart);
			const fragments: string[] = [];
			extractExpressionStrings(markup.slice(valueStart + 1, closeIndex), fragments);
			matches.push({ line, fragments });
		}
	}
	return matches;
}

function checkClassTokens(relativePath: string, line: number, classText: string): string[] {
	const errors: string[] = [];
	const tokens = classText.split(/\s+/).filter(Boolean);
	for (const token of tokens) {
		const utility = stripTailwindVariants(token);
		if (RAW_HEX_COLOR_RE.test(utility)) {
			errors.push(`Raw hex color in Svelte markup ${relativePath}:${line}: ${token}`);
		} else if (ARBITRARY_VALUE_RE.test(utility)) {
			errors.push(`Arbitrary Tailwind value in Svelte markup ${relativePath}:${line}: ${token}`);
		}
	}
	return errors;
}

function scanSvelteMarkup(rootDir: string, filePath: string): string[] {
	const relativePath = relative(rootDir, filePath);
	const markup = stripScriptAndStyle(readFileSync(filePath, 'utf8'));
	const errors: string[] = [];
	for (const entry of extractClassExpressions(markup)) {
		for (const fragment of entry.fragments) {
			errors.push(...checkClassTokens(relativePath, entry.line, fragment));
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
		...checkForbiddenPaths(rootDir, FORBIDDEN_LEGACY_FILES, 'legacy bridge file'),
		...checkNoNonBunInvocations(rootDir),
		...checkRequiredFiles(rootDir, REQUIRED_FIXTURES, 'fixture'),
		...checkRequiredFiles(rootDir, REQUIRED_STRUCTURAL_FILES, 'structural file'),
		...checkSvelteMarkup(rootDir),
		...checkUiContrast(rootDir),
		...checkUiProse(rootDir),
		...checkUiTruncation(rootDir),
		...checkLayoutStability(rootDir),
		...checkFeatureBoundaries(rootDir)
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
