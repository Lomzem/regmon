import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import { loadSettings, saveSettings, type MonitorSettings } from './persistence';

function memoryStorage(initial: Record<string, string> = {}): Storage {
	const data = new Map<string, string>(Object.entries(initial));
	return {
		get length() {
			return data.size;
		},
		clear() {
			data.clear();
		},
		getItem(key: string) {
			return data.get(key) ?? null;
		},
		key(index: number) {
			return Array.from(data.keys())[index] ?? null;
		},
		removeItem(key: string) {
			data.delete(key);
		},
		setItem(key: string, value: string) {
			data.set(key, value);
		}
	};
}

describe('monitor persistence', () => {
	it('round-trips valid settings and ignores unknown legacy keys', () => {
		const storage = memoryStorage();
		const settings: MonitorSettings = {
			intervalMs: 500,
			watchlist: [0x00, 0x10, 0xff],
			rdlSource: 'addrmap m { reg { field {} F[0]; } R @ 0x10; };',
			rdlFileName: 'chip.rdl',
			transportMode: 'bridge',
			bridgeUrl: 'ws://127.0.0.1:9000'
		};

		Effect.runSync(saveSettings(storage, settings));
		const loaded = Effect.runSync(loadSettings(storage));
		expect(loaded).toEqual(settings);

		const withLegacy = JSON.stringify({ ...settings, filter: '0x10', registerMap: null });
		storage.setItem('regmon.monitor.v1', withLegacy);
		expect(Effect.runSync(loadSettings(storage))).toEqual(settings);
	});

	it('strips bridge token query params and credentials on save and load', () => {
		const storage = memoryStorage();
		const settings: MonitorSettings = {
			intervalMs: 1_000,
			watchlist: [],
			rdlSource: '',
			rdlFileName: '',
			transportMode: 'bridge',
			bridgeUrl: 'ws://user:pass@127.0.0.1:8765/?token=top-secret&mode=debug'
		};

		Effect.runSync(saveSettings(storage, settings));
		const rawSaved = storage.getItem('regmon.monitor.v1') ?? '';
		expect(rawSaved).not.toContain('top-secret');
		expect(rawSaved).not.toContain('user:pass');
		expect(Effect.runSync(loadSettings(storage)).bridgeUrl).toBe('ws://127.0.0.1:8765/?mode=debug');

		storage.setItem(
			'regmon.monitor.v1',
			JSON.stringify({ ...settings, bridgeUrl: 'ws://127.0.0.1:8765?token=legacy-secret' })
		);
		expect(Effect.runSync(loadSettings(storage)).bridgeUrl).toBe('ws://127.0.0.1:8765');
		const scrubbed = storage.getItem('regmon.monitor.v1') ?? '';
		expect(scrubbed).not.toContain('legacy-secret');
		expect(scrubbed).toContain('ws://127.0.0.1:8765');

		const readOnlyStorage = memoryStorage({
			'regmon.monitor.v1': JSON.stringify({
				...settings,
				bridgeUrl: 'ws://127.0.0.1:8765?token=readonly-secret'
			})
		});
		readOnlyStorage.setItem = () => {
			throw new Error('quota exceeded');
		};
		expect(Effect.runSync(loadSettings(readOnlyStorage)).bridgeUrl).toBe('ws://127.0.0.1:8765');
	});

	it('returns an empty partial object when storage has no saved entry', () => {
		const storage = memoryStorage();
		expect(Effect.runSync(loadSettings(storage))).toEqual({});
	});

	it.each([
		['malformed JSON', '{bad'],
		['JSON null', 'null'],
		['primitive number', '42'],
		['primitive string', '"hello"'],
		['primitive boolean', 'true'],
		['array', '[]'],
		['negative watchlist address', JSON.stringify({ watchlist: [-1] })],
		['watchlist address above 0xff', JSON.stringify({ watchlist: [256] })],
		['non-integer watchlist address', JSON.stringify({ watchlist: [1.5] })],
		['duplicate watchlist address', JSON.stringify({ watchlist: [0x10, 0x10] })],
		['non-array watchlist', JSON.stringify({ watchlist: '0x10' })],
		['interval below minimum', JSON.stringify({ intervalMs: 50 })],
		['interval above maximum', JSON.stringify({ intervalMs: 60_001 })],
		['null interval', JSON.stringify({ intervalMs: null })],
		['string interval', JSON.stringify({ intervalMs: '1000' })],
		['non-string rdlSource', JSON.stringify({ rdlSource: 123 })],
		['non-string rdlFileName', JSON.stringify({ rdlFileName: false })],
		['invalid transportMode', JSON.stringify({ transportMode: 'tcp' })],
		['non-string transportMode', JSON.stringify({ transportMode: 1 })],
		['http bridgeUrl', JSON.stringify({ bridgeUrl: 'http://127.0.0.1:8765' })],
		['malformed bridgeUrl', JSON.stringify({ bridgeUrl: 'not-a-url' })],
		['non-string bridgeUrl', JSON.stringify({ bridgeUrl: 8765 })]
	])('rejects invalid stored data: %s', (_label, raw) => {
		const storage = memoryStorage({ 'regmon.monitor.v1': raw });
		const result = Effect.runSync(Effect.either(loadSettings(storage)));

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left._tag).toBe('PersistenceError');
		}
	});

	it('fails with PersistenceError when Storage throws on read or write', () => {
		const failingStorage: Storage = {
			length: 0,
			clear() {
				throw new Error('denied');
			},
			getItem() {
				throw new Error('storage read blocked');
			},
			key() {
				return null;
			},
			removeItem() {
				throw new Error('denied');
			},
			setItem() {
				throw new Error('quota exceeded');
			}
		};

		const loadResult = Effect.runSync(Effect.either(loadSettings(failingStorage)));
		expect(Either.isLeft(loadResult)).toBe(true);
		if (Either.isLeft(loadResult)) expect(loadResult.left._tag).toBe('PersistenceError');

		const saveResult = Effect.runSync(
			Effect.either(
				saveSettings(failingStorage, {
					intervalMs: 1_000,
					watchlist: [],
					rdlSource: '',
					rdlFileName: '',
					transportMode: 'serial',
					bridgeUrl: 'ws://127.0.0.1:8765'
				})
			)
		);
		expect(Either.isLeft(saveResult)).toBe(true);
		if (Either.isLeft(saveResult)) expect(saveResult.left._tag).toBe('PersistenceError');
	});
});
