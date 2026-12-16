import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse } from 'svelte/compiler';
import ts from 'typescript';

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
const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'reset']);
const TECHNICAL_COMPONENT_PROPS = new Set([
	'class',
	'id',
	'href',
	'src',
	'name',
	'type',
	'value',
	'variant',
	'size',
	'mode',
	'target',
	'rel',
	'accept',
	'role',
	'tabindex',
	'for'
]);
const BANNED_IDENTIFIERS = new Set(['rdlWarnings', 'rdlError', 'parseProblems']);
const MAX_LETTER_WORDS = 3;
const MAX_CHARS = 28;
const HEX_TOKEN_RE = /^0[xX][0-9a-fA-F]+$/;
const NUMERIC_UNIT_RE = /^\d+[A-Za-z]*$/;
const BIT_RANGE_RE = /^[[\]0-9:]+$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const PURE_LETTER_WORD_RE = /^[A-Za-z]+[,.!?]?$/;
const SENTENCE_END_RE = /[.!?]$/;
const SENTENCE_BREAK_RE = /\.\s/;
const WARNINGS_WORD_RE = /\bwarnings\b/i;
const URL_OR_COMMAND_RE = /(?:https?|wss?):\/\/|\s&&\s|\s\|\|\s|\s\|\s|(?:^|\s)--[a-z]/i;
const TAILWIND_UTILITY_RE =
	/^(?:[a-z0-9-]+:|(?:bg|text|border|ring|outline|shadow|rounded|font|leading|tracking|flex|grid|items|justify|content|self|place|gap|space|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|w|h|size|min-w|max-w|min-h|max-h|inset|top|right|bottom|left|z|overflow|whitespace|select|pointer-events|cursor|opacity|transition|duration|ease|animate|contain|divide|shrink|grow|basis|col|row|aspect|object|fill|stroke|tabular|align|break|list|appearance|resize|scroll|snap|touch|will-change|backdrop|blur|scale|rotate|translate|skew|origin|data|aria)-)/;
const SKIPPED_ESTREE_KEYS = new Set(['type', 'start', 'end', 'loc', 'parent']);
const TS_EXCLUDED_PROSE_FILES = new Set(['src/lib/features/device-session/bridge-command.ts']);
const TS_TEST_OR_DECL_RE = /(?:\.(?:spec|test)\.ts|\.d\.ts)$/;

function toPosix(path: string): string {
	return path.replace(/\\/g, '/');
}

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

function isTailwindUtilityList(tokens: readonly string[]): boolean {
	let utilityCount = 0;
	for (const token of tokens) {
		if (TAILWIND_UTILITY_RE.test(token)) utilityCount += 1;
	}
	return utilityCount >= 2;
}

function isProseScriptString(raw: string): boolean {
	const normalized = normalizeText(raw);
	if (normalized.length === 0 || URL_OR_COMMAND_RE.test(normalized)) return false;
	const tokens = normalized.split(' ');
	if (isTailwindUtilityList(tokens)) return false;
	if (countLetterWords(normalized) >= 3 && hasSentencePunctuation(normalized)) return true;
	let pureWordCount = 0;
	for (const token of tokens) {
		if (PURE_LETTER_WORD_RE.test(token)) pureWordCount += 1;
	}
	return pureWordCount >= 4;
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
	if (isProseScriptString(normalized)) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'script-prose',
			message: `Prose string in <script>: "${normalized}"`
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

function isWarningsMemberAccess(node: AstRecord): boolean {
	if (node.type !== 'MemberExpression') return false;
	const property = asRecord(node.property);
	if (!property) return false;
	if (node.computed === true) {
		return property.type === 'Literal' && property.value === 'warnings';
	}
	return property.type === 'Identifier' && property.name === 'warnings';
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

	if (isWarningsMemberAccess(node)) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-rdl-diagnostic',
			message: 'Forbidden RDL diagnostic ".warnings" access in Svelte file'
		});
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

function isSrOnlyClassAttribute(attr: AstRecord): boolean {
	if (attr.type !== 'Attribute' || attr.name !== 'class') return false;
	for (const part of asAttributeParts(attr.value)) {
		if (part.type !== 'Text' || typeof part.data !== 'string') continue;
		const tokens = part.data.trim().split(/\s+/);
		if (tokens.includes('sr-only')) return true;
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

	if (WARNINGS_WORD_RE.test(normalized)) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-rdl-diagnostic',
			message: `Forbidden RDL diagnostic text "${normalized}" in Svelte file`
		});
	}

	if (inBannedElement !== null) return;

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

function collectAttributeStringValues(attr: AstRecord): string[] {
	const values: string[] = [];
	for (const part of asAttributeParts(attr.value)) {
		if (part.type === 'Text' && typeof part.data === 'string') {
			values.push(part.data);
			continue;
		}
		if (part.type !== 'ExpressionTag') continue;
		const expr = asRecord(part.expression);
		if (!expr) continue;
		const strings: Array<{ text: string; node: AstRecord }> = [];
		collectRenderedStrings(expr, strings);
		values.push(...strings.map((entry) => entry.text));
	}
	return values;
}

function isButtonLikeInput(node: AstRecord): boolean {
	if (node.type !== 'RegularElement' || node.name !== 'input') return false;
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type !== 'Attribute' || attr.name !== 'type') continue;
		const values = collectAttributeStringValues(attr);
		if (values.some((val) => BUTTON_INPUT_TYPES.has(val.trim().toLowerCase()))) return true;
	}
	return false;
}

function findBannedSvelteElementTag(node: AstRecord): string | null {
	if (node.type !== 'SvelteElement') return null;
	const tag = asRecord(node.tag);
	if (!tag) return null;
	const candidates: Array<{ text: string; node: AstRecord }> = [];
	collectRenderedStrings(tag, candidates);
	for (const candidate of candidates) {
		const trimmed = candidate.text.trim();
		if (BANNED_PROSE_ELEMENTS.has(trimmed)) return trimmed;
	}
	return null;
}

function isTechnicalComponentProp(name: string): boolean {
	return (
		TECHNICAL_COMPONENT_PROPS.has(name) || name.startsWith('data-') || name.startsWith('aria-')
	);
}

function shouldCheckAttributeCopy(
	name: string,
	isComponent: boolean,
	checkInputValue: boolean
): boolean {
	if (isComponent) return !isTechnicalComponentProp(name);
	if (checkInputValue && name === 'value') return true;
	return !name.startsWith('aria-') && VISIBLE_ATTRIBUTES.has(name);
}

function checkAttribute(
	attr: AstRecord,
	isComponent: boolean,
	checkInputValue: boolean,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	const name = typeof attr.name === 'string' ? attr.name : '';
	scanEstreeNode(attr, source, file, false, violations);
	if (attr.type !== 'Attribute' || !shouldCheckAttributeCopy(name, isComponent, checkInputValue)) {
		return;
	}

	let staticText = '';
	for (const part of asAttributeParts(attr.value)) {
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

	if (node.type === 'SvelteElement') {
		const tag = asRecord(node.tag);
		if (tag) scanEstreeNode(tag, source, file, false, violations);
	}

	const name = typeof node.name === 'string' ? node.name : '';
	const bannedName = BANNED_PROSE_ELEMENTS.has(name) ? name : findBannedSvelteElementTag(node);
	if (bannedName !== null) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-prose-element',
			message: `Forbidden prose element <${bannedName}>`
		});
	}
	const nextBanned = bannedName ?? inBannedElement;
	const isComponent = node.type === 'Component' || node.type === 'SvelteComponent';
	const checkInputValue = isButtonLikeInput(node);

	for (const attr of asNodeList(node.attributes)) {
		checkAttribute(attr, isComponent, checkInputValue, source, file, violations);
	}

	const fragment = asRecord(node.fragment);
	if (fragment) {
		visitFragment(fragment, nextBanned, source, file, violations, skipOwnText);
	}
}

function visitBlockBranch(
	branch: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	if (branch.type === 'Fragment') {
		visitFragment(branch, inBannedElement, source, file, violations, false);
		return;
	}
	visitNonInlineChild(branch, inBannedElement, source, file, violations);
}

function visitBlockNode(
	node: AstRecord,
	inBannedElement: string | null,
	source: string,
	file: string,
	violations: UiProseViolation[]
): void {
	for (const exprKey of ['test', 'expression', 'context', 'index', 'key', 'value', 'error']) {
		const expr = asRecord(node[exprKey]);
		if (expr) scanEstreeNode(expr, source, file, false, violations);
	}
	for (const branchKey of [
		'fragment',
		'consequent',
		'alternate',
		'body',
		'fallback',
		'pending',
		'then',
		'catch'
	]) {
		const branch = asRecord(node[branchKey]);
		if (branch) visitBlockBranch(branch, inBannedElement, source, file, violations);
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
	if (child.type === 'ConstTag' || child.type === 'RenderTag') {
		scanEstreeNode(child, source, file, true, violations);
		return;
	}
	if (child.type === 'DebugTag') {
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

function calleeName(expr: ts.Expression): string {
	if (ts.isIdentifier(expr)) return expr.text;
	if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
	return '';
}

function isErrorLikeConstruct(node: ts.Node): boolean {
	if (ts.isNewExpression(node)) {
		const name = calleeName(node.expression);
		return name.endsWith('Error') || name.endsWith('Failure');
	}
	if (ts.isCallExpression(node)) {
		const name = calleeName(node.expression);
		return (
			name.endsWith('Error') || name === 'TaggedError' || name === 'fail' || name === 'expectKind'
		);
	}
	return false;
}

function isSkippedTsContext(node: ts.Node, relPath: string): boolean {
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return true;
	if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'message') {
		return true;
	}
	if (
		relPath === 'src/lib/features/bridge-service/cli.ts' &&
		ts.isVariableDeclaration(node) &&
		ts.isIdentifier(node.name) &&
		node.name.text === 'BRIDGE_CLI_USAGE'
	) {
		return true;
	}
	return isErrorLikeConstruct(node);
}

function extractTsStringText(node: ts.Node): string | null {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
		return node.text;
	}
	if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
		return node.text;
	}
	return null;
}

export function checkUiProseTsSource(source: string, file: string): UiProseViolation[] {
	const relPath = toPosix(file);
	if (TS_EXCLUDED_PROSE_FILES.has(relPath)) return [];

	const sourceFile = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
	const violations: UiProseViolation[] = [];

	const visit = (node: ts.Node): void => {
		if (isSkippedTsContext(node, relPath)) return;
		const text = extractTsStringText(node);
		if (text !== null && isProseScriptString(text)) {
			const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
			violations.push({
				file: relPath,
				line: line + 1,
				rule: 'script-prose',
				message: `Prose string in TypeScript module: "${normalizeText(text)}"`
			});
			return;
		}
		ts.forEachChild(node, visit);
	};

	visit(sourceFile);
	return violations;
}

function collectFilesByPredicate(dir: string, predicate: (name: string) => boolean): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectFilesByPredicate(fullPath, predicate));
		} else if (entry.isFile() && predicate(entry.name)) {
			results.push(fullPath);
		}
	}
	return results;
}

export function checkUiProse(rootDir: string): string[] {
	const svelteFiles = collectFilesByPredicate(join(rootDir, 'src'), (name) =>
		name.endsWith('.svelte')
	);
	const tsFiles = collectFilesByPredicate(
		join(rootDir, 'src', 'lib'),
		(name) => name.endsWith('.ts') && !TS_TEST_OR_DECL_RE.test(name)
	);
	const errors: string[] = [];

	for (const fullPath of svelteFiles) {
		const relPath = toPosix(relative(rootDir, fullPath));
		const violations = checkUiProseSource(readFileSync(fullPath, 'utf8'), relPath);
		for (const violation of violations) {
			errors.push(`[regmon/no-ui-prose] ${violation.file}:${violation.line}: ${violation.message}`);
		}
	}

	for (const fullPath of tsFiles) {
		const relPath = toPosix(relative(rootDir, fullPath));
		const violations = checkUiProseTsSource(readFileSync(fullPath, 'utf8'), relPath);
		for (const violation of violations) {
			errors.push(`[regmon/no-ui-prose] ${violation.file}:${violation.line}: ${violation.message}`);
		}
	}

	return errors;
}
