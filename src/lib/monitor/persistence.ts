import { Data, Effect, Either } from 'effect';
import { parseBridgeUrl, redactBridgeUrl } from '$lib/bridge/protocol';

const STORAGE_KEY = 'regmon.monitor.v1';

export const MIN_POLL_INTERVAL_MS = 100;
export const MAX_POLL_INTERVAL_MS = 60_000;

export type TransportMode = 'serial' | 'bridge';

export interface MonitorSettings {
	readonly intervalMs: number;
	readonly watchlist: readonly number[];
	readonly rdlSource: string;
	readonly rdlFileName: string;
	readonly transportMode: TransportMode;
	readonly bridgeUrl: string;
}

export class PersistenceError extends Data.TaggedError('PersistenceError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseInterval(value: unknown): number {
	if (
		typeof value !== 'number' ||
		!Number.isFinite(value) ||
		value < MIN_POLL_INTERVAL_MS ||
		value > MAX_POLL_INTERVAL_MS
	) {
		throw new Error('Invalid poll interval');
	}
	return Math.round(value);
}

function parseWatchlist(value: unknown): readonly number[] {
	if (!Array.isArray(value)) throw new Error('Invalid watchlist');
	const addresses: number[] = [];
	const seen = new Set<number>();
	for (const entry of value) {
		if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 0xff) {
			throw new Error('Watchlist entry out of range');
		}
		if (seen.has(entry)) throw new Error('Duplicate watchlist entry');
		seen.add(entry);
		addresses.push(entry);
	}
	return addresses;
}

function parseStringField(value: unknown, fieldName: string): string {
	if (typeof value !== 'string') throw new Error(`Invalid ${fieldName}`);
	return value;
}

function parseTransportMode(value: unknown): TransportMode {
	if (value !== 'serial' && value !== 'bridge') {
		throw new Error('Invalid transportMode');
	}
	return value;
}

function parseStoredBridgeUrl(value: unknown): string {
	if (typeof value !== 'string') throw new Error('Invalid bridgeUrl');
	const parsed = Effect.runSync(Effect.either(parseBridgeUrl(value)));
	if (Either.isLeft(parsed)) throw new Error(parsed.left.message);
	return redactBridgeUrl(parsed.right);
}

function parseStoredSettings(raw: unknown): {
	readonly settings: Partial<MonitorSettings>;
	readonly needsScrub: boolean;
} {
	if (!isRecord(raw)) throw new Error('Stored settings must be an object');
	let needsScrub = false;
	const result: {
		intervalMs?: number;
		watchlist?: readonly number[];
		rdlSource?: string;
		rdlFileName?: string;
		transportMode?: TransportMode;
		bridgeUrl?: string;
	} = {};
	if (raw.intervalMs !== undefined) result.intervalMs = parseInterval(raw.intervalMs);
	if (raw.watchlist !== undefined) result.watchlist = parseWatchlist(raw.watchlist);
	if (raw.rdlSource !== undefined) result.rdlSource = parseStringField(raw.rdlSource, 'rdlSource');
	if (raw.rdlFileName !== undefined) {
		result.rdlFileName = parseStringField(raw.rdlFileName, 'rdlFileName');
	}
	if (raw.transportMode !== undefined) {
		result.transportMode = parseTransportMode(raw.transportMode);
	}
	if (raw.bridgeUrl !== undefined) {
		const redacted = parseStoredBridgeUrl(raw.bridgeUrl);
		result.bridgeUrl = redacted;
		needsScrub = raw.bridgeUrl !== redacted;
	}
	return { settings: result, needsScrub };
}

function writeSettings(
	storage: Storage,
	settings: Partial<MonitorSettings>
): Effect.Effect<void, PersistenceError> {
	const sanitized: Partial<MonitorSettings> =
		settings.bridgeUrl === undefined
			? settings
			: { ...settings, bridgeUrl: redactBridgeUrl(settings.bridgeUrl) };
	return Effect.try({
		try: () => storage.setItem(STORAGE_KEY, JSON.stringify(sanitized)),
		catch: (cause) => new PersistenceError({ message: 'Could not save monitor settings', cause })
	});
}

export function getBrowserStorage(): Effect.Effect<Storage | undefined, PersistenceError> {
	return Effect.try({
		try: () => (typeof window === 'undefined' ? undefined : window.localStorage),
		catch: (cause) => new PersistenceError({ message: 'Browser storage is unavailable', cause })
	});
}

export function loadSettings(
	storage: Storage
): Effect.Effect<Partial<MonitorSettings>, PersistenceError> {
	return Effect.try({
		try: () => {
			const value = storage.getItem(STORAGE_KEY);
			if (value === null) return { settings: {}, needsScrub: false };
			const parsed: unknown = JSON.parse(value);
			return parseStoredSettings(parsed);
		},
		catch: (cause) => new PersistenceError({ message: 'Could not load monitor settings', cause })
	}).pipe(
		Effect.tap(({ settings, needsScrub }) =>
			needsScrub ? Effect.ignore(writeSettings(storage, settings)) : Effect.void
		),
		Effect.map(({ settings }) => settings)
	);
}

export function saveSettings(
	storage: Storage,
	settings: MonitorSettings
): Effect.Effect<void, PersistenceError> {
	return writeSettings(storage, settings);
}
