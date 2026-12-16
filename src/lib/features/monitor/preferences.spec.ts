import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	LEGACY_STORAGE_KEY,
	LEGACY_V2_SETTINGS_KEY,
	RDL_STORAGE_KEY,
	SETTINGS_STORAGE_KEY,
	createPreferencesWriter,
	loadMonitorPreferences
} from './preferences';

class MemoryStorage implements Storage {
	private readonly store = new Map<string, string>();
	readonly writes: Array<{ readonly key: string; readonly bytes: number }> = [];

	get length(): number {
		return this.store.size;
	}

	clear(): void {
		this.store.clear();
	}

	getItem(key: string): string | null {
		return this.store.get(key) ?? null;
	}

	key(index: number): string | null {
		return Array.from(this.store.keys())[index] ?? null;
	}

	removeItem(key: string): void {
		this.store.delete(key);
	}

	setItem(key: string, value: string): void {
		this.store.set(key, value);
		this.writes.push({ key, bytes: value.length });
	}
}

afterEach(() => {
	vi.useRealTimers();
});

describe('monitor preferences', () => {
	it('stores v3 settings and RDL under separate keys without cross-serialization', () => {
		const storage = new MemoryStorage();
		const writer = createPreferencesWriter(storage, 100);
		const bigRdl = 'addrmap board { reg { field {} A[0:0]; } R @ 0x00; };\n'.repeat(600);

		writer.saveRdl({ source: bigRdl, fileName: 'board.rdl' });
		expect(storage.writes).toHaveLength(1);
		expect(storage.writes[0].key).toBe(RDL_STORAGE_KEY);
		expect(storage.writes[0].bytes).toBeGreaterThan(30_000);

		storage.writes.length = 0;
		writer.saveSettingsNow({
			transportMode: 'network',
			intervalMs: 250,
			host: '10.0.0.9',
			port: '5253',
			slot: '6',
			watches: [0, 15]
		});

		expect(storage.writes).toHaveLength(1);
		expect(storage.writes[0].key).toBe(SETTINGS_STORAGE_KEY);
		expect(storage.writes[0].bytes).toBeLessThan(256);

		const loaded = loadMonitorPreferences(storage);
		expect(loaded.settings.host).toBe('10.0.0.9');
		expect(loaded.settings.port).toBe('5253');
		expect(loaded.settings.slot).toBe('6');
		expect(loaded.settings.watches).toEqual([0, 15]);
		expect(loaded.rdl).toEqual({ source: bigRdl, fileName: 'board.rdl' });
	});

	it('migrates legacy v2 settings to v3 and drops legacy websocket URLs', () => {
		const storage = new MemoryStorage();
		const legacyWsKey = `${'bridge'}WsUrl`;
		storage.setItem(
			LEGACY_V2_SETTINGS_KEY,
			JSON.stringify({
				mode: 'bridge',
				intervalMs: 100,
				bridgeHost: '10.0.0.8',
				bridgeSlot: '5',
				[legacyWsKey]: 'ws://127.0.0.1:8765',
				watchedAddresses: [9, 2, 9]
			})
		);

		const loaded = loadMonitorPreferences(storage);
		expect(loaded.settings).toEqual({
			transportMode: 'network',
			intervalMs: 100,
			host: '10.0.0.8',
			port: '5253',
			slot: '5',
			watches: [2, 9]
		});
		expect(storage.getItem(LEGACY_V2_SETTINGS_KEY)).toBeNull();
		const persisted = storage.getItem(SETTINGS_STORAGE_KEY);
		expect(persisted).toContain('10.0.0.8');
		expect(persisted).not.toContain('8765');
	});

	it('migrates legacy regmon.monitor.v1 once and drops legacy websocket tokens', () => {
		const storage = new MemoryStorage();
		storage.setItem(
			LEGACY_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'bridge',
				intervalMs: 1000,
				host: 'frame.local',
				slot: 7,
				bridgeUrl: 'ws://127.0.0.1:9001/?token=super-secret-value',
				watchlist: [42, 42, -1, 300, 3],
				rdlSource: 'addrmap a { reg { field {} F[0:0]; } R @ 0x00; };',
				rdlFileName: 'legacy.rdl'
			})
		);

		const loaded = loadMonitorPreferences(storage);

		expect(loaded.settings).toEqual({
			transportMode: 'network',
			intervalMs: 1000,
			host: 'frame.local',
			port: '5253',
			slot: '7',
			watches: [3, 42]
		});
		expect(loaded.rdl).toEqual({
			source: 'addrmap a { reg { field {} F[0:0]; } R @ 0x00; };',
			fileName: 'legacy.rdl'
		});
		expect(storage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
		expect(storage.getItem(SETTINGS_STORAGE_KEY)).not.toContain('super-secret-value');
		expect(storage.getItem(RDL_STORAGE_KEY)).toContain('legacy.rdl');
	});

	it('keeps legacy regmon.monitor.v1 intact when RDL migration hits quota and migrates on reload', () => {
		const backing = new MemoryStorage();
		let failRdlWrites = true;
		const quotaStorage: Storage = {
			get length() {
				return backing.length;
			},
			clear: () => backing.clear(),
			getItem: (key) => backing.getItem(key),
			key: (index) => backing.key(index),
			removeItem: (key) => backing.removeItem(key),
			setItem: (key, value) => {
				if (failRdlWrites && key === RDL_STORAGE_KEY) {
					throw new DOMException('quota exceeded', 'QuotaExceededError');
				}
				backing.setItem(key, value);
			}
		};

		const legacyRdl = 'addrmap board { reg { field {} F[0:0]; } R @ 0x00; };';
		backing.setItem(
			LEGACY_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'bridge',
				intervalMs: 250,
				host: 'frame.local',
				slot: 4,
				rdlSource: legacyRdl,
				rdlFileName: 'quota.rdl'
			})
		);

		const firstLoad = loadMonitorPreferences(quotaStorage);
		expect(firstLoad.settings.host).toBe('frame.local');
		expect(firstLoad.rdl).toEqual({ source: legacyRdl, fileName: 'quota.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();
		expect(backing.getItem(SETTINGS_STORAGE_KEY)).toBeNull();
		expect(backing.getItem(RDL_STORAGE_KEY)).toBeNull();

		const stillFullReload = loadMonitorPreferences(quotaStorage);
		expect(stillFullReload.rdl).toEqual({ source: legacyRdl, fileName: 'quota.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();

		failRdlWrites = false;
		const recoveredReload = loadMonitorPreferences(quotaStorage);
		expect(recoveredReload.settings.host).toBe('frame.local');
		expect(recoveredReload.rdl).toEqual({ source: legacyRdl, fileName: 'quota.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).toBeNull();
		expect(backing.getItem(SETTINGS_STORAGE_KEY)).toContain('frame.local');
		expect(backing.getItem(RDL_STORAGE_KEY)).toContain('quota.rdl');
	});

	it('preserves unmigrated legacy RDL when settings are saved before RDL migration succeeds', () => {
		const backing = new MemoryStorage();
		let failRdlWrites = true;
		const quotaStorage: Storage = {
			get length() {
				return backing.length;
			},
			clear: () => backing.clear(),
			getItem: (key) => backing.getItem(key),
			key: (index) => backing.key(index),
			removeItem: (key) => backing.removeItem(key),
			setItem: (key, value) => {
				if (failRdlWrites && key === RDL_STORAGE_KEY) {
					throw new DOMException('quota exceeded', 'QuotaExceededError');
				}
				backing.setItem(key, value);
			}
		};

		const legacyRdl = 'addrmap board { reg { field {} F[0:0]; } R @ 0x00; };';
		backing.setItem(
			LEGACY_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'bridge',
				intervalMs: 250,
				host: 'frame.local',
				slot: 4,
				rdlSource: legacyRdl,
				rdlFileName: 'preserved.rdl'
			})
		);

		const firstLoad = loadMonitorPreferences(quotaStorage);
		expect(firstLoad.rdl).toEqual({ source: legacyRdl, fileName: 'preserved.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();

		const writer = createPreferencesWriter(quotaStorage, 50);
		writer.saveSettingsNow({ ...firstLoad.settings, host: 'updated.local' });
		expect(backing.getItem(SETTINGS_STORAGE_KEY)).toContain('updated.local');
		expect(backing.getItem(RDL_STORAGE_KEY)).toBeNull();

		const reloadWhileFull = loadMonitorPreferences(quotaStorage);
		expect(reloadWhileFull.settings.host).toBe('updated.local');
		expect(reloadWhileFull.rdl).toEqual({ source: legacyRdl, fileName: 'preserved.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();

		failRdlWrites = false;
		const reloadAfterSpace = loadMonitorPreferences(quotaStorage);
		expect(reloadAfterSpace.settings.host).toBe('updated.local');
		expect(reloadAfterSpace.rdl).toEqual({ source: legacyRdl, fileName: 'preserved.rdl' });
		expect(backing.getItem(LEGACY_STORAGE_KEY)).toBeNull();
		expect(backing.getItem(RDL_STORAGE_KEY)).toContain('preserved.rdl');
	});

	it('debounces settings bursts and flushes on demand', () => {
		vi.useFakeTimers();
		const storage = new MemoryStorage();
		const writer = createPreferencesWriter(storage, 150);

		for (let step = 0; step < 10; step += 1) {
			writer.saveSettings({
				transportMode: 'network',
				intervalMs: 250,
				host: `frame-${step}.local`,
				port: '5253',
				slot: '3',
				watches: [step]
			});
		}

		expect(storage.writes).toHaveLength(0);
		writer.flushSettings();
		expect(storage.writes).toHaveLength(1);
		expect(storage.getItem(SETTINGS_STORAGE_KEY)).toContain('frame-9.local');

		writer.saveSettings({
			transportMode: 'network',
			intervalMs: 100,
			host: 'final.local',
			port: '6000',
			slot: '4',
			watches: []
		});
		vi.advanceTimersByTime(150);
		expect(storage.writes).toHaveLength(2);
		expect(storage.getItem(SETTINGS_STORAGE_KEY)).toContain('final.local');
	});

	it('recovers cleanly from corrupt JSON and throwing storage', () => {
		const corrupt = new MemoryStorage();
		corrupt.setItem(SETTINGS_STORAGE_KEY, '{bad-json');
		corrupt.setItem(RDL_STORAGE_KEY, 'not-an-object');

		const loaded = loadMonitorPreferences(corrupt);
		expect(loaded.settings.port).toBe('5253');
		expect(loaded.settings.slot).toBe('1');
		expect(loaded.rdl).toBeNull();

		const throwingStorage = {
			length: 0,
			clear: () => undefined,
			key: () => null,
			getItem: () => {
				throw new Error('denied');
			},
			setItem: () => {
				throw new Error('quota');
			},
			removeItem: () => {
				throw new Error('denied');
			}
		} satisfies Storage;

		const safe = loadMonitorPreferences(throwingStorage);
		expect(safe.settings.transportMode).toBe('network');
		expect(safe.rdl).toBeNull();
		const writer = createPreferencesWriter(throwingStorage, 10);
		expect(() => writer.saveSettingsNow(safe.settings)).not.toThrow();
		expect(() => writer.saveRdl(null)).not.toThrow();
	});

	it('defaults transportMode to network on empty storage and legacy migrations without an explicit mode', () => {
		expect(loadMonitorPreferences(null).settings.transportMode).toBe('network');
		expect(loadMonitorPreferences(new MemoryStorage()).settings.transportMode).toBe('network');

		const legacyV2 = new MemoryStorage();
		legacyV2.setItem(
			LEGACY_V2_SETTINGS_KEY,
			JSON.stringify({ intervalMs: 250, host: '10.0.0.4', slot: '2' })
		);
		expect(loadMonitorPreferences(legacyV2).settings.transportMode).toBe('network');

		const legacyV1 = new MemoryStorage();
		legacyV1.setItem(
			LEGACY_STORAGE_KEY,
			JSON.stringify({ intervalMs: 250, host: '10.0.0.4', slot: 2 })
		);
		expect(loadMonitorPreferences(legacyV1).settings.transportMode).toBe('network');
	});
});
