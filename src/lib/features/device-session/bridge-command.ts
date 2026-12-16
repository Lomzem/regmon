import { Effect, Either } from 'effect';
import {
	BRIDGE_HOST_PATTERN,
	BRIDGE_SLOT_MAX,
	BRIDGE_SLOT_MIN,
	DEFAULT_BRIDGE_ALLOW_ORIGINS,
	DEFAULT_BRIDGE_URL
} from '$lib/contracts/bridge-wire';

export const DEFAULT_BRIDGE_WS_URL = DEFAULT_BRIDGE_URL;
export const BRIDGE_HOST_PLACEHOLDER = '192.0.2.1';
export const BRIDGE_SLOT_PLACEHOLDER = '1–20';
export const BUN_INSTALL_COMMAND = 'curl -fsSL https://bun.sh/install | bash';

const MAX_HOST_LENGTH = 253;
const HAS_ALNUM_RE = /[A-Za-z0-9]/;
const STRICT_DIGITS_RE = /^\d+$/;

function parseHttpUrl(raw: string): URL | null {
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(raw))));
	if (Either.isLeft(parsed)) return null;
	const url = parsed.right;
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	if (url.origin === 'null') return null;
	return url;
}

function normalizeBasePath(basePath: string): string {
	const trimmed = basePath.trim().replace(/\/+$/, '');
	if (trimmed.length === 0 || trimmed === '/') return '';
	return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function deriveBasePath(pathname: string): string {
	const trimmed = pathname.replace(/\/+$/, '');
	if (trimmed.length === 0 || trimmed === '/') return '';
	const lastSlash = trimmed.lastIndexOf('/');
	const lastSegment = trimmed.slice(lastSlash + 1);
	if (lastSegment.includes('.')) {
		return trimmed.slice(0, lastSlash);
	}
	return trimmed;
}

function isDefaultAllowedOrigin(url: URL): boolean {
	if (DEFAULT_BRIDGE_ALLOW_ORIGINS.some((origin) => origin === url.origin)) {
		return true;
	}
	return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

function formatAllowOriginFlag(url: URL | null): string {
	if (url === null || isDefaultAllowedOrigin(url)) return '';
	return ` --allow-origin ${url.origin}`;
}

export function validateBridgeHost(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_HOST_LENGTH) return null;
	if (trimmed.startsWith('-')) return null;
	if (!BRIDGE_HOST_PATTERN.test(trimmed)) return null;
	if (!HAS_ALNUM_RE.test(trimmed)) return null;
	return trimmed;
}

export function validateBridgeSlot(raw: string): number | null {
	const trimmed = raw.trim();
	if (!STRICT_DIGITS_RE.test(trimmed)) return null;
	const value = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(value) || value < BRIDGE_SLOT_MIN || value > BRIDGE_SLOT_MAX) {
		return null;
	}
	return value;
}

export function normalizeBridgeWsUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;

	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(trimmed))));
	if (Either.isLeft(parsed)) return null;

	const url = parsed.right;
	if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
	if (url.hostname.length === 0) return null;

	const pathname = url.pathname === '/' ? '' : url.pathname;
	return `${url.protocol}//${url.host}${pathname}`;
}

export function resolveBridgeBundleUrl(pageHref: string, basePath?: string): string | null {
	const url = parseHttpUrl(pageHref);
	if (url === null) return null;
	const normalizedBase =
		basePath !== undefined ? normalizeBasePath(basePath) : deriveBasePath(url.pathname);
	return `${url.origin}${normalizedBase}/bridge.js`;
}

export function buildBridgeCommand(
	host: string,
	slot: string,
	pageHref: string,
	basePath?: string
): string | null {
	const validHost = validateBridgeHost(host);
	const validSlot = validateBridgeSlot(slot);
	if (validHost === null || validSlot === null) return null;

	const url = parseHttpUrl(pageHref);
	const bundleUrl = resolveBridgeBundleUrl(pageHref, basePath);
	if (url === null || bundleUrl === null) return null;

	return `curl -fsSLo regmon-bridge.js ${bundleUrl} && bun regmon-bridge.js --host ${validHost} --slot ${validSlot}${formatAllowOriginFlag(url)}`;
}

export function buildBridgeCommandPreview(
	host: string,
	slot: string,
	pageHref: string,
	basePath?: string
): string {
	const exact = buildBridgeCommand(host, slot, pageHref, basePath);
	if (exact !== null) return exact;

	const url = parseHttpUrl(pageHref);
	const bundleUrl = resolveBridgeBundleUrl(pageHref, basePath) ?? 'bridge.js';
	const hostToken = validateBridgeHost(host) ?? '<host>';
	const slotToken = validateBridgeSlot(slot) ?? '<slot>';
	return `curl -fsSLo regmon-bridge.js ${bundleUrl} && bun regmon-bridge.js --host ${hostToken} --slot ${slotToken}${formatAllowOriginFlag(url)}`;
}
