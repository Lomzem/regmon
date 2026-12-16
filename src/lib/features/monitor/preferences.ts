import { Effect, Either } from 'effect';
import { isValidRegisterAddress } from '$lib/contracts/register-values';
import {
	DEFAULT_BRIDGE_WS_URL,
	DEFAULT_POLL_INTERVAL_MS,
	POLL_INTERVALS,
	normalizeBridgeWsUrl,
	type PollIntervalMs,
	type TransportMode
} from '$lib/features/device-session';
import type { PersistedRegisterMap } from '$lib/features/register-map';

export const SETTINGS_STORAGE_KEY = 'regmon.settings.v2';
export const RDL_STORAGE_KEY = 'regmon.rdl.v2';
export const LEGACY_STORAGE_KEY = 'regmon.monitor.v1';
export const DEFAULT_PREFERENCES_DEBOUNCE_MS = 200;

export interface MonitorSettings {
	readonly mode?: TransportMode;
	readonly intervalMs: PollIntervalMs;
	readonly bridgeHost: string;
	readonly bridgeSlot: string;
	readonly bridgeWsUrl: string;
	readonly watchedAddresses: readonly number[];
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
	bridgeHost: '',
	bridgeSlot: '',
	bridgeWsUrl: DEFAULT_BRIDGE_WS_URL,
	watchedAddresses: []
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
	return value === 'serial' || value === 'bridge' ? value : undefined;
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

function parseWsUrl(value: unknown): string {
	if (typeof value !== 'string') return DEFAULT_BRIDGE_WS_URL;
	return normalizeBridgeWsUrl(value) ?? DEFAULT_BRIDGE_WS_URL;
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
	const mode = parseMode(record.mode);
	const settings: MonitorSettings = {
		...(mode ? { mode } : {}),
		intervalMs: parseInterval(record.intervalMs),
		bridgeHost: parseStringField(record.bridgeHost),
		bridgeSlot: parseStringField(record.bridgeSlot),
		bridgeWsUrl: parseWsUrl(record.bridgeWsUrl),
		watchedAddresses: parseAddressList(record.watchedAddresses)
	};
	return settings;
}

function decodeRdl(record: Record<string, unknown>): PersistedRegisterMap | null {
	const source = typeof record.source === 'string' ? record.source : '';
	const fileName = typeof record.fileName === 'string' ? record.fileName.trim() : '';
	if (source.trim().length === 0 || fileName.length === 0) return null;
	return { source, fileName };
}

function decodeLegacy(record: Record<string, unknown>): LoadedPreferences {
	const mode = parseMode(record.transportMode ?? record.mode);
	const slotRaw = record.bridgeSlot ?? record.slot;
	const bridgeSlot =
		typeof slotRaw === 'number' && Number.isInteger(slotRaw)
			? String(slotRaw)
			: parseStringField(slotRaw);
	const settings: MonitorSettings = {
		...(mode ? { mode } : {}),
		intervalMs: parseInterval(record.intervalMs),
		bridgeHost: parseStringField(record.bridgeHost ?? record.host),
		bridgeSlot,
		bridgeWsUrl: parseWsUrl(record.bridgeUrl ?? record.bridgeWsUrl),
		watchedAddresses: parseAddressList(record.watchlist ?? record.watchedAddresses)
	};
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
		...(settings.mode ? { mode: settings.mode } : {}),
		intervalMs: settings.intervalMs,
		bridgeHost: settings.bridgeHost,
		bridgeSlot: settings.bridgeSlot,
		bridgeWsUrl: normalizeBridgeWsUrl(settings.bridgeWsUrl) ?? DEFAULT_BRIDGE_WS_URL,
		watchedAddresses: settings.watchedAddresses
	});
}

function migrateLegacyStorage(storage: Storage, rawLegacy: string): LoadedPreferences {
	const legacyRecord = parseJsonRecord(rawLegacy);
	if (!legacyRecord) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
		return { settings: DEFAULT_SETTINGS, rdl: null };
	}
	const migrated = decodeLegacy(legacyRecord);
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

function recoverLegacyRdl(storage: Storage, rawLegacy: string): PersistedRegisterMap | null {
	const legacyRecord = parseJsonRecord(rawLegacy);
	const legacyRdl = legacyRecord ? decodeLegacy(legacyRecord).rdl : null;
	if (!legacyRdl) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
		return null;
	}
	if (writeStorageItem(storage, RDL_STORAGE_KEY, JSON.stringify(legacyRdl))) {
		removeStorageItem(storage, LEGACY_STORAGE_KEY);
	}
	return legacyRdl;
}

export function loadMonitorPreferences(storageArg?: Storage | null): LoadedPreferences {
	const storage = storageArg === undefined ? defaultStorage() : storageArg;
	if (!storage) return { settings: DEFAULT_SETTINGS, rdl: null };

	const rawSettings = readStorageItem(storage, SETTINGS_STORAGE_KEY);
	const rawRdl = readStorageItem(storage, RDL_STORAGE_KEY);
	const rawLegacy = readStorageItem(storage, LEGACY_STORAGE_KEY);

	if (rawSettings === null && rawRdl === null && rawLegacy !== null) {
		return migrateLegacyStorage(storage, rawLegacy);
	}

	const settingsRecord = parseJsonRecord(rawSettings);
	const rdlRecord = parseJsonRecord(rawRdl);
	let rdl = rdlRecord ? decodeRdl(rdlRecord) : null;

	if (rawLegacy !== null) {
		if (rawRdl === null) {
			rdl = recoverLegacyRdl(storage, rawLegacy);
		} else {
			removeStorageItem(storage, LEGACY_STORAGE_KEY);
		}
	}

	return {
		settings: settingsRecord ? decodeSettings(settingsRecord) : DEFAULT_SETTINGS,
		rdl
	};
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
