/// <reference types="bun" />
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	type Dirent,
	type Stats
} from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { Effect, Either } from 'effect';

type ContentEncoding = 'identity' | 'gzip' | 'br';

interface EncodedVariant {
	readonly encoding: ContentEncoding;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly etag: string;
	readonly contentLength: string;
}

interface IndexedAsset {
	readonly contentType: string;
	readonly cacheControl: string;
	identity: EncodedVariant | null;
	gzip: EncodedVariant | null;
	br: EncodedVariant | null;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.webp': 'image/webp',
	'.woff2': 'font/woff2',
	'.woff': 'font/woff',
	'.txt': 'text/plain; charset=utf-8',
	'.wasm': 'application/wasm',
	'.map': 'application/json; charset=utf-8'
};

const IMMUTABLE_PREFIX = '/_app/immutable/';
const QUALITY_VALUE_RE = /^(?:0(?:\.\d*)?|1(?:\.0*)?|\.\d+)$/;
const IMPLICIT_IDENTITY_QUALITY = 0.0001;

interface EncodingQualities {
	readonly br: number;
	readonly gzip: number;
	readonly identity: number;
}

function stripWeakPrefix(tag: string): string {
	const trimmed = tag.trim();
	return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
	if (header === null || header.trim().length === 0) return false;
	const target = stripWeakPrefix(etag);
	for (const part of header.split(',')) {
		const candidate = part.trim();
		if (candidate === '*' || stripWeakPrefix(candidate) === target) return true;
	}
	return false;
}

function parseQuality(params: readonly string[]): number {
	for (const param of params) {
		const trimmed = param.trim();
		const eqIndex = trimmed.indexOf('=');
		if (eqIndex === -1) continue;
		if (trimmed.slice(0, eqIndex).trim().toLowerCase() !== 'q') continue;
		const raw = trimmed.slice(eqIndex + 1).trim();
		if (!QUALITY_VALUE_RE.test(raw)) return 0;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return 0;
		return parsed;
	}
	return 1;
}

function parseAcceptedEncodings(header: string | null): EncodingQualities {
	if (header === null || header.trim().length === 0) {
		return { br: 0, gzip: 0, identity: 1 };
	}

	let brQuality: number | null = null;
	let gzipQuality: number | null = null;
	let identityQuality: number | null = null;
	let wildcardQuality: number | null = null;

	for (const entry of header.split(',')) {
		const [rawToken, ...params] = entry.split(';');
		const token = rawToken.trim().toLowerCase();
		if (token.length === 0) continue;
		const quality = parseQuality(params);
		if (token === 'br') brQuality = quality;
		else if (token === 'gzip') gzipQuality = quality;
		else if (token === 'identity') identityQuality = quality;
		else if (token === '*') wildcardQuality = quality;
	}

	return {
		br: brQuality ?? wildcardQuality ?? 0,
		gzip: gzipQuality ?? wildcardQuality ?? 0,
		identity: identityQuality ?? wildcardQuality ?? IMPLICIT_IDENTITY_QUALITY
	};
}

function hasForbiddenPathToken(rawPath: string): boolean {
	if (rawPath.includes('\0') || rawPath.includes('\\')) return true;
	const lower = rawPath.toLowerCase();
	if (lower.includes('%00') || lower.includes('%5c')) return true;
	for (const segment of rawPath.split('/')) {
		if (segment === '..' || segment.toLowerCase() === '%2e%2e') return true;
	}
	return false;
}

function safeDecodePath(rawPath: string): string | null {
	if (hasForbiddenPathToken(rawPath)) return null;
	const decoded = Effect.runSync(Effect.either(Effect.try(() => decodeURIComponent(rawPath))));
	if (Either.isLeft(decoded)) return null;
	const value = decoded.right;
	if (value.includes('\0') || value.includes('\\')) return null;
	for (const segment of value.split('/')) {
		if (segment === '..') return null;
	}
	return value;
}

function isInsideRoot(candidate: string, rootDir: string, rootWithSep: string): boolean {
	return candidate === rootDir || candidate.startsWith(rootWithSep);
}

function resolveCanonicalRoot(staticDir: string): string | null {
	const resolved = resolve(staticDir);
	if (!existsSync(resolved)) return null;
	const real = Effect.runSync(Effect.either(Effect.try(() => realpathSync(resolved))));
	if (Either.isLeft(real)) return null;
	const info = Effect.runSync(Effect.either(Effect.try(() => statSync(real.right))));
	if (Either.isLeft(info) || !info.right.isDirectory()) return null;
	return real.right;
}

function contentTypeForPath(urlPath: string): string {
	const ext = extname(urlPath).toLowerCase();
	return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function cacheControlForPath(normalizedUrlPath: string): string {
	if (normalizedUrlPath.startsWith(IMMUTABLE_PREFIX)) {
		return 'public, max-age=31536000, immutable';
	}
	return 'no-cache';
}

function buildAssetEtag(size: number, mtimeMs: number, encoding: ContentEncoding): string {
	const sizeHex = size.toString(16);
	const mtimeHex = Math.trunc(mtimeMs).toString(16);
	return `"${sizeHex}-${mtimeHex}-${encoding}"`;
}

function classifyUrlVariant(urlPath: string): {
	readonly baseUrlPath: string;
	readonly encoding: ContentEncoding;
} {
	if (urlPath.endsWith('.br') && urlPath.length > 3) {
		return { baseUrlPath: urlPath.slice(0, -3), encoding: 'br' };
	}
	if (urlPath.endsWith('.gz') && urlPath.length > 3) {
		return { baseUrlPath: urlPath.slice(0, -3), encoding: 'gzip' };
	}
	return { baseUrlPath: urlPath, encoding: 'identity' };
}

function loadCanonicalFile(
	fullPath: string,
	rootDir: string,
	rootWithSep: string
): { readonly realPath: string; readonly stat: Stats } | null {
	const real = Effect.runSync(Effect.either(Effect.try(() => realpathSync(fullPath))));
	if (Either.isLeft(real)) return null;
	if (!isInsideRoot(real.right, rootDir, rootWithSep)) return null;
	const info = Effect.runSync(Effect.either(Effect.try(() => statSync(real.right))));
	if (Either.isLeft(info)) return null;
	return { realPath: real.right, stat: info.right };
}

function readVariantBytes(
	realPath: string,
	stat: Stats,
	encoding: ContentEncoding
): EncodedVariant | null {
	const raw = Effect.runSync(Effect.either(Effect.try(() => readFileSync(realPath))));
	if (Either.isLeft(raw)) return null;
	const bytes = new Uint8Array(raw.right.byteLength);
	bytes.set(raw.right);
	return {
		encoding,
		bytes,
		etag: buildAssetEtag(bytes.byteLength, stat.mtimeMs, encoding),
		contentLength: String(bytes.byteLength)
	};
}

function registerAssetFile(
	assets: Map<string, IndexedAsset>,
	urlPath: string,
	realPath: string,
	stat: Stats
): void {
	const { baseUrlPath, encoding } = classifyUrlVariant(urlPath);
	const variant = readVariantBytes(realPath, stat, encoding);
	if (variant === null) return;

	let entry = assets.get(baseUrlPath);
	if (!entry) {
		entry = {
			contentType: contentTypeForPath(baseUrlPath),
			cacheControl: cacheControlForPath(baseUrlPath),
			identity: null,
			gzip: null,
			br: null
		};
		assets.set(baseUrlPath, entry);
	}
	entry[encoding] = variant;
}

function readDirEntries(dirPath: string): readonly Dirent[] {
	const result = Effect.runSync(
		Effect.either(Effect.try(() => readdirSync(dirPath, { withFileTypes: true })))
	);
	return Either.isRight(result) ? result.right : [];
}

function walkStaticDirectory(
	dirPath: string,
	urlPrefix: string,
	rootDir: string,
	rootWithSep: string,
	visitedDirs: Set<string>,
	assets: Map<string, IndexedAsset>
): void {
	for (const entry of readDirEntries(dirPath)) {
		const fullPath = join(dirPath, entry.name);
		const urlPath = `${urlPrefix}/${entry.name}`;
		const loaded = loadCanonicalFile(fullPath, rootDir, rootWithSep);
		if (loaded === null) continue;

		if (loaded.stat.isDirectory() && !visitedDirs.has(loaded.realPath)) {
			visitedDirs.add(loaded.realPath);
			walkStaticDirectory(loaded.realPath, urlPath, rootDir, rootWithSep, visitedDirs, assets);
			continue;
		}
		if (loaded.stat.isFile()) {
			registerAssetFile(assets, urlPath, loaded.realPath, loaded.stat);
		}
	}
}

function indexStaticDirectory(staticDir: string): ReadonlyMap<string, IndexedAsset> {
	const assets = new Map<string, IndexedAsset>();
	const rootDir = resolveCanonicalRoot(staticDir);
	if (rootDir === null) return assets;
	const rootWithSep = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
	const visitedDirs = new Set<string>([rootDir]);
	walkStaticDirectory(rootDir, '', rootDir, rootWithSep, visitedDirs, assets);
	return assets;
}

function selectAssetVariant(
	asset: IndexedAsset,
	acceptEncoding: string | null
): EncodedVariant | null {
	const qualities = parseAcceptedEncodings(acceptEncoding);
	const candidates: readonly (readonly [EncodedVariant | null, number])[] = [
		[asset.br, qualities.br],
		[asset.gzip, qualities.gzip],
		[asset.identity, qualities.identity]
	];

	let bestVariant: EncodedVariant | null = null;
	let bestQuality = 0;
	for (const [variant, quality] of candidates) {
		if (variant === null || quality <= bestQuality) continue;
		bestVariant = variant;
		bestQuality = quality;
	}
	return bestVariant;
}

function extractRawPathname(rawUrl: string): string {
	const schemeEnd = rawUrl.indexOf('://');
	const pathStart = schemeEnd === -1 ? 0 : rawUrl.indexOf('/', schemeEnd + 3);
	if (pathStart === -1) return '/';
	const queryStart = rawUrl.indexOf('?', pathStart);
	const hashStart = rawUrl.indexOf('#', pathStart);
	if (queryStart !== -1 && hashStart !== -1) {
		return rawUrl.slice(pathStart, Math.min(queryStart, hashStart));
	}
	if (queryStart !== -1) return rawUrl.slice(pathStart, queryStart);
	if (hashStart !== -1) return rawUrl.slice(pathStart, hashStart);
	return rawUrl.slice(pathStart);
}

export function createStaticAssetHandler(
	staticDir: string
): (request: Request, url: URL) => Response {
	const assets = indexStaticDirectory(staticDir);

	return (request: Request, _url: URL): Response => {
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return new Response('Method Not Allowed', {
				status: 405,
				headers: { Allow: 'GET, HEAD' }
			});
		}

		const decodedPath = safeDecodePath(extractRawPathname(request.url));
		if (decodedPath === null) {
			return new Response('Bad Request', { status: 400 });
		}

		const normalizedUrlPath = decodedPath === '/' ? '/index.html' : decodedPath;
		const asset = assets.get(normalizedUrlPath);
		if (asset === undefined) {
			return new Response('Not Found', { status: 404 });
		}

		const variant = selectAssetVariant(asset, request.headers.get('accept-encoding'));
		if (variant === null) {
			return new Response('Not Acceptable', {
				status: 406,
				headers: { Vary: 'Accept-Encoding' }
			});
		}

		const headers = new Headers({
			'Content-Type': asset.contentType,
			'Cache-Control': asset.cacheControl,
			ETag: variant.etag,
			Vary: 'Accept-Encoding'
		});
		if (variant.encoding !== 'identity') {
			headers.set('Content-Encoding', variant.encoding);
		}

		if (matchesIfNoneMatch(request.headers.get('if-none-match'), variant.etag)) {
			return new Response(null, { status: 304, headers });
		}

		headers.set('Content-Length', variant.contentLength);
		if (request.method === 'HEAD') {
			return new Response(null, { status: 200, headers });
		}
		return new Response(variant.bytes, { status: 200, headers });
	};
}
