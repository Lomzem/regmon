import { Data, Effect } from 'effect';

const STORAGE_KEY = 'regmon.monitor.v1';

export const MIN_POLL_INTERVAL_MS = 100;
export const MAX_POLL_INTERVAL_MS = 60_000;

export interface MonitorSettings {
	readonly intervalMs: number;
	readonly watchlist: readonly number[];
	readonly rdlSource: string;
	readonly rdlFileName: string;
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

function parseStoredSettings(raw: unknown): Partial<MonitorSettings> {
	if (!isRecord(raw)) throw new Error('Stored settings must be an object');
	const result: {
		intervalMs?: number;
		watchlist?: readonly number[];
		rdlSource?: string;
		rdlFileName?: string;
	} = {};
	if (raw.intervalMs !== undefined) result.intervalMs = parseInterval(raw.intervalMs);
	if (raw.watchlist !== undefined) result.watchlist = parseWatchlist(raw.watchlist);
	if (raw.rdlSource !== undefined) result.rdlSource = parseStringField(raw.rdlSource, 'rdlSource');
	if (raw.rdlFileName !== undefined) {
		result.rdlFileName = parseStringField(raw.rdlFileName, 'rdlFileName');
	}
	return result;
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
			if (value === null) return {};
			const parsed: unknown = JSON.parse(value);
			return parseStoredSettings(parsed);
		},
		catch: (cause) => new PersistenceError({ message: 'Could not load monitor settings', cause })
	});
}

export function saveSettings(
	storage: Storage,
	settings: MonitorSettings
): Effect.Effect<void, PersistenceError> {
	return Effect.try({
		try: () => storage.setItem(STORAGE_KEY, JSON.stringify(settings)),
		catch: (cause) => new PersistenceError({ message: 'Could not save monitor settings', cause })
	});
}
