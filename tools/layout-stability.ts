import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse as parseSvelte } from 'svelte/compiler';
import ts from 'typescript';

export interface LayoutStabilityViolation {
	readonly file: string;
	readonly line: number;
	readonly rule:
		| 'parse-error'
		| 'keyframes-layout-property'
		| 'banned-ticking-badge'
		| 'in-flow-conditional-shell';
	readonly message: string;
}

type AstRecord = Record<string, unknown>;

const FORBIDDEN_KEYFRAME_PROPS = new Set([
	'width',
	'height',
	'min-width',
	'min-height',
	'max-width',
	'max-height',
	'top',
	'left',
	'right',
	'bottom',
	'margin',
	'margin-top',
	'margin-right',
	'margin-bottom',
	'margin-left',
	'margin-inline',
	'margin-inline-start',
	'margin-inline-end',
	'margin-block',
	'margin-block-start',
	'margin-block-end',
	'padding',
	'padding-top',
	'padding-right',
	'padding-bottom',
	'padding-left',
	'padding-inline',
	'padding-inline-start',
	'padding-inline-end',
	'padding-block',
	'padding-block-start',
	'padding-block-end',
	'border-width',
	'border-top-width',
	'border-right-width',
	'border-bottom-width',
	'border-left-width',
	'border-inline-width',
	'border-block-width',
	'font-size'
]);

const BANNED_TICKING_IDENTIFIERS = new Set(['formatLiveBadge', 'ageMs', 'setInterval']);
const BANNED_BADGE_PREFIX_RE = /\b(?:Live|Stale)\s/;
const TEST_FILE_RE = /\.(?:spec|test)\.[a-z]+$/;
const SKIPPED_ESTREE_KEYS = new Set(['type', 'start', 'end', 'loc', 'parent']);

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

function stripCssComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function findMatchingBrace(source: string, openIndex: number): number {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		const ch = source[index];
		if (ch === '{') depth += 1;
		if (ch === '}') depth -= 1;
		if (ch === '}' && depth === 0) return index;
	}
	return source.length - 1;
}

function isForbiddenKeyframeProperty(prop: string): boolean {
	if (FORBIDDEN_KEYFRAME_PROPS.has(prop)) return true;
	return prop.startsWith('margin-') || prop.startsWith('padding-');
}

function scanKeyframeDeclarations(
	inner: string,
	innerStart: number,
	fullSource: string,
	file: string,
	violations: LayoutStabilityViolation[]
): void {
	const declRe = /(?:^|;)\s*([a-z-]+)\s*:/gi;
	for (const declMatch of inner.matchAll(declRe)) {
		const prop = declMatch[1].toLowerCase();
		if (!isForbiddenKeyframeProperty(prop)) continue;
		const offset = innerStart + declMatch.index;
		violations.push({
			file,
			line: lineAtOffset(fullSource, offset),
			rule: 'keyframes-layout-property',
			message: `Forbidden layout property "${prop}" inside @keyframes`
		});
	}
}

function scanKeyframeBody(
	body: string,
	bodyOffset: number,
	fullSource: string,
	file: string,
	violations: LayoutStabilityViolation[]
): void {
	const blockRe = /\{([^{}]*)\}/g;
	for (const blockMatch of body.matchAll(blockRe)) {
		scanKeyframeDeclarations(
			blockMatch[1],
			bodyOffset + blockMatch.index + 1,
			fullSource,
			file,
			violations
		);
	}
}

export function checkLayoutCssSource(source: string, file: string): LayoutStabilityViolation[] {
	const cleaned = stripCssComments(source);
	const violations: LayoutStabilityViolation[] = [];
	const keyframesRe = /@(?:-webkit-)?keyframes\s+[^{]+\{/gi;

	for (const match of cleaned.matchAll(keyframesRe)) {
		const openBrace = match.index + match[0].length - 1;
		const closeBrace = findMatchingBrace(cleaned, openBrace);
		const body = cleaned.slice(openBrace + 1, closeBrace);
		scanKeyframeBody(body, openBrace + 1, cleaned, file, violations);
	}

	return violations;
}

function extractTsStringLiteral(node: ts.Node): string | null {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
		return node.text;
	}
	return null;
}

function checkTickingTsCode(
	code: string,
	file: string,
	lineOffset: number,
	violations: LayoutStabilityViolation[]
): void {
	const sourceFile = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node) && BANNED_TICKING_IDENTIFIERS.has(node.text)) {
			const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
			violations.push({
				file,
				line: lineOffset + line,
				rule: 'banned-ticking-badge',
				message: `Forbidden ticking badge or timer identifier "${node.text}"`
			});
		}
		const text = extractTsStringLiteral(node);
		if (text !== null && BANNED_BADGE_PREFIX_RE.test(text)) {
			const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
			violations.push({
				file,
				line: lineOffset + line,
				rule: 'banned-ticking-badge',
				message: `Forbidden ticking live-age badge string "${text.trim()}"`
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
}

function readScriptBlock(
	source: string,
	scriptNode: unknown
): { readonly code: string; readonly lineOffset: number } | null {
	const rec = asRecord(scriptNode);
	const content = asRecord(rec?.content);
	const start = typeof content?.start === 'number' ? content.start : null;
	const end = typeof content?.end === 'number' ? content.end : null;
	if (start === null || end === null || end < start) return null;
	return { code: source.slice(start, end), lineOffset: lineAtOffset(source, start) };
}

function scanTemplateForTickingBadges(
	value: unknown,
	source: string,
	file: string,
	violations: LayoutStabilityViolation[]
): void {
	if (Array.isArray(value)) {
		for (const item of value) scanTemplateForTickingBadges(item, source, file, violations);
		return;
	}
	const node = asRecord(value);
	if (!node) return;

	if (
		node.type === 'Identifier' &&
		typeof node.name === 'string' &&
		BANNED_TICKING_IDENTIFIERS.has(node.name)
	) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-ticking-badge',
			message: `Forbidden ticking badge or timer identifier "${node.name}"`
		});
		return;
	}

	if (
		node.type === 'Text' &&
		typeof node.data === 'string' &&
		BANNED_BADGE_PREFIX_RE.test(node.data)
	) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-ticking-badge',
			message: `Forbidden ticking live-age badge text "${node.data.trim()}"`
		});
	}

	if (
		node.type === 'Literal' &&
		typeof node.value === 'string' &&
		BANNED_BADGE_PREFIX_RE.test(node.value)
	) {
		violations.push({
			file,
			line: nodeLine(source, node),
			rule: 'banned-ticking-badge',
			message: `Forbidden ticking live-age badge string "${node.value.trim()}"`
		});
	}

	for (const [key, child] of Object.entries(node)) {
		if (SKIPPED_ESTREE_KEYS.has(key)) continue;
		scanTemplateForTickingBadges(child, source, file, violations);
	}
}

export function checkTickingBadgeSource(source: string, file: string): LayoutStabilityViolation[] {
	const violations: LayoutStabilityViolation[] = [];
	if (!file.endsWith('.svelte')) {
		checkTickingTsCode(source, file, 1, violations);
		return violations;
	}

	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parseSvelte(source, { filename: file, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		return [{ file, line: 1, rule: 'parse-error', message: 'Failed to parse Svelte file' }];
	}

	const root = asRecord(parsed.right);
	if (!root) return violations;
	for (const block of [
		readScriptBlock(source, root.module),
		readScriptBlock(source, root.instance)
	]) {
		if (!block) continue;
		checkTickingTsCode(block.code, `${file}.ts`, block.lineOffset, violations);
	}
	scanTemplateForTickingBadges(root.fragment, source, file, violations);
	return violations;
}

function scanHeaderSubtreeForIfBlocks(
	fragment: AstRecord,
	source: string,
	file: string,
	violations: LayoutStabilityViolation[]
): void {
	for (const child of asNodeList(fragment.nodes)) {
		if (child.type === 'IfBlock') {
			violations.push({
				file,
				line: nodeLine(source, child),
				rule: 'in-flow-conditional-shell',
				message: 'Forbidden in-flow {#if} block directly inside <header>'
			});
			continue;
		}
		const childFragment = asRecord(child.fragment);
		if (child.type === 'RegularElement' && childFragment) {
			scanHeaderSubtreeForIfBlocks(childFragment, source, file, violations);
		}
	}
}

function checkFragmentForShellConditionals(
	fragment: AstRecord,
	source: string,
	file: string,
	violations: LayoutStabilityViolation[]
): void {
	const nodes = asNodeList(fragment.nodes);
	const mainIndex = nodes.findIndex(
		(node) => node.type === 'RegularElement' && node.name === 'main'
	);

	for (let index = 0; index < nodes.length; index += 1) {
		const node = nodes[index];
		if (mainIndex !== -1 && index < mainIndex && node.type === 'IfBlock') {
			violations.push({
				file,
				line: nodeLine(source, node),
				rule: 'in-flow-conditional-shell',
				message: 'Forbidden in-flow {#if} block directly before <main>'
			});
			continue;
		}
		const childFragment = asRecord(node.fragment);
		if (!childFragment) continue;
		if (node.type === 'RegularElement' && node.name === 'header') {
			scanHeaderSubtreeForIfBlocks(childFragment, source, file, violations);
			continue;
		}
		if (node.type === 'RegularElement' && node.name !== 'main') {
			checkFragmentForShellConditionals(childFragment, source, file, violations);
		}
	}
}

export function checkShellIfBlocksSource(source: string, file: string): LayoutStabilityViolation[] {
	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parseSvelte(source, { filename: file, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		return [{ file, line: 1, rule: 'parse-error', message: 'Failed to parse Svelte file' }];
	}
	const root = asRecord(parsed.right);
	const fragment = asRecord(root?.fragment);
	if (!fragment) return [];

	const violations: LayoutStabilityViolation[] = [];
	checkFragmentForShellConditionals(fragment, source, file, violations);
	return violations;
}

function collectFeatureFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectFeatureFiles(fullPath));
		} else if (
			entry.isFile() &&
			/\.(?:ts|svelte)$/.test(entry.name) &&
			!TEST_FILE_RE.test(entry.name)
		) {
			out.push(fullPath);
		}
	}
	return out;
}

function formatViolation(violation: LayoutStabilityViolation): string {
	return `[layout-stability] ${violation.file}:${violation.line}: ${violation.message}`;
}

export function checkLayoutStability(rootDir: string): string[] {
	const violations: LayoutStabilityViolation[] = [];

	const layoutCssPath = join(rootDir, 'src', 'routes', 'layout.css');
	if (existsSync(layoutCssPath)) {
		const relPath = toPosix(relative(rootDir, layoutCssPath));
		violations.push(...checkLayoutCssSource(readFileSync(layoutCssPath, 'utf8'), relPath));
	}

	const featureDirs = [
		join(rootDir, 'src', 'lib', 'features', 'device-session'),
		join(rootDir, 'src', 'lib', 'features', 'monitor')
	];
	for (const dir of featureDirs) {
		for (const fullPath of collectFeatureFiles(dir)) {
			const relPath = toPosix(relative(rootDir, fullPath));
			violations.push(...checkTickingBadgeSource(readFileSync(fullPath, 'utf8'), relPath));
		}
	}

	const shellFiles = [
		join(rootDir, 'src', 'lib', 'features', 'monitor', 'Monitor.svelte'),
		join(rootDir, 'src', 'lib', 'features', 'monitor', 'Header.svelte')
	];
	for (const fullPath of shellFiles) {
		if (!existsSync(fullPath)) continue;
		const relPath = toPosix(relative(rootDir, fullPath));
		violations.push(...checkShellIfBlocksSource(readFileSync(fullPath, 'utf8'), relPath));
	}

	return violations.map(formatViolation);
}
