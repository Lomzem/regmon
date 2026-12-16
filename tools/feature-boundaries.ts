import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, normalize, relative } from 'node:path';
import { Effect, Either } from 'effect';
import { parse as parseSvelte } from 'svelte/compiler';
import ts from 'typescript';

export interface FeaturePolicyEntry {
	readonly entry: string;
	readonly allows: readonly string[];
}

export const FEATURE_POLICY: Readonly<Record<string, FeaturePolicyEntry>> = {
	monitor: { entry: 'index.ts', allows: ['device-session', 'register-map'] },
	'device-session': { entry: 'index.ts', allows: [] },
	'register-map': { entry: 'index.ts', allows: [] },
	'device-server': { entry: 'index.server.ts', allows: [] }
};

export const FORBIDDEN_LEGACY_PATHS = [
	'src/lib/components/monitor',
	'src/lib/monitor',
	'src/lib/rdl',
	'src/lib/registers',
	'src/lib/serial',
	'src/lib/bridge',
	'src/lib/features/bridge-service',
	'src/lib/contracts/bridge-wire',
	'src/lib/contracts/bridge-wire.ts',
	'scripts/bridge.ts',
	'scripts/ogreg-bridge.ts'
] as const;

interface ExtractedImport {
	readonly specifier: string;
	readonly line: number;
}

interface ScriptExtraction {
	readonly imports: ExtractedImport[];
	readonly dynamicErrors: Array<{ readonly line: number; readonly message: string }>;
}

type Zone =
	| { readonly kind: 'feature'; readonly name: string }
	| { readonly kind: 'contracts' }
	| { readonly kind: 'ui' }
	| { readonly kind: 'routes' }
	| { readonly kind: 'server' }
	| { readonly kind: 'other' };

const SOURCE_EXTENSIONS = ['.ts', '.svelte.ts', '.js', '.svelte', '.mjs', '.mts'] as const;
const SERVER_ONLY_MODULES = new Set<string>([
	'bun',
	'ws',
	...builtinModules.map((mod) => (mod.startsWith('node:') ? mod.slice('node:'.length) : mod))
]);
const SERVER_FILE_RE = /\.server\.[a-z]+$/;
const TEST_FILE_RE = /\.(?:spec|test)\.[a-z]+$/;
const SKIPPED_AST_KEYS = new Set(['type', 'start', 'end', 'loc', 'parent']);

function toPosix(path: string): string {
	return path.replace(/\\/g, '/');
}

function lineAtOffset(source: string, offset: number): number {
	let line = 1;
	const limit = Math.min(offset, source.length);
	for (let index = 0; index < limit; index += 1) {
		if (source.charCodeAt(index) === 10) line += 1;
	}
	return line;
}

function isFile(path: string): boolean {
	if (!existsSync(path)) return false;
	return statSync(path).isFile();
}

function classifyZone(relPath: string): Zone {
	const posix = toPosix(relPath);
	const featureMatch = /^src\/lib\/features\/([^/]+)\//.exec(posix);
	if (featureMatch) return { kind: 'feature', name: featureMatch[1] };
	if (posix.startsWith('src/lib/contracts/')) return { kind: 'contracts' };
	if (posix.startsWith('src/lib/components/ui/')) return { kind: 'ui' };
	if (posix.startsWith('src/routes/')) return { kind: 'routes' };
	if (posix.startsWith('server/')) return { kind: 'server' };
	return { kind: 'other' };
}

function isBrowserZone(relPath: string): boolean {
	const posix = toPosix(relPath);
	if (!posix.startsWith('src/')) return false;
	if (TEST_FILE_RE.test(posix) || SERVER_FILE_RE.test(posix)) return false;
	return !posix.startsWith('src/lib/features/device-server/');
}

function scanNonLiteralDynamicImports(
	sourceFile: ts.SourceFile,
	lineOffset: number,
	errors: Array<{ readonly line: number; readonly message: string }>
): void {
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const firstArg = node.arguments[0];
			const isLiteral =
				firstArg !== undefined &&
				(ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg));
			if (!isLiteral) {
				const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
				errors.push({
					line: lineOffset + line,
					message: 'Non-literal dynamic import() is forbidden'
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
}

function extractTsImports(code: string, fileName: string, lineOffset: number): ScriptExtraction {
	const preprocessed = ts.preProcessFile(code, true, true);
	const imports: ExtractedImport[] = [];
	for (const entry of preprocessed.importedFiles) {
		imports.push({
			specifier: entry.fileName,
			line: lineOffset + lineAtOffset(code, entry.pos) - 1
		});
	}

	const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);
	const dynamicErrors: Array<{ readonly line: number; readonly message: string }> = [];
	scanNonLiteralDynamicImports(sourceFile, lineOffset, dynamicErrors);
	return { imports, dynamicErrors };
}

function readScriptBlock(
	source: string,
	scriptNode: unknown
): { readonly code: string; readonly lineOffset: number } | null {
	if (typeof scriptNode !== 'object' || scriptNode === null) return null;
	const record = scriptNode as Record<string, unknown>;
	const content = record.content as Record<string, unknown> | undefined;
	const start = typeof content?.start === 'number' ? content.start : null;
	const end = typeof content?.end === 'number' ? content.end : null;
	if (start === null || end === null || end < start) return null;
	return {
		code: source.slice(start, end),
		lineOffset: lineAtOffset(source, start)
	};
}

function extractImportExpressionSpecifier(sourceNode: unknown): string | null {
	if (typeof sourceNode !== 'object' || sourceNode === null) return null;
	const rec = sourceNode as Record<string, unknown>;
	if (rec.type === 'Literal' && typeof rec.value === 'string') return rec.value;
	if (
		rec.type === 'TemplateLiteral' &&
		Array.isArray(rec.expressions) &&
		rec.expressions.length === 0 &&
		Array.isArray(rec.quasis) &&
		rec.quasis.length === 1
	) {
		const quasi = rec.quasis[0] as Record<string, unknown> | undefined;
		const val = quasi?.value as Record<string, unknown> | undefined;
		return typeof val?.cooked === 'string' ? val.cooked : null;
	}
	return null;
}

function scanTemplateImports(
	value: unknown,
	relPath: string,
	source: string,
	imports: ExtractedImport[],
	errors: string[]
): void {
	if (Array.isArray(value)) {
		for (const item of value) scanTemplateImports(item, relPath, source, imports, errors);
		return;
	}
	if (typeof value !== 'object' || value === null) return;
	const node = value as Record<string, unknown>;
	if (node.type === 'ImportExpression') {
		const start = typeof node.start === 'number' ? node.start : 0;
		const line = lineAtOffset(source, start);
		const specifier = extractImportExpressionSpecifier(node.source);
		if (specifier !== null) imports.push({ specifier, line });
		else errors.push(`${relPath}:${line}: Non-literal dynamic import() is forbidden`);
	}
	for (const [key, child] of Object.entries(node)) {
		if (SKIPPED_AST_KEYS.has(key)) continue;
		scanTemplateImports(child, relPath, source, imports, errors);
	}
}

function extractFileImports(
	relPath: string,
	source: string
): {
	readonly imports: ExtractedImport[];
	readonly errors: string[];
} {
	if (!relPath.endsWith('.svelte')) {
		const result = extractTsImports(source, relPath, 1);
		return {
			imports: result.imports,
			errors: result.dynamicErrors.map((err) => `${relPath}:${err.line}: ${err.message}`)
		};
	}

	const parsed = Effect.runSync(
		Effect.either(Effect.try(() => parseSvelte(source, { filename: relPath, modern: true })))
	);
	if (Either.isLeft(parsed)) {
		return { imports: [], errors: [`${relPath}:1: Failed to parse Svelte file`] };
	}

	const root = parsed.right as unknown as Record<string, unknown>;
	const imports: ExtractedImport[] = [];
	const errors: string[] = [];

	for (const block of [
		readScriptBlock(source, root.module),
		readScriptBlock(source, root.instance)
	]) {
		if (!block) continue;
		const extracted = extractTsImports(block.code, `${relPath}.ts`, block.lineOffset);
		imports.push(...extracted.imports);
		for (const err of extracted.dynamicErrors) {
			errors.push(`${relPath}:${err.line}: ${err.message}`);
		}
	}

	scanTemplateImports(root.fragment, relPath, source, imports, errors);

	return { imports, errors };
}

function isLocalSpecifier(specifier: string): boolean {
	return (
		specifier.startsWith('./') ||
		specifier.startsWith('../') ||
		specifier.startsWith('$lib/') ||
		specifier.startsWith('/src/')
	);
}

function isServerOnlyExternal(specifier: string): boolean {
	if (specifier === 'bun' || specifier.startsWith('bun:') || specifier.startsWith('node:')) {
		return true;
	}
	if (SERVER_ONLY_MODULES.has(specifier)) return true;
	const root = specifier.split('/')[0];
	return SERVER_ONLY_MODULES.has(root);
}

function resolveLocalBasePath(rootDir: string, fromRelPath: string, specifier: string): string {
	if (specifier.startsWith('$lib/')) {
		return join(rootDir, 'src', 'lib', specifier.slice('$lib/'.length));
	}
	if (specifier.startsWith('/src/')) {
		return normalize(join(rootDir, specifier.slice(1)));
	}
	return normalize(join(rootDir, dirname(fromRelPath), specifier));
}

function buildResolutionCandidates(basePath: string): string[] {
	const candidates: string[] = [basePath];
	if (basePath.endsWith('.js') || basePath.endsWith('.mjs')) {
		const stem = basePath.replace(/\.(?:js|mjs)$/, '');
		candidates.push(`${stem}.ts`, `${stem}.svelte.ts`, `${stem}.d.ts`);
	}
	for (const ext of SOURCE_EXTENSIONS) {
		candidates.push(`${basePath}${ext}`);
	}
	candidates.push(
		join(basePath, 'index.ts'),
		join(basePath, 'index.server.ts'),
		join(basePath, 'index.js')
	);
	return candidates;
}

function resolveLocalImport(
	rootDir: string,
	fromRelPath: string,
	specifier: string
): string | null {
	const basePath = resolveLocalBasePath(rootDir, fromRelPath, specifier);

	for (const candidate of buildResolutionCandidates(basePath)) {
		if (isFile(candidate)) {
			return toPosix(relative(rootDir, candidate));
		}
	}
	return null;
}

function featureEntryPath(featureName: string): string | null {
	const policy = FEATURE_POLICY[featureName];
	return policy ? `src/lib/features/${featureName}/${policy.entry}` : null;
}

function checkBrowserImport(
	relPath: string,
	line: number,
	specifier: string,
	resolvedTarget: string | null
): string | null {
	if (!isBrowserZone(relPath)) return null;
	if (isServerOnlyExternal(specifier)) {
		return `${relPath}:${line}: Browser code cannot import server runtime "${specifier}"`;
	}
	if (!resolvedTarget) return null;
	if (resolvedTarget.startsWith('server/')) {
		return `${relPath}:${line}: Browser code cannot import server entry file "${resolvedTarget}"`;
	}
	if (
		resolvedTarget.startsWith('src/lib/features/device-server/') ||
		SERVER_FILE_RE.test(resolvedTarget)
	) {
		return `${relPath}:${line}: Browser code cannot import server module "${resolvedTarget}"`;
	}
	return null;
}

function checkFeatureTargetImport(
	relPath: string,
	line: number,
	sourceZone: Zone,
	targetFeature: string,
	targetRelPath: string
): string | null {
	const entry = featureEntryPath(targetFeature);
	if (sourceZone.kind === 'feature' && sourceZone.name === targetFeature) {
		if (entry && targetRelPath === entry) {
			return `${relPath}:${line}: Self-barrel import "${targetRelPath}" is forbidden`;
		}
		return null;
	}

	if (sourceZone.kind === 'contracts' || sourceZone.kind === 'ui') {
		return `${relPath}:${line}: ${sourceZone.kind} cannot import feature "${targetFeature}"`;
	}

	if (sourceZone.kind === 'other') {
		return `${relPath}:${line}: Non-feature module cannot import feature "${targetFeature}"`;
	}

	if (sourceZone.kind === 'routes') {
		if (targetFeature !== 'monitor' || targetRelPath !== entry) {
			return `${relPath}:${line}: Routes may only import monitor public entry (${featureEntryPath('monitor')})`;
		}
		return null;
	}

	if (sourceZone.kind === 'server') {
		if (relPath !== 'server/main.ts') {
			return `${relPath}:${line}: Only server/main.ts may import device-server public entry`;
		}
		if (targetFeature !== 'device-server' || targetRelPath !== entry) {
			return `${relPath}:${line}: Server entry may only import device-server public entry (${featureEntryPath('device-server')})`;
		}
		return null;
	}

	if (sourceZone.kind === 'feature') {
		const policy = FEATURE_POLICY[sourceZone.name];
		if (!policy || !policy.allows.includes(targetFeature)) {
			return `${relPath}:${line}: Feature "${sourceZone.name}" cannot import feature "${targetFeature}"`;
		}
		if (targetRelPath !== entry) {
			return `${relPath}:${line}: Cross-feature import must target public entry "${entry}" (got "${targetRelPath}")`;
		}
	}

	return null;
}

function checkResolvedImport(
	relPath: string,
	line: number,
	specifier: string,
	resolvedTarget: string
): string | null {
	const browserError = checkBrowserImport(relPath, line, specifier, resolvedTarget);
	if (browserError) return browserError;

	const sourceZone = classifyZone(relPath);
	const targetZone = classifyZone(resolvedTarget);

	if (targetZone.kind === 'feature') {
		return checkFeatureTargetImport(relPath, line, sourceZone, targetZone.name, resolvedTarget);
	}

	if (sourceZone.kind === 'server' && targetZone.kind !== 'server') {
		return `${relPath}:${line}: Server entry may only import device-server entry (got "${resolvedTarget}")`;
	}

	return null;
}

function discoverFeatureDirs(featuresDir: string, errors: string[]): Set<string> {
	const discovered = new Set<string>();
	if (!existsSync(featuresDir)) return discovered;
	for (const entry of readdirSync(featuresDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		discovered.add(entry.name);
		if (!(entry.name in FEATURE_POLICY)) {
			errors.push(`Undeclared feature directory: src/lib/features/${entry.name}`);
		}
	}
	return discovered;
}

function checkFeatureDirectories(rootDir: string): string[] {
	const featuresDir = join(rootDir, 'src', 'lib', 'features');
	const errors: string[] = [];
	const discovered = discoverFeatureDirs(featuresDir, errors);

	for (const [featureName, policy] of Object.entries(FEATURE_POLICY)) {
		if (!discovered.has(featureName)) {
			errors.push(`Missing declared feature directory: src/lib/features/${featureName}`);
			continue;
		}
		const entryFile = join(featuresDir, featureName, policy.entry);
		if (!isFile(entryFile)) {
			errors.push(`Missing feature public entry: src/lib/features/${featureName}/${policy.entry}`);
		}
	}

	return errors;
}

function checkLegacyPaths(rootDir: string): string[] {
	const errors: string[] = [];
	for (const legacyPath of FORBIDDEN_LEGACY_PATHS) {
		if (existsSync(join(rootDir, legacyPath))) {
			errors.push(`Forbidden legacy path present: ${legacyPath}`);
		}
	}
	return errors;
}

function collectSourceFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectSourceFiles(fullPath));
		} else if (entry.isFile() && /\.(?:ts|mts|js|mjs|svelte)$/.test(entry.name)) {
			results.push(fullPath);
		}
	}
	return results;
}

function validateImportEntry(
	rootDir: string,
	relPath: string,
	entry: ExtractedImport
): string | null {
	if (!isLocalSpecifier(entry.specifier)) {
		return checkBrowserImport(relPath, entry.line, entry.specifier, null);
	}
	const resolved = resolveLocalImport(rootDir, relPath, entry.specifier);
	if (resolved === null) {
		return `${relPath}:${entry.line}: Unresolved local import "${entry.specifier}"`;
	}
	return checkResolvedImport(relPath, entry.line, entry.specifier, resolved);
}

function checkSingleFile(rootDir: string, fullPath: string): string[] {
	const relPath = toPosix(relative(rootDir, fullPath));
	const source = readFileSync(fullPath, 'utf8');
	const extracted = extractFileImports(relPath, source);
	const errors = [...extracted.errors];

	for (const entry of extracted.imports) {
		const issue = validateImportEntry(rootDir, relPath, entry);
		if (issue) errors.push(issue);
	}

	return errors;
}

export function checkFeatureBoundaries(rootDir: string): string[] {
	const errors: string[] = [...checkLegacyPaths(rootDir), ...checkFeatureDirectories(rootDir)];

	const files = [
		...collectSourceFiles(join(rootDir, 'src')),
		...collectSourceFiles(join(rootDir, 'server'))
	];

	for (const fullPath of files) {
		errors.push(...checkSingleFile(rootDir, fullPath));
	}

	return errors.map((error) => `[feature-boundaries] ${error}`);
}
