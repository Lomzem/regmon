import { Effect, Either } from 'effect';
import { DEFAULT_OGP_PORT } from '$lib/contracts/device-api';
import { isValidRegisterAddress } from '$lib/contracts/register-values';
import {
	DEFAULT_POLL_INTERVAL_MS,
	POLL_INTERVALS,
	type PollIntervalMs,
	type TransportMode
} from '$lib/features/device-session';
import type { PersistedRegisterMap } from '$lib/features/register-map';

export const SETTINGS_STORAGE_KEY = 'regmon.settings.v3';
export const LEGACY_V2_SETTINGS_KEY = 'regmon.settings.v2';
export const RDL_STORAGE_KEY = 'regmon.rdl.v2';
export const LEGACY_STORAGE_KEY = 'regmon.monitor.v1';
export const DEFAULT_PREFERENCES_DEBOUNCE_MS = 200;

const DEFAULT_PORT_STRING = String(DEFAULT_OGP_PORT);
const DEFAULT_SLOT_STRING = '1';

export interface MonitorSettings {
	readonly transportMode?: TransportMode;
	readonly intervalMs: PollIntervalMs;
	readonly host: string;
	readonly port: string;
	readonly slot: string;
	readonly watches: readonly number[];
}

export interface LoadedPreferences {
	readonly settings: MonitorSettings;
	readonly rdl: PersistedRegisterMap | null;
}

export interface PreferencesWriter {
	saveSettings(settings: MonitorSettings): void;
	saveSettingsNow(settings: MonitorSettings): void;
	flushSettings(): void;
	saveRdl(rdl: PersistedRegisterMap | null): void;
	dispose(): void;
}

const DEFAULT_SETTINGS: MonitorSettings = {
	intervalMs: DEFAULT_POLL_INTERVAL_MS,
	host: '',
	port: DEFAULT_PORT_STRING,
	slot: DEFAULT_SLOT_STRING,
	watches: []
};

function defaultStorage(): Storage | null {
	if (typeof window === 'undefined') return null;
	const result = Effect.runSync(Effect.either(Effect.try(() => window.localStorage)));
	return Either.isRight(result) ? result.right : null;
}

function readStorageItem(storage: Storage, key: string): string | null {
	const result = Effect.runSync(Effect.either(Effect.try(() => storage.getItem(key))));
	return Either.isRight(result) ? result.right : null;
}

function writeStorageItem(storage: Storage, key: string, value: string): boolean {
	const result = Effect.runSync(Effect.either(Effect.try(() => storage.setItem(key, value))));
	return Either.isRight(result);
}

function removeStorageItem(storage: Storage, key: string): void {
	void Effect.runSync(Effect.either(Effect.try(() => storage.removeItem(key))));
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
	if (raw === null || raw.length === 0) return null;
	const parsed = Effect.runSync(Effect.either(Effect.try(() => JSON.parse(raw) as unknown)));
	if (Either.isLeft(parsed)) return null;
	const value = parsed.right;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function parseMode(value: unknown): TransportMode | undefined {
	if (value === 'network' || value === 'serial') return value;
	if (value === 'bridge') return 'network';
	return undefined;
}

function parseInterval(value: unknown): PollIntervalMs {
	if (typeof value !== 'number') return DEFAULT_POLL_INTERVAL_MS;
	for (const allowed of POLL_INTERVALS) {
		if (value === allowed) return allowed;
	}
	return DEFAULT_POLL_INTERVAL_MS;
}

function parseStringField(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function parseIntOrStringField(value: unknown, fallback: string): string {
	if (typeof value === 'number' && Number.isInteger(value)) {
		return String(value);
	}
	const trimmed = parseStringField(value);
	return trimmed.length > 0 ? trimmed : fallback;
}

function parseAddressList(value: unknown): readonly number[] {
	if (!Array.isArray(value)) return [];
	const unique = new Set<number>();
	for (const entry of value) {
		if (typeof entry === 'number' && isValidRegisterAddress(entry)) {
			unique.add(entry);
		}
	}
	return Array.from(unique).sort((left, right) => left - right);
}

function decodeSettings(record: Record<string, unknown>): MonitorSettings {
	const transportMode = parseMode(record.transportMode ?? record.mode);
	return {
		...(transportMode ? { transportMode } : {}),
		intervalMs: parseInterval(record.intervalMs),
		host: parseStringField(record.host ?? record.bridgeHost),
		port: parseIntOrStringField(record.port, DEFAULT_PORT_STRING),
		slot: parseIntOrStringField(record.slot ?? record.bridgeSlot, DEFAULT_SLOT_STRING),
		watches: parseAddressList(record.watches ?? record.watchedAddresses ?? record.watchlist)
	};
}

function decodeRdl(record: Record<string, unknown>): PersistedRegisterMap | null {
	const source = typeof record.source === 'string' ? record.source : '';
	const fileName = typeof record.fileName === 'string' ? record.fileName.trim() : '';
	if (source.trim().length === 0 || fileName.length === 0) return null;
	return { source, fileName };
}

function decodeLegacyV1(record: Record<string, unknown>): LoadedPreferences {
	const settings = decodeSettings(record);
	const rdlSource = typeof record.rdlSource === 'string' ? record.rdlSource : '';
	const rdlFileName = typeof record.rdlFileName === 'string' ? record.rdlFileName.trim() : '';
	const rdl =
		rdlSource.trim().length > 0 && rdlFileName.length > 0
			? { source: rdlSource, fileName: rdlFileName }
			: null;
	return { settings, rdl };
}

function serializeSettings(settings: MonitorSettings): string {
	return JSON.stringify({
		...(settings.transportMode ? { transportMode: settings.transportMode } : {}),
		intervalMs: settings.intervalMs,
		host: settings.host,
		port: settings.port.trim() || DEFAULT_PORT_STRING,
		slot: settings.slot.trim() || DEFAULT_SLOT_STRING,
		watches: settings.watches
	});
}

function migrateLegacyV1Storage(storage: Storage, rawLegacy: string): LoadedPreferences {
	const legacyRecord = parseJsonRecord(rawLegacy);
	if (!legacyRecord) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
		return { settings: DEFAULT_SETTINGS, rdl: null };
	}
	const migrated = decodeLegacyV1(legacyRecord);
	const wroteSettings = writeStorageItem(
		storage,
		SETTINGS_STORAGE_KEY,
		serializeSettings(migrated.settings)
	);
	const wroteRdl = migrated.rdl
		? writeStorageItem(storage, RDL_STORAGE_KEY, JSON.stringify(migrated.rdl))
		: true;
	if (wroteSettings && wroteRdl) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
		return migrated;
	}
	if (wroteSettings) removeStorageItem(storage, SETTINGS_STORAGE_KEY);
	if (migrated.rdl && wroteRdl) removeStorageItem(storage, RDL_STORAGE_KEY);
	return migrated;
}

function migrateLegacyV2Settings(storage: Storage, rawV2: string): MonitorSettings {
	const v2Record = parseJsonRecord(rawV2);
	if (!v2Record) {
		removeStorageItem(storage, LEGACY_V2_SETTINGS_KEY);
		return DEFAULT_SETTINGS;
	}
	const settings = decodeSettings(v2Record);
	if (writeStorageItem(storage, SETTINGS_STORAGE_KEY, serializeSettings(settings))) {
		removeStorageItem(storage, LEGACY_V2_SETTINGS_KEY);
	}
	return settings;
}

function recoverLegacyRdl(storage: Storage, rawLegacy: string): PersistedRegisterMap | null {
	const legacyRecord = parseJsonRecord(rawLegacy);
	const legacyRdl = legacyRecord ? decodeLegacyV1(legacyRecord).rdl : null;
	if (!legacyRdl) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
		return null;
	}
	if (writeStorageItem(storage, RDL_STORAGE_KEY, JSON.stringify(legacyRdl))) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
	}
	return legacyRdl;
}

function resolveSettings(
	storage: Storage,
	rawV3: string | null,
	rawV2: string | null
): MonitorSettings {
	if (rawV3 !== null) {
		if (rawV2 !== null) removeStorageItem(storage, LEGACY_V2_SETTINGS_KEY);
		const record = parseJsonRecord(rawV3);
		return record ? decodeSettings(record) : DEFAULT_SETTINGS;
	}
	if (rawV2 !== null) {
		return migrateLegacyV2Settings(storage, rawV2);
	}
	return DEFAULT_SETTINGS;
}

export function loadMonitorPreferences(storageArg?: Storage | null): LoadedPreferences {
	const storage = storageArg === undefined ? defaultStorage() : storageArg;
	if (!storage) return { settings: DEFAULT_SETTINGS, rdl: null };

	const rawV3 = readStorageItem(storage, SETTINGS_STORAGE_KEY);
	const rawV2 = readStorageItem(storage, LEGACY_V2_SETTINGS_KEY);
	const rawRdl = readStorageItem(storage, RDL_STORAGE_KEY);
	const rawLegacy = readStorageItem(storage, LEGACY_STORAGE_KEY);

	if (rawV3 === null && rawV2 === null && rawRdl === null && rawLegacy !== null) {
		return migrateLegacyV1Storage(storage, rawLegacy);
	}

	const settings = resolveSettings(storage, rawV3, rawV2);
	const rdlRecord = parseJsonRecord(rawRdl);
	let rdl = rdlRecord ? decodeRdl(rdlRecord) : null;

	if (rawLegacy !== null) {
		if (rawRdl === null) {
			rdl = recoverLegacyRdl(storage, rawLegacy);
		} else {
			removeStorageItem(storage, LEGACY_STORAGE_KEY);
		}
	}

	return { settings, rdl };
}

export function createPreferencesWriter(
	storageArg?: Storage | null,
	debounceMs = DEFAULT_PREFERENCES_DEBOUNCE_MS
): PreferencesWriter {
	const storage = storageArg === undefined ? defaultStorage() : storageArg;
	let pendingSettings: MonitorSettings | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function clearTimer(): void {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	function writePending(): void {
		if (!storage || pendingSettings === null) return;
		const next = pendingSettings;
		pendingSettings = null;
		writeStorageItem(storage, SETTINGS_STORAGE_KEY, serializeSettings(next));
	}

	function saveSettings(settings: MonitorSettings): void {
		if (!storage) return;
		pendingSettings = settings;
		clearTimer();
		timer = setTimeout(() => {
			timer = undefined;
			writePending();
		}, debounceMs);
	}

	function saveSettingsNow(settings: MonitorSettings): void {
		if (!storage) return;
		clearTimer();
		pendingSettings = settings;
		writePending();
	}

	function flushSettings(): void {
		clearTimer();
		writePending();
	}

	function saveRdl(rdl: PersistedRegisterMap | null): void {
		if (!storage) return;
		if (rdl === null) {
			removeStorageItem(storage, RDL_STORAGE_KEY);
			return;
		}
		writeStorageItem(storage, RDL_STORAGE_KEY, JSON.stringify(rdl));
	}

	function dispose(): void {
		flushSettings();
	}

	return {
		saveSettings,
		saveSettingsNow,
		flushSettings,
		saveRdl,
		dispose
	};
}
