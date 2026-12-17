import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse } from 'svelte/compiler';

export type UiTruncationRule =
	| 'parse-error'
	| 'legible-field-truncation'
	| 'disallowed-file-truncation'
	| 'missing-truncation-title'
	| 'css-truncation';

export interface UiTruncationViolation {
	readonly file: string;
	readonly line: number;
	readonly rule: UiTruncationRule;
	readonly message: string;
}

type AstRecord = Record<string, unknown>;

export const TRUNCATION_FILE_ALLOWLIST: Readonly<Record<string, string>> = {
	'src/lib/features/monitor/Watch.svelte':
		'Compact watch table register-name column; full name in title and Inspector',
	'src/lib/features/device-session/ConnectionControl.svelte':
		'Fixed-width header status chip; full status in title',
	'src/lib/features/monitor/Find.svelte':
		'Single-line search palette result row and match chip; full text in title and Inspector',
	'src/lib/features/monitor/Monitor.svelte':
		'Fixed-width baseline toolbar chip; full baseline timestamp in title',
	'src/lib/features/register-map/RdlControl.svelte':
		'Fixed-width toolbar RDL filename chip; full filename in title and aria-label'
};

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

const OVERFLOW_CLIP_UTILITIES = new Set([
	'overflow-hidden',
	'overflow-x-hidden',
	'overflow-clip',
	'overflow-x-clip'
]);

const LINE_CLAMP_RE = /^line-clamp-(?!none$).+/;
const CSS_TRUNCATION_RE =
	/(?:text-overflow\s*:\s*ellipsis|-webkit-line-clamp\s*:\s*(?!none\b)[^;}\s]+)/gi;
const CSS_LINE_CLAMP_VALUE_RE = /^(?!none$).+/i;
const CSS_OVERFLOW_CLIP_RE = /\boverflow(?:-[xy])?\s*:\s*(?:hidden|clip)\b/i;
const CSS_WHITE_SPACE_NOWRAP_RE = /\bwhite-space\s*:\s*nowrap\b/i;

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
	if (node.type === 'Property' && node.computed !== true) {
		const keyNode = asRecord(node.key);
		if (keyNode?.type === 'Identifier' && typeof keyNode.name === 'string') {
			out.push(keyNode.name);
		}
	}
	for (const [key, child] of Object.entries(node)) {
		if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
		collectExpressionStrings(child, out);
	}
}

function collectAttributeTextParts(attr: AstRecord): string[] {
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

function collectClassStringsFromAttribute(attr: AstRecord): string[] {
	if (attr.type === 'ClassDirective' && typeof attr.name === 'string') {
		return [attr.name];
	}
	if (attr.type !== 'Attribute' || attr.name !== 'class') return [];
	return collectAttributeTextParts(attr);
}

function collectClassTokens(node: AstRecord): string[] {
	const tokens: string[] = [];
	for (const attr of asNodeList(node.attributes)) {
		for (const fragment of collectClassStringsFromAttribute(attr)) {
			tokens.push(...fragment.split(/\s+/).filter(Boolean));
		}
	}
	return tokens;
}

function findTruncationTokens(tokens: readonly string[]): string[] {
	const found: string[] = [];
	for (const token of tokens) {
		if (isTruncationUtility(token)) found.push(token);
	}
	return found;
}

function inspectStyleAttrOverflowFlags(
	attr: AstRecord,
	flags: { overflowClip: boolean; nowrap: boolean }
): void {
	if (attr.type === 'StyleDirective' && typeof attr.name === 'string') {
		const prop = attr.name.toLowerCase();
		const value = collectAttributeTextParts(attr).join('').trim();
		if ((prop === 'overflow' || prop === 'overflow-x') && /^(?:hidden|clip)$/i.test(value)) {
			flags.overflowClip = true;
		}
		if (prop === 'white-space' && /^nowrap$/i.test(value)) {
			flags.nowrap = true;
		}
		return;
	}
	if (attr.type !== 'Attribute' || attr.name !== 'style') return;
	const combined = collectAttributeTextParts(attr).join(';');
	if (CSS_OVERFLOW_CLIP_RE.test(combined)) flags.overflowClip = true;
	if (CSS_WHITE_SPACE_NOWRAP_RE.test(combined)) flags.nowrap = true;
}

function hasOverflowNowrapClipping(node: AstRecord, tokens: readonly string[]): boolean {
	const flags = { overflowClip: false, nowrap: false };
	for (const token of tokens) {
		const utility = stripTailwindVariants(token);
		if (OVERFLOW_CLIP_UTILITIES.has(utility)) flags.overflowClip = true;
		if (utility === 'whitespace-nowrap') flags.nowrap = true;
	}
	for (const attr of asNodeList(node.attributes)) {
		inspectStyleAttrOverflowFlags(attr, flags);
	}
	return flags.overflowClip && flags.nowrap;
}

function findInlineCssTruncation(node: AstRecord): string[] {
	const matches: string[] = [];
	for (const attr of asNodeList(node.attributes)) {
		collectInlineCssMatchesFromAttr(attr, matches);
	}
	return matches;
}

function collectInlineCssMatchesFromAttr(attr: AstRecord, matches: string[]): void {
	if (attr.type === 'StyleDirective' && typeof attr.name === 'string') {
		const prop = attr.name.toLowerCase();
		const value = collectAttributeTextParts(attr).join('').trim();
		if (prop === 'text-overflow' && /ellipsis/i.test(value)) {
			matches.push(`style:text-overflow=${value}`);
		} else if (prop === '-webkit-line-clamp' && CSS_LINE_CLAMP_VALUE_RE.test(value)) {
			matches.push(`style:-webkit-line-clamp=${value}`);
		}
		return;
	}
	if (attr.type !== 'Attribute' || attr.name !== 'style') return;
	const combined = collectAttributeTextParts(attr).join(';');
	for (const match of combined.matchAll(CSS_TRUNCATION_RE)) {
		matches.push(match[0]);
	}
}

function hasAttributeInSet(node: AstRecord, names: ReadonlySet<string>): boolean {
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type === 'Attribute' && typeof attr.name === 'string' && names.has(attr.name)) {
			return true;
		}
	}
	return false;
}

function unwrapTsExpression(node: AstRecord): AstRecord {
	let current = node;
	while (
		current.type === 'ParenthesizedExpression' ||
		current.type === 'TSAsExpression' ||
		current.type === 'TSSatisfiesExpression' ||
		current.type === 'TSNonNullExpression'
	) {
		const inner = asRecord(current.expression);
		if (!inner) break;
		current = inner;
	}
	return current;
}

function isNullishOrEmptyTitleExpression(value: unknown): boolean {
	const rawNode = asRecord(value);
	if (!rawNode) return true;
	const node = unwrapTsExpression(rawNode);
	if (node.type === 'Identifier' && node.name === 'undefined') return true;
	if (node.type === 'UnaryExpression' && node.operator === 'void') return true;
	if (node.type === 'Literal') {
		if (node.value === null || node.value === undefined) return true;
		return typeof node.value === 'string' && node.value.trim().length === 0;
	}
	if (node.type === 'TemplateLiteral') {
		const expressions = Array.isArray(node.expressions) ? node.expressions : [];
		if (expressions.length > 0) return false;
		const text = asNodeList(node.quasis)
			.map((q) => {
				const cooked = asRecord(q.value)?.cooked;
				return typeof cooked === 'string' ? cooked : '';
			})
			.join('')
			.trim();
		return text.length === 0;
	}
	if (node.type === 'LogicalExpression') {
		return (
			isNullishOrEmptyTitleExpression(node.left) && isNullishOrEmptyTitleExpression(node.right)
		);
	}
	if (node.type === 'ConditionalExpression') {
		return (
			isNullishOrEmptyTitleExpression(node.consequent) &&
			isNullishOrEmptyTitleExpression(node.alternate)
		);
	}
	return false;
}

function hasTitleAttribute(node: AstRecord): boolean {
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type !== 'Attribute' || attr.name !== 'title') continue;
		if (attr.value === true) return false;
		const parts = asAttributeParts(attr.value);
		const hasValidExpression = parts.some(
			(part) => part.type === 'ExpressionTag' && !isNullishOrEmptyTitleExpression(part.expression)
		);
		if (hasValidExpression) return true;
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

function isAllowlistedTruncationFile(file: string): boolean {
	return Object.prototype.hasOwnProperty.call(TRUNCATION_FILE_ALLOWLIST, toPosix(file));
}

function checkElementTruncation(
	node: AstRecord,
	legible: boolean,
	source: string,
	file: string,
	violations: UiTruncationViolation[]
): void {
	const line = nodeLine(source, node);
	const cssMatches = findInlineCssTruncation(node);
	if (cssMatches.length > 0) {
		violations.push({
			file,
			line,
			rule: 'css-truncation',
			message: `Forbidden inline CSS truncation (${cssMatches.join(', ')}); wrap text instead`
		});
	}

	const classTokens = collectClassTokens(node);
	if (legible && hasOverflowNowrapClipping(node, classTokens)) {
		violations.push({
			file,
			line,
			rule: 'legible-field-truncation',
			message:
				'Forbidden overflow-hidden/clip combined with whitespace-nowrap on legible data element; wrap text instead'
		});
	}

	const tokens = findTruncationTokens(classTokens);
	if (tokens.length === 0) return;

	const tokenList = tokens.join(', ');
	if (legible) {
		violations.push({
			file,
			line,
			rule: 'legible-field-truncation',
			message: `Forbidden truncation class (${tokenList}) on legible data element; wrap text instead`
		});
		return;
	}

	if (!isAllowlistedTruncationFile(file)) {
		violations.push({
			file,
			line,
			rule: 'disallowed-file-truncation',
			message: `Truncation class (${tokenList}) is forbidden outside the justified chrome allowlist (${file})`
		});
		return;
	}

	if (hasTitleAttribute(node)) return;
	if (isStaticTextFragment(asRecord(node.fragment))) return;

	violations.push({
		file,
		line,
		rule: 'missing-truncation-title',
		message: `Truncated dynamic element (${tokenList}) must carry a non-nullish title attribute for full-text access`
	});
}

function checkStyleBlockTruncation(
	root: AstRecord,
	source: string,
	file: string,
	violations: UiTruncationViolation[]
): void {
	const cssNode = asRecord(root.css);
	const content = asRecord(cssNode?.content);
	if (!content || typeof content.styles !== 'string') return;
	const baseOffset = typeof content.start === 'number' ? content.start : 0;
	for (const match of content.styles.matchAll(CSS_TRUNCATION_RE)) {
		const offset = baseOffset + (match.index ?? 0);
		violations.push({
			file,
			line: lineAtOffset(source, offset),
			rule: 'css-truncation',
			message: `Forbidden <style> truncation declaration (${match[0]}); wrap text instead`
		});
	}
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
	if (!root || !fragment) return [];

	const violations: UiTruncationViolation[] = [];
	checkStyleBlockTruncation(root, source, file, violations);
	visitFragment(fragment, false, source, file, violations);
	return violations;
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

export function checkUiTruncation(rootDir: string): string[] {
	const files = [
		...collectSvelteFiles(join(rootDir, 'src', 'lib', 'features')),
		...collectSvelteFiles(join(rootDir, 'src', 'routes'))
	];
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
