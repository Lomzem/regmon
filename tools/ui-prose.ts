import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse } from 'svelte/compiler';

export interface UiProseViolation {
	readonly file: string;
	readonly line: number;
	readonly rule:
		| 'parse-error'
		| 'banned-prose-element'
		| 'ui-prose'
		| 'script-prose'
		| 'banned-html-tag'
		| 'banned-rdl-diagnostic';
	readonly message: string;
}

type AstRecord = Record<string, unknown>;

const BANNED_PROSE_ELEMENTS = new Set([
	'p',
	'small',
	'figcaption',
	'DialogDescription',
	'AlertDescription',
	'CardDescription'
]);
const INLINE_ELEMENTS = new Set(['span', 'strong', 'code', 'em', 'b', 'i']);
const VISIBLE_ATTRIBUTES = new Set(['placeholder', 'title', 'label', 'alt']);
const BANNED_IDENTIFIERS = new Set(['rdlWarnings', 'rdlError']);
const MAX_LETTER_WORDS = 3;
const MAX_CHARS = 28;
const HEX_TOKEN_RE = /^0[xX][0-9a-fA-F]+$/;
const NUMERIC_UNIT_RE = /^\d+[A-Za-z]*$/;
const BIT_RANGE_RE = /^[[\]0-9:]+$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const SENTENCE_END_RE = /[.!?]$/;
const SENTENCE_BREAK_RE = /\.\s/;
const SKIPPED_ESTREE_KEYS = new Set(['type', 'start', 'end', 'loc', 'parent']);

function asRecord(value: unknown): AstRecord | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	return value as AstRecord;
}

function asNodeList(value: unknown): AstRecord[] {
	if (!Array.isArray(value)) return [];
	const nodes: AstRecord[] = [];
	for (const entry of value) {
		const record = asRecord(entry);
		if (record) nodes.push(record);
	}
	return nodes;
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
	const start = node.start;
	return typeof start === 'number' ? lineAtOffset(source, start) : 1;
}

function normalizeText(raw: string): string {
	return raw.replace(/\s+/g, ' ').trim();
}

function isLetterWord(token: string): boolean {
	if (!HAS_LETTER_RE.test(token)) return false;
	if (HEX_TOKEN_RE.test(token)) return false;
	if (NUMERIC_UNIT_RE.test(token)) return false;
	if (BIT_RANGE_RE.test(token)) return false;
	return true;
}

export function countLetterWords(text: string): number {
	const normalized = normalizeText(text);
	if (normalized.length === 0) return 0;
	let count = 0;
	for (const token of normalized.split(' ')) {
		if (isLetterWord(token)) count += 1;
	}
	return count;
}

function hasSentencePunctuation(text: string): boolean {
	return SENTENCE_END_RE.test(text) || SENTENCE_BREAK_RE.test(text);
}

function copyBudgetReason(text: string): string | null {
	const normalized = normalizeText(text);
	if (normalized.length === 0) return null;
	const words = countLetterWords(normalized);
	if (hasSentencePunctuation(normalized)) {
		return `Sentence punctuation in UI string "${normalized}"`;
	}
	if (words > MAX_LETTER_WORDS) {
		return `UI string exceeds ${MAX_LETTER_WORDS} words (${words}): "${normalized}"`;
	}
	if (normalized.length > MAX_CHARS) {
		return `UI string exceeds ${MAX_CHARS} chars (${normalized.length}): "${normalized}"`;
	}
	return null;
}

function collectTemplateLiteralStrings(
	expr: AstRecord,
	out: Array<{ text: string; node: AstRecord }>
): void {
	for (const quasi of asNodeList(expr.quasis)) {
		const value = asRecord(quasi.value);
		const text = typeof value?.cooked === 'string' ? value.cooked : '';
		if (text.length > 0) out.push({ text, node: quasi });
	}
	for (const inner of asNodeList(expr.expressions)) {
		collectRenderedStrings(inner, out);
	}
}

function collectRenderedStrings(
	expr: AstRecord,
	out: Array<{ text: string; node: AstRecord }>
): void {
	const type = expr.type;
	if (type === 'Literal' && typeof expr.value === 'string') {
		out.push({ text: expr.value, node: expr });
		return;
	}
	if (type === 'TemplateLiteral') {
		collectTemplateLiteralStrings(expr, out);
		return;
	}
	if (type === 'ConditionalExpression') {
		const consequent = asRecord(expr.consequent);
		const alternate = asRecord(expr.alternate);
		if (consequent) collectRenderedStrings(consequent, out);
		if (alternate) collectRenderedStrings(alternate, out);
		return;
	}
	if (type === 'LogicalExpression') {
		const left = asRecord(expr.left);
		const right = asRecord(expr.right);
		if (expr.operator !== '&&' && left) collectRenderedStrings(left, out);
		if (right) collectRenderedStrings(right, out);
		return;
	}
	if (type === 'BinaryExpression' && expr.operator === '+') {
		const left = asRecord(expr.left);
		const right = asRecord(expr.right);
		if (left) collectRenderedStrings(left, out);
		if (right) collectRenderedStrings(right, out);
	}
}

function scanEstreeValue(
	value: unknown,
	source: string,
	file: string,
	checkScriptStrings: boolean,
	violations: UiProseViolation[]
): void {
	if (Array.isArray(value)) {
		for (const item of value) {
			scanEstreeValue(item, source, file, checkScriptStrings, violations);
		}
		return;
	}
	const record = asRecord(value);
	if (record) scanEstreeNode(record, source, file, checkScriptStrings, violations);
}

function checkScriptText(
	raw: string,
	node: AstRecord,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const normalized = normalizeText(raw);
	if (countLetterWords(normalized) >= 3 && hasSentencePunctuation(normalized)) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'script-prose',
			message: `Prose sentence in <script>: "${normalized}"`
		});
	}
}

function isModuleSourceNode(type: unknown, key: string): boolean {
	if (key !== 'source') return false;
	return (
		type === 'ImportDeclaration' ||
		type === 'ExportNamedDeclaration' ||
		type === 'ExportAllDeclaration'
	);
}

function scanEstreeNode(
	node: AstRecord,
	source: string,
	file: string,
	checkScriptStrings: boolean,
	violations: UiProseViolation[]
): void {
	if (node.type === 'Identifier' && typeof node.name === 'string') {
		if (BANNED_IDENTIFIERS.has(node.name)) {
			violations.push({
				file,
				line: nodeLine(source, node),
				rule: 'banned-rdl-diagnostic',
				message: `Forbidden RDL diagnostic identifier "${node.name}" in Svelte file`
			});
		}
		return;
	}

	if (checkScriptStrings && node.type === 'Literal' && typeof node.value === 'string') {
		checkScriptText(node.value, node, source, file, violations);
		return;
	}

	if (checkScriptStrings && node.type === 'TemplateElement') {
		const value = asRecord(node.value);
		if (typeof value?.cooked === 'string') {
			checkScriptText(value.cooked, node, source, file, violations);
		}
		return;
	}

	for (const [key, child] of Object.entries(node)) {
		if (SKIPPED_ESTREE_KEYS.has(key) || isModuleSourceNode(node.type, key)) continue;
		scanEstreeValue(child, source, file, checkScriptStrings, violations);
	}
}

function expressionHasSrOnly(part: AstRecord): boolean {
	const expr = asRecord(part.expression);
	if (!expr) return false;
	const strings: Array<{ text: string; node: AstRecord }> = [];
	collectRenderedStrings(expr, strings);
	return strings.some((entry) => /\bsr-only\b/.test(entry.text));
}

function isSrOnlyClassAttribute(attr: AstRecord): boolean {
	if (attr.type !== 'Attribute' || attr.name !== 'class') return false;
	for (const part of asNodeList(attr.value)) {
		if (part.type === 'Text' && typeof part.data === 'string' && /\bsr-only\b/.test(part.data)) {
			return true;
		}
		if (part.type === 'ExpressionTag' && expressionHasSrOnly(part)) return true;
	}
	return false;
}

function hasSrOnlyClass(node: AstRecord): boolean {
	for (const attr of asNodeList(node.attributes)) {
		if (isSrOnlyClassAttribute(attr)) return true;
	}
	return false;
}

function isInlineElement(node: AstRecord): boolean {
	return (
		node.type === 'RegularElement' &&
		typeof node.name === 'string' &&
		INLINE_ELEMENTS.has(node.name) &&
		!hasSrOnlyClass(node)
	);
}

function collectInlineStaticText(node: AstRecord): string {
	if (node.type === 'Text' && typeof node.data === 'string') return node.data;
	if (!isInlineElement(node)) return '';
	const fragment = asRecord(node.fragment);
	let combined = '';
	for (const child of asNodeList(fragment?.nodes)) {
		combined += collectInlineStaticText(child);
	}
	return combined;
}

function checkRenderedString(
	text: string,
	node: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const normalized = normalizeText(text);
	if (normalized.length === 0) return;

	if (inBannedElement !== null && countLetterWords(normalized) > 0) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-prose-element',
			message: `Authored text "${normalized}" inside forbidden <${inBannedElement}>`
		});
		return;
	}

	const reason = copyBudgetReason(normalized);
	if (reason) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'ui-prose',
			message: reason
		});
	}
}

function checkAttributeExpression(
	part: AstRecord,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const expr = asRecord(part.expression);
	if (!expr) return;
	const strings: Array<{ text: string; node: AstRecord }> = [];
	collectRenderedStrings(expr, strings);
	for (const entry of strings) {
		checkRenderedString(entry.text, entry.node, null, source, file, violations);
	}
}

function checkAttribute(
	attr: AstRecord,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const name = typeof attr.name === 'string' ? attr.name : '';
	scanEstreeNode(attr, source, file, false, violations);
	if (attr.type !== 'Attribute' || name.startsWith('aria-') || !VISIBLE_ATTRIBUTES.has(name)) {
		return;
	}

	let staticText = '';
	for (const part of asNodeList(attr.value)) {
		if (part.type === 'Text' && typeof part.data === 'string') {
			staticText += part.data;
			continue;
		}
		if (part.type === 'ExpressionTag') {
			checkAttributeExpression(part, source, file, violations);
		}
	}
	checkRenderedString(staticText, attr, null, source, file, violations);
}

function checkExpressionTag(
	node: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const expr = asRecord(node.expression);
	if (!expr) return;
	scanEstreeNode(expr, source, file, false, violations);
	const strings: Array<{ text: string; node: AstRecord }> = [];
	collectRenderedStrings(expr, strings);
	for (const entry of strings) {
		checkRenderedString(entry.text, entry.node, inBannedElement, source, file, violations);
	}
}

function visitElementNode(
	node: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[],
	skipOwnText: boolean
): void {
	if (node.type === 'SvelteHead') return;
	if (hasSrOnlyClass(node)) return;

	const name = typeof node.name === 'string' ? node.name : '';
	const nextBanned = BANNED_PROSE_ELEMENTS.has(name) ? name : inBannedElement;

	for (const attr of asNodeList(node.attributes)) {
		checkAttribute(attr, source, file, violations);
	}

	const fragment = asRecord(node.fragment);
	if (fragment) {
		visitFragment(fragment, nextBanned, source, file, violations, skipOwnText);
	}
}

function visitBlockNode(
	node: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	for (const exprKey of ['test', 'expression', 'context', 'index']) {
		const expr = asRecord(node[exprKey]);
		if (expr) scanEstreeNode(expr, source, file, false, violations);
	}
	for (const branchKey of [
		'consequent',
		'alternate',
		'body',
		'fallback',
		'pending',
		'then',
		'catch'
	]) {
		const branch = asRecord(node[branchKey]);
		if (branch?.type === 'Fragment') {
			visitFragment(branch, inBannedElement, source, file, violations, false);
		}
	}
}

function visitFragment(
	fragment: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[],
	skipOwnText: boolean
): void {
	let runText = '';
	let runNode: AstRecord | null = null;

	const flushRun = (): void => {
		if (!skipOwnText && runNode && runText.length > 0) {
			checkRenderedString(runText, runNode, inBannedElement, source, file, violations);
		}
		runText = '';
		runNode = null;
	};

	const appendRun = (text: string, node: AstRecord): void => {
		if (!runNode && text.trim().length > 0) runNode = node;
		runText += text;
	};

	for (const child of asNodeList(fragment.nodes)) {
		if (child.type === 'Text' && typeof child.data === 'string') {
			appendRun(child.data, child);
			continue;
		}
		if (isInlineElement(child)) {
			appendRun(collectInlineStaticText(child), child);
			visitElementNode(child, inBannedElement, source, file, violations, true);
			continue;
		}
		flushRun();
		visitNonInlineChild(child, inBannedElement, source, file, violations);
	}
	flushRun();
}

function visitNonInlineChild(
	child: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	if (child.type === 'HtmlTag') {
		violations.push({
			file,
			line: nodeLine(source, child),
			rule: 'banned-html-tag',
			message: 'Forbidden {@html} tag in Svelte template'
		});
		return;
	}
	if (child.type === 'ExpressionTag') {
		checkExpressionTag(child, inBannedElement, source, file, violations);
		return;
	}
	if (
		child.type === 'RegularElement' ||
		child.type === 'Component' ||
		child.type === 'SvelteElement' ||
		child.type === 'SvelteComponent' ||
		child.type === 'SvelteHead'
	) {
		visitElementNode(child, inBannedElement, source, file, violations, false);
		return;
	}
	if (child.type === 'SnippetBlock') {
		const body = asRecord(child.body);
		if (body) visitFragment(body, inBannedElement, source, file, violations, false);
		return;
	}
	if (child.type === 'ConstTag' || child.type === 'RenderTag' || child.type === 'DebugTag') {
		scanEstreeNode(child, source, file, false, violations);
		return;
	}
	visitBlockNode(child, inBannedElement, source, file, violations);
}

export function checkUiProseSource(source: string, file: string): UiProseViolation[] {
	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parse(source, { filename: file, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		const message = parsed.left instanceof Error ? parsed.left.message : String(parsed.left);
		return [{ file, line: 1, rule: 'parse-error', message: `Svelte parse error: ${message}` }];
	}

	const root = asRecord(parsed.right);
	if (!root) return [];

	const violations: UiProseViolation[] = [];
	const fragment = asRecord(root.fragment);
	if (fragment) {
		visitFragment(fragment, null, source, file, violations, false);
	}
	const instance = asRecord(root.instance);
	if (instance) {
		scanEstreeNode(instance, source, file, true, violations);
	}
	const moduleScript = asRecord(root.module);
	if (moduleScript) {
		scanEstreeNode(moduleScript, source, file, true, violations);
	}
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

export function checkUiProse(rootDir: string): string[] {
	const files = collectSvelteFiles(join(rootDir, 'src'));
	const errors: string[] = [];
	for (const fullPath of files) {
		const relPath = relative(rootDir, fullPath);
		const violations = checkUiProseSource(readFileSync(fullPath, 'utf8'), relPath);
		for (const violation of violations) {
			errors.push(`[regmon/no-ui-prose] ${violation.file}:${violation.line}: ${violation.message}`);
		}
	}
	return errors;
}
