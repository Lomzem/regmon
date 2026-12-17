import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse } from 'svelte/compiler';

export interface UiTruncationViolation {
	readonly file: string;
	readonly line: number;
	readonly rule: 'parse-error' | 'legible-field-truncation' | 'missing-truncation-title';
	readonly message: string;
}

type AstRecord = Record<string, unknown>;

const LEGIBLE_DATA_ATTRIBUTES = new Set([
	'data-legible',
	'data-field-name',
	'data-field-label',
	'data-field-value',
	'data-enum-value'
]);

const ELEMENT_NODE_TYPES = new Set([
	'RegularElement',
	'Component',
	'SvelteElement',
	'SvelteComponent'
]);

const BRANCH_KEYS = [
	'fragment',
	'consequent',
	'alternate',
	'body',
	'fallback',
	'pending',
	'then',
	'catch'
] as const;

const LINE_CLAMP_RE = /^line-clamp-(?!none$).+/;

function toPosix(path: string): string {
	return path.replace(/\\/g, '/');
}

function asRecord(value: unknown): AstRecord | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	return value as AstRecord;
}

function asNodeList(value: unknown): AstRecord[] {
	if (!Array.isArray(value)) return [];
	const out: AstRecord[] = [];
	for (const entry of value) {
		const rec = asRecord(entry);
		if (rec) out.push(rec);
	}
	return out;
}

function asAttributeParts(value: unknown): AstRecord[] {
	if (Array.isArray(value)) return asNodeList(value);
	const single = asRecord(value);
	return single ? [single] : [];
}

function lineAtOffset(source: string, offset: number): number {
	let line = 1;
	const limit = Math.min(offset, source.length);
	for (let index = 0; index < limit; index += 1) {
		if (source.charCodeAt(index) === 10) line += 1;
	}
	return line;
}

function nodeLine(source: string, node: AstRecord): number {
	return typeof node.start === 'number' ? lineAtOffset(source, node.start) : 1;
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

function isTruncationUtility(token: string): boolean {
	const utility = stripTailwindVariants(token);
	if (utility === 'truncate' || utility === 'text-ellipsis') return true;
	return LINE_CLAMP_RE.test(utility);
}

function collectExpressionStrings(value: unknown, out: string[]): void {
	if (Array.isArray(value)) {
		for (const item of value) collectExpressionStrings(item, out);
		return;
	}
	const node = asRecord(value);
	if (!node) return;
	if (node.type === 'Literal' && typeof node.value === 'string') {
		out.push(node.value);
		return;
	}
	if (node.type === 'TemplateElement') {
		const raw = asRecord(node.value);
		if (typeof raw?.cooked === 'string') out.push(raw.cooked);
		return;
	}
	for (const [key, child] of Object.entries(node)) {
		if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
		collectExpressionStrings(child, out);
	}
}

function collectClassStringsFromAttribute(attr: AstRecord): string[] {
	if (attr.type === 'ClassDirective' && typeof attr.name === 'string') {
		return [attr.name];
	}
	if (attr.type !== 'Attribute' || attr.name !== 'class') return [];

	const fragments: string[] = [];
	for (const part of asAttributeParts(attr.value)) {
		if (part.type === 'Text' && typeof part.data === 'string') {
			fragments.push(part.data);
		} else if (part.type === 'ExpressionTag') {
			collectExpressionStrings(part.expression, fragments);
		}
	}
	return fragments;
}

function collectTruncationTokens(fragment: string, out: string[]): void {
	for (const token of fragment.split(/\s+/).filter(Boolean)) {
		if (isTruncationUtility(token)) out.push(token);
	}
}

function findTruncationTokens(node: AstRecord): string[] {
	const found: string[] = [];
	for (const attr of asNodeList(node.attributes)) {
		for (const fragment of collectClassStringsFromAttribute(attr)) {
			collectTruncationTokens(fragment, found);
		}
	}
	return found;
}

function hasAttributeInSet(node: AstRecord, names: ReadonlySet<string>): boolean {
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type === 'Attribute' && typeof attr.name === 'string' && names.has(attr.name)) {
			return true;
		}
	}
	return false;
}

function hasTitleAttribute(node: AstRecord): boolean {
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type !== 'Attribute' || attr.name !== 'title') continue;
		if (attr.value === true) return false;
		const parts = asAttributeParts(attr.value);
		if (parts.some((part) => part.type === 'ExpressionTag')) return true;
		const staticText = parts
			.filter((part) => part.type === 'Text' && typeof part.data === 'string')
			.map((part) => part.data as string)
			.join('')
			.trim();
		if (staticText.length > 0) return true;
	}
	return false;
}

function isStaticTextFragment(fragment: AstRecord | null): boolean {
	if (!fragment) return true;
	for (const child of asNodeList(fragment.nodes)) {
		if (child.type === 'Text' || child.type === 'Comment') continue;
		if (child.type !== 'RegularElement') return false;
		if (!isStaticTextFragment(asRecord(child.fragment))) return false;
	}
	return true;
}

function isLegibleElement(node: AstRecord, insideLegibleData: boolean): boolean {
	if (insideLegibleData) return true;
	if (hasAttributeInSet(node, LEGIBLE_DATA_ATTRIBUTES)) return true;
	return node.type === 'RegularElement' && node.name === 'dd';
}

function checkElementTruncation(
	node: AstRecord,
	legible: boolean,
	source: string,
	file: string,
	violations: UiTruncationViolation[]
): void {
	const tokens = findTruncationTokens(node);
	if (tokens.length === 0) return;

	const tokenList = tokens.join(', ');
	if (legible) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'legible-field-truncation',
			message: `Forbidden truncation class (${tokenList}) on legible data element; wrap text instead`
		});
		return;
	}

	if (hasTitleAttribute(node)) return;
	if (isStaticTextFragment(asRecord(node.fragment))) return;

	violations.push({
		file,
		line: nodeLine(source, node),
		rule: 'missing-truncation-title',
		message: `Truncated dynamic element (${tokenList}) must carry a title attribute for full-text access`
	});
}

function visitNode(
	node: AstRecord,
	insideLegibleData: boolean,
	source: string,
	file: string,
	violations: UiTruncationViolation[]
): void {
	if (ELEMENT_NODE_TYPES.has(String(node.type))) {
		const legible = isLegibleElement(node, insideLegibleData);
		checkElementTruncation(node, legible, source, file, violations);
		const childFragment = asRecord(node.fragment);
		if (childFragment) {
			visitFragment(childFragment, legible, source, file, violations);
		}
		return;
	}

	for (const key of BRANCH_KEYS) {
		const branch = asRecord(node[key]);
		if (!branch) continue;
		if (branch.type === 'Fragment') {
			visitFragment(branch, insideLegibleData, source, file, violations);
		} else {
			visitNode(branch, insideLegibleData, source, file, violations);
		}
	}
}

function visitFragment(
	fragment: AstRecord,
	insideLegibleData: boolean,
	source: string,
	file: string,
	violations: UiTruncationViolation[]
): void {
	for (const child of asNodeList(fragment.nodes)) {
		visitNode(child, insideLegibleData, source, file, violations);
	}
}

export function checkUiTruncationSource(source: string, file: string): UiTruncationViolation[] {
	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parse(source, { filename: file, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		const message = parsed.left instanceof Error ? parsed.left.message : String(parsed.left);
		return [{ file, line: 1, rule: 'parse-error', message: `Svelte parse error: ${message}` }];
	}

	const root = asRecord(parsed.right);
	const fragment = asRecord(root?.fragment);
	if (!fragment) return [];

	const violations: UiTruncationViolation[] = [];
	visitFragment(fragment, false, source, file, violations);
	return violations;
}

function collectFeatureSvelteFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectFeatureSvelteFiles(fullPath));
		} else if (entry.isFile() && entry.name.endsWith('.svelte')) {
			results.push(fullPath);
		}
	}
	return results;
}

export function checkUiTruncation(rootDir: string): string[] {
	const files = collectFeatureSvelteFiles(join(rootDir, 'src', 'lib', 'features'));
	const errors: string[] = [];
	for (const fullPath of files) {
		const relPath = toPosix(relative(rootDir, fullPath));
		const violations = checkUiTruncationSource(readFileSync(fullPath, 'utf8'), relPath);
		for (const violation of violations) {
			errors.push(
				`[regmon/no-ui-truncation] ${violation.file}:${violation.line}: ${violation.message}`
			);
		}
	}
	return errors;
}
