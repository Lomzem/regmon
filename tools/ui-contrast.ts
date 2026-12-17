import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse } from 'svelte/compiler';
import ts from 'typescript';

export type UiContrastRule = 'parse-error' | 'orphan-foreground-token' | 'theme-token-contrast';

export interface UiContrastViolation {
	readonly file: string;
	readonly line: number;
	readonly rule: UiContrastRule;
	readonly message: string;
}

export interface OklchColor {
	readonly l: number;
	readonly c: number;
	readonly h: number;
}

interface ParsedThemeToken {
	readonly color: OklchColor;
	readonly line: number;
}

interface ContrastPairSpec {
	readonly fg: string;
	readonly bg: string;
	readonly tint?: { readonly token: string; readonly alpha: number };
	readonly optional?: boolean;
}

type AstRecord = Record<string, unknown>;
type LinearRgb = readonly [number, number, number];

const MIN_CONTRAST_AA = 4.5;
const SEMANTIC_FG_RE = /^text-(primary|secondary|accent|warning|destructive)-foreground$/;
const SOLID_BG_RE = /^bg-(primary|secondary|accent|warning|destructive)$/;
const OKLCH_DECL_RE =
	/--([a-z0-9-]+)\s*:\s*oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+(?:deg)?)\s*\)/gi;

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

const THEME_CONTRAST_PAIRS: readonly ContrastPairSpec[] = [
	{ fg: 'warning-ink', bg: 'background' },
	{ fg: 'warning-ink', bg: 'card' },
	{ fg: 'warning-ink', bg: 'popover' },
	{ fg: 'warning-ink', bg: 'card', tint: { token: 'warning', alpha: 0.1 } },
	{ fg: 'warning-ink', bg: 'card', tint: { token: 'warning', alpha: 0.15 } },
	{ fg: 'warning-ink', bg: 'card', tint: { token: 'warning', alpha: 0.2 } },
	{ fg: 'foreground', bg: 'background' },
	{ fg: 'foreground', bg: 'card' },
	{ fg: 'muted-foreground', bg: 'background' },
	{ fg: 'muted-foreground', bg: 'card' },
	{ fg: 'primary', bg: 'background' },
	{ fg: 'primary', bg: 'card' },
	{ fg: 'destructive', bg: 'background' },
	{ fg: 'destructive', bg: 'card' },
	{ fg: 'primary-foreground', bg: 'primary' },
	{ fg: 'destructive-foreground', bg: 'destructive', optional: true }
];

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

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

function linearToSrgb(channel: number): number {
	return channel <= 0.0031308 ? 12.92 * channel : 1.055 * Math.pow(channel, 1 / 2.4) - 0.055;
}

function srgbToLinear(channel: number): number {
	return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
}

export function oklchToLinearRgb(color: OklchColor): LinearRgb {
	const rad = (color.h * Math.PI) / 180;
	const a = color.c * Math.cos(rad);
	const b = color.c * Math.sin(rad);
	const lPrime = color.l + 0.3963377774 * a + 0.2158037573 * b;
	const mPrime = color.l - 0.1055613458 * a - 0.0638541728 * b;
	const sPrime = color.l - 0.0894841775 * a - 1.291485548 * b;
	const l = lPrime * lPrime * lPrime;
	const m = mPrime * mPrime * mPrime;
	const s = sPrime * sPrime * sPrime;
	const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
	const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
	const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
	return [clamp01(r), clamp01(g), clamp01(bl)];
}

function compositeOver(overlay: LinearRgb, base: LinearRgb, alpha: number): LinearRgb {
	const blend = (index: number): number => {
		const fg = linearToSrgb(overlay[index]);
		const bg = linearToSrgb(base[index]);
		return srgbToLinear(fg * alpha + bg * (1 - alpha));
	};
	return [blend(0), blend(1), blend(2)];
}

function relativeLuminance(rgb: LinearRgb): number {
	return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrastRatioRgb(fg: LinearRgb, bg: LinearRgb): number {
	const l1 = relativeLuminance(fg);
	const l2 = relativeLuminance(bg);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

export function computeOklchContrastRatio(fg: OklchColor, bg: OklchColor): number {
	return contrastRatioRgb(oklchToLinearRgb(fg), oklchToLinearRgb(bg));
}

function splitVariantAndUtility(token: string): {
	readonly variant: string;
	readonly utility: string;
} {
	let bracketDepth = 0;
	let lastColon = -1;
	for (let index = 0; index < token.length; index += 1) {
		const ch = token[index];
		if (ch === '[') bracketDepth += 1;
		else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
		else if (ch === ':' && bracketDepth === 0) lastColon = index;
	}
	if (lastColon === -1) return { variant: '', utility: token };
	return { variant: token.slice(0, lastColon + 1), utility: token.slice(lastColon + 1) };
}

function collectSolidBackgrounds(tokens: readonly string[]): Set<string> {
	const solid = new Set<string>();
	for (const token of tokens) {
		const { variant, utility } = splitVariantAndUtility(token);
		const match = SOLID_BG_RE.exec(utility);
		if (match) solid.add(`${variant}${match[1]}`);
	}
	return solid;
}

function checkTokenList(
	tokens: readonly string[],
	file: string,
	line: number,
	violations: UiContrastViolation[]
): void {
	const solidBgs = collectSolidBackgrounds(tokens);
	for (const token of tokens) {
		const { variant, utility } = splitVariantAndUtility(token);
		const match = SEMANTIC_FG_RE.exec(utility);
		if (!match) continue;
		const role = match[1];
		if (role === 'warning') {
			violations.push({
				file,
				line,
				rule: 'orphan-foreground-token',
				message: `Forbidden "${token}"; use "text-warning-ink" for warning text`
			});
			continue;
		}
		if (!solidBgs.has(`${variant}${role}`)) {
			violations.push({
				file,
				line,
				rule: 'orphan-foreground-token',
				message: `Orphan "${token}" requires solid "${variant}bg-${role}" in the same class list`
			});
		}
	}
}

function tokenizeClassText(raw: string): string[] {
	return raw.split(/\s+/).filter(Boolean);
}

function collectExpressionBranches(node: AstRecord | null): string[][] {
	if (!node) return [[]];
	if (node.type === 'Literal' && typeof node.value === 'string') {
		return [tokenizeClassText(node.value)];
	}
	if (node.type === 'TemplateLiteral') {
		return collectTemplateLiteralBranches(node);
	}
	if (node.type === 'ConditionalExpression') {
		return [
			...collectExpressionBranches(asRecord(node.consequent)),
			...collectExpressionBranches(asRecord(node.alternate))
		];
	}
	if (node.type === 'LogicalExpression') {
		if (node.operator === '&&') {
			return [[], ...collectExpressionBranches(asRecord(node.right))];
		}
		return [
			...collectExpressionBranches(asRecord(node.left)),
			...collectExpressionBranches(asRecord(node.right))
		];
	}
	if (node.type === 'CallExpression') {
		return combineArgumentBranches(asNodeList(node.arguments));
	}
	return [[]];
}

function combineTokenBranches(left: string[][], right: string[][]): string[][] {
	const merged: string[][] = [];
	for (const leftBranch of left) {
		for (const rightBranch of right) {
			merged.push([...leftBranch, ...rightBranch]);
		}
	}
	return merged.length > 0 ? merged : [[]];
}

function collectTemplateLiteralBranches(node: AstRecord): string[][] {
	let branches: string[][] = [[]];
	for (const quasi of asNodeList(node.quasis)) {
		const cooked = asRecord(quasi.value)?.cooked;
		if (typeof cooked === 'string') {
			branches = combineTokenBranches(branches, [tokenizeClassText(cooked)]);
		}
	}
	for (const expr of asNodeList(node.expressions)) {
		branches = combineTokenBranches(branches, collectExpressionBranches(expr));
	}
	return branches;
}

function combineArgumentBranches(args: readonly AstRecord[]): string[][] {
	let branches: string[][] = [[]];
	for (const arg of args) {
		branches = combineTokenBranches(branches, collectExpressionBranches(arg));
	}
	return branches;
}

function collectElementClassBranches(node: AstRecord): string[][] {
	let branches: string[][] = [[]];
	for (const attr of asNodeList(node.attributes)) {
		if (attr.type === 'ClassDirective' && typeof attr.name === 'string') {
			branches = combineTokenBranches(branches, [[attr.name]]);
			continue;
		}
		if (attr.type !== 'Attribute' || attr.name !== 'class') continue;
		branches = appendClassAttributeBranches(branches, asAttributeParts(attr.value));
	}
	return branches;
}

function appendClassAttributeBranches(
	initial: string[][],
	parts: readonly AstRecord[]
): string[][] {
	let branches = initial;
	for (const part of parts) {
		if (part.type === 'Text' && typeof part.data === 'string') {
			branches = combineTokenBranches(branches, [tokenizeClassText(part.data)]);
		} else if (part.type === 'ExpressionTag') {
			branches = combineTokenBranches(
				branches,
				collectExpressionBranches(asRecord(part.expression))
			);
		}
	}
	return branches;
}

function appendUniqueViolations(
	branchViolations: readonly UiContrastViolation[],
	seenMessages: Set<string>,
	violations: UiContrastViolation[]
): void {
	for (const violation of branchViolations) {
		if (seenMessages.has(violation.message)) continue;
		seenMessages.add(violation.message);
		violations.push(violation);
	}
}

function checkElementContrast(
	node: AstRecord,
	source: string,
	file: string,
	violations: UiContrastViolation[]
): void {
	const line = nodeLine(source, node);
	const branches = collectElementClassBranches(node);
	const seenMessages = new Set<string>();
	for (const branch of branches) {
		const branchViolations: UiContrastViolation[] = [];
		checkTokenList(branch, file, line, branchViolations);
		appendUniqueViolations(branchViolations, seenMessages, violations);
	}
}

function visitTemplateNode(
	node: AstRecord,
	source: string,
	file: string,
	violations: UiContrastViolation[]
): void {
	if (ELEMENT_NODE_TYPES.has(String(node.type))) {
		checkElementContrast(node, source, file, violations);
		const childFragment = asRecord(node.fragment);
		if (childFragment) visitTemplateFragment(childFragment, source, file, violations);
		return;
	}
	for (const key of BRANCH_KEYS) {
		const branch = asRecord(node[key]);
		if (!branch) continue;
		if (branch.type === 'Fragment') {
			visitTemplateFragment(branch, source, file, violations);
		} else {
			visitTemplateNode(branch, source, file, violations);
		}
	}
}

function visitTemplateFragment(
	fragment: AstRecord,
	source: string,
	file: string,
	violations: UiContrastViolation[]
): void {
	for (const child of asNodeList(fragment.nodes)) {
		visitTemplateNode(child, source, file, violations);
	}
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

function extractTsLiteralText(node: ts.Node): string | null {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
		return node.text;
	}
	return null;
}

function checkScriptContrast(
	code: string,
	file: string,
	lineOffset: number,
	violations: UiContrastViolation[]
): void {
	const sourceFile = ts.createSourceFile(`${file}.ts`, code, ts.ScriptTarget.Latest, true);
	const visit = (node: ts.Node): void => {
		const text = extractTsLiteralText(node);
		if (text !== null) {
			const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
			checkTokenList(tokenizeClassText(text), file, lineOffset + line, violations);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
}

export function checkSvelteContrastSource(source: string, file: string): UiContrastViolation[] {
	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parse(source, { filename: file, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		return [{ file, line: 1, rule: 'parse-error', message: 'Failed to parse Svelte file' }];
	}
	const root = asRecord(parsed.right);
	if (!root) return [];

	const violations: UiContrastViolation[] = [];
	const fragment = asRecord(root.fragment);
	if (fragment) visitTemplateFragment(fragment, source, file, violations);

	for (const block of [
		readScriptBlock(source, root.module),
		readScriptBlock(source, root.instance)
	]) {
		if (block) checkScriptContrast(block.code, file, block.lineOffset, violations);
	}
	return violations;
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

function parseOklchLightness(raw: string): number {
	if (raw.endsWith('%')) return Number.parseFloat(raw.slice(0, -1)) / 100;
	return Number.parseFloat(raw);
}

function parseOklchHue(raw: string): number {
	if (raw.toLowerCase().endsWith('deg')) return Number.parseFloat(raw.slice(0, -3));
	return Number.parseFloat(raw);
}

function parseThemeBlockTokens(
	body: string,
	bodyStart: number,
	fullSource: string,
	target: Map<string, ParsedThemeToken>
): void {
	for (const match of body.matchAll(OKLCH_DECL_RE)) {
		const name = match[1].toLowerCase();
		const l = parseOklchLightness(match[2]);
		const c = Number.parseFloat(match[3]);
		const h = parseOklchHue(match[4]);
		if (!Number.isFinite(l) || !Number.isFinite(c) || !Number.isFinite(h)) continue;
		target.set(name, {
			color: { l, c, h },
			line: lineAtOffset(fullSource, bodyStart + match.index)
		});
	}
}

function extractThemeTokens(
	cleanedSource: string,
	selectorRe: RegExp
): Map<string, ParsedThemeToken> {
	const tokens = new Map<string, ParsedThemeToken>();
	for (const match of cleanedSource.matchAll(selectorRe)) {
		const openBrace = match.index + match[0].length - 1;
		const closeBrace = findMatchingBrace(cleanedSource, openBrace);
		const body = cleanedSource.slice(openBrace + 1, closeBrace);
		parseThemeBlockTokens(body, openBrace + 1, cleanedSource, tokens);
	}
	return tokens;
}

function checkThemePair(
	themeName: string,
	tokens: ReadonlyMap<string, ParsedThemeToken>,
	pair: ContrastPairSpec,
	file: string,
	violations: UiContrastViolation[]
): void {
	const fgToken = tokens.get(pair.fg);
	const bgToken = tokens.get(pair.bg);
	if (!fgToken || !bgToken) {
		if (pair.optional) return;
		const missing = !fgToken ? `--${pair.fg}` : `--${pair.bg}`;
		violations.push({
			file,
			line: 1,
			rule: 'theme-token-contrast',
			message: `Missing required token ${missing} in ${themeName}`
		});
		return;
	}

	let surfaceRgb = oklchToLinearRgb(bgToken.color);
	let surfaceLabel = `--${pair.bg}`;
	if (pair.tint) {
		const tintToken = tokens.get(pair.tint.token);
		if (!tintToken) {
			violations.push({
				file,
				line: fgToken.line,
				rule: 'theme-token-contrast',
				message: `Missing required token --${pair.tint.token} in ${themeName}`
			});
			return;
		}
		surfaceRgb = compositeOver(oklchToLinearRgb(tintToken.color), surfaceRgb, pair.tint.alpha);
		surfaceLabel = `--${pair.bg} + --${pair.tint.token}/${Math.round(pair.tint.alpha * 100)}`;
	}

	const ratio = contrastRatioRgb(oklchToLinearRgb(fgToken.color), surfaceRgb);
	if (ratio < MIN_CONTRAST_AA) {
		violations.push({
			file,
			line: fgToken.line,
			rule: 'theme-token-contrast',
			message: `${themeName} --${pair.fg} on ${surfaceLabel} contrast ${ratio.toFixed(2)}:1 < ${MIN_CONTRAST_AA.toFixed(2)}:1 (WCAG AA)`
		});
	}
}

function checkSingleTheme(
	themeName: string,
	tokens: ReadonlyMap<string, ParsedThemeToken>,
	file: string,
	violations: UiContrastViolation[]
): void {
	const bannedWarningFg = tokens.get('warning-foreground');
	if (bannedWarningFg) {
		violations.push({
			file,
			line: bannedWarningFg.line,
			rule: 'theme-token-contrast',
			message: `${themeName} defines forbidden --warning-foreground; use --warning-ink`
		});
	}
	for (const pair of THEME_CONTRAST_PAIRS) {
		checkThemePair(themeName, tokens, pair, file, violations);
	}
}

export function checkThemeContrastSource(source: string, file: string): UiContrastViolation[] {
	const cleaned = stripCssComments(source);
	const violations: UiContrastViolation[] = [];
	const rootTokens = extractThemeTokens(cleaned, /(?:^|[\n}\s]):root\s*\{/g);
	const darkTokens = extractThemeTokens(cleaned, /(?:^|[\n}\s])\.dark\s*\{/g);

	checkSingleTheme(':root', rootTokens, file, violations);
	checkSingleTheme('.dark', darkTokens, file, violations);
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

function formatViolation(violation: UiContrastViolation): string {
	return `[regmon/ui-contrast] ${violation.file}:${violation.line}: ${violation.message}`;
}

export function checkUiContrast(rootDir: string): string[] {
	const violations: UiContrastViolation[] = [];

	const layoutCssPath = join(rootDir, 'src', 'routes', 'layout.css');
	if (existsSync(layoutCssPath)) {
		const relPath = toPosix(relative(rootDir, layoutCssPath));
		violations.push(...checkThemeContrastSource(readFileSync(layoutCssPath, 'utf8'), relPath));
	}

	for (const fullPath of collectSvelteFiles(join(rootDir, 'src'))) {
		const relPath = toPosix(relative(rootDir, fullPath));
		violations.push(...checkSvelteContrastSource(readFileSync(fullPath, 'utf8'), relPath));
	}

	return violations.map(formatViolation);
}
