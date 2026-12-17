import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard, formatCopyLabel } from './clipboard';
import { createMonitorModel, parseAddressQueryParam } from './model.svelte';
import { RDL_STORAGE_KEY, SETTINGS_STORAGE_KEY } from './preferences';

class MemoryStorage implements Storage {
	private readonly store = new Map<string, string>();
	readonly writes: string[] = [];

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
		this.writes.push(key);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('createMonitorModel', () => {
	it('clamps selection, treats unchanged selection as no-op, and toggles watched addresses', () => {
		const storage = new MemoryStorage();
		const model = createMonitorModel({ storage, serial: null, debounceMs: 0 });
		model.initBrowser();

		model.selectAddress(0x10);
		model.setHighlightedField(2);
		model.selectAddress(0x10);
		expect(model.selectedAddress).toBe(0x10);
		expect(model.highlightedFieldIndex).toBe(2);

		model.selectAddress(999);
		expect(model.selectedAddress).toBe(0xff);
		expect(model.highlightedFieldIndex).toBeNull();

		model.selectAddress(-5);
		expect(model.selectedAddress).toBe(0);

		expect(model.isWatched(0x0a)).toBe(false);
		model.toggleWatch(0x0a);
		model.toggleWatch(0x02);
		expect(model.isWatched(0x0a)).toBe(true);
		expect(model.watchedList).toEqual([0x02, 0x0a]);

		model.toggleWatch(0x0a);
		expect(model.isWatched(0x0a)).toBe(false);
		expect(model.watchedList).toEqual([0x02]);

		model.dispose();
		model.dispose();
		expect(storage.writes).toContain(SETTINGS_STORAGE_KEY);
		expect(storage.writes).not.toContain(RDL_STORAGE_KEY);
	});

	it('controls LogStore visibility and rawLogEnabled from activeTab and logMode', () => {
		const storage = new MemoryStorage();
		const model = createMonitorModel({ storage, serial: null });

		model.session.log.append('00: 01 02\n');
		expect(model.logMode).toBe('events');
		expect(model.session.log.lineCount).toBe(0);
		expect(model.session.rawLogEnabled).toBe(false);

		model.setActiveTab('log');
		expect(model.activeTab).toBe('log');
		expect(model.session.log.lineCount).toBe(0);
		expect(model.session.rawLogEnabled).toBe(false);

		model.setLogMode('raw');
		expect(model.logMode).toBe('raw');
		expect(model.session.log.lineCount).toBe(1);
		expect(model.session.rawLogEnabled).toBe(true);

		model.inspectFromSearch(0x2a);
		expect(model.selectedAddress).toBe(0x2a);
		expect(model.activeTab).toBe('registers');
		expect(model.session.rawLogEnabled).toBe(false);
		expect(model.watchedList).toEqual([]);

		model.session.log.append('10: 03 04\n');
		expect(model.session.log.lineCount).toBe(1);

		model.dispose();
	});

	it('parses ?addr= on initBrowser and syncs ?addr= via history.replaceState preserving query params', () => {
		const replaceCalls: string[] = [];
		const mockLocation = {
			pathname: '/',
			search: '?host=10.0.0.1&slot=1&addr=0x2A',
			hash: ''
		};
		vi.stubGlobal('window', {
			location: mockLocation,
			history: {
				state: null,
				replaceState: (_state: unknown, _unused: string, url: string) => {
					replaceCalls.push(url);
					const qIndex = url.indexOf('?');
					mockLocation.search = qIndex >= 0 ? url.slice(qIndex) : '';
				}
			}
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise(() => undefined))
		);

		expect(parseAddressQueryParam('0x2A')).toBe(0x2a);
		expect(parseAddressQueryParam('42')).toBe(42);
		expect(parseAddressQueryParam('0x100')).toBeNull();
		expect(parseAddressQueryParam('bad')).toBeNull();

		const model = createMonitorModel({ storage: new MemoryStorage(), serial: null });
		model.initBrowser();
		expect(model.selectedAddress).toBe(0x2a);

		model.selectAddress(0x14);
		expect(replaceCalls.at(-1)).toBe('/?host=10.0.0.1&slot=1&addr=0x14');
		model.dispose();
	});

	it('stages, auto-clears, toggles bits, masks sw=r bits, and commits against latest volatile status bits', async () => {
		let snapshotBytes = new Uint8Array(256);
		snapshotBytes[0x05] = 0x10;
		const writeBodies: Array<{ readonly address: number; readonly value: number }> = [];
		let nextReported = 0x31;

		vi.stubGlobal(
			'fetch',
			vi.fn((input: string | URL | Request, init?: RequestInit) => {
				const url =
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
				if (url.includes('/api/health')) {
					return Promise.resolve(
						new Response(JSON.stringify({ ok: true, writable: true }), {
							status: 200,
							headers: { 'Content-Type': 'application/json' }
						})
					);
				}
				if (url.includes('/api/snapshot')) {
					return Promise.resolve(
						new Response(new Uint8Array(snapshotBytes), {
							status: 200,
							headers: {
								'Content-Type': 'application/octet-stream',
								'x-regmon-seq': '1',
								'x-regmon-captured-at': '1000'
							}
						})
					);
				}
				if (url.includes('/api/write')) {
					const rawBody = typeof init?.body === 'string' ? init.body : '{}';
					const parsed = JSON.parse(rawBody) as {
						readonly address: number;
						readonly value: number;
					};
					writeBodies.push({ address: parsed.address, value: parsed.value });
					return Promise.resolve(
						new Response(
							JSON.stringify({
								address: parsed.address,
								requested: parsed.value,
								reported: nextReported,
								seq: 2,
								at: 2000,
								raw: 'ok\n'
							}),
							{ status: 200, headers: { 'Content-Type': 'application/json' } }
						)
					);
				}
				return Promise.resolve(new Response('{}', { status: 404 }));
			})
		);

		const model = createMonitorModel({ storage: new MemoryStorage(), serial: null });
		model.session.setHost('10.0.0.5');
		model.session.refresh();
		await vi.waitFor(() => expect(model.session.frame.hasData).toBe(true));
		model.selectAddress(0x05);

		model.setDraft(0x11);
		expect(model.draft).toBe(0x11);

		model.setDraft(0x10);
		expect(model.draft).toBeNull();

		model.toggleDraftBit(0);
		expect(model.draft).toBe(0x11);

		model.toggleDraftBit(0);
		expect(model.draft).toBeNull();

		model.stageHistoryValue(0x22);
		expect(model.draft).toBe(0x22);

		model.selectAddress(0x06);
		expect(model.draft).toBeNull();

		// Partly read-only register: STATUS[7:4] sw=r, CTRL[3:0] sw=rw
		model.registerMap.loadSource(
			`addrmap mixed {
				reg {
					field { sw = r; } STATUS[7:4];
					field { sw = rw; } CTRL[3:0];
				} MIXED @ 0x05;
			};`,
			'mixed.rdl'
		);
		model.selectAddress(0x05);

		// Toggle bit 0 while STATUS=0x10 -> draft=0x11
		model.toggleDraftBit(0);
		expect(model.draft).toBe(0x11);

		// Live STATUS flips 0x10 -> 0x20 before user commits
		snapshotBytes = new Uint8Array(256);
		snapshotBytes[0x05] = 0x20;
		model.session.frame.commit(snapshotBytes, 1500);

		// commitDraft() masks against live STATUS (sends 0x21, NOT 0x11) with editMask=0x01;
		// even if hardware flips STATUS again (0x31), outcome is OK, not mismatch!
		nextReported = 0x31;
		const outcome = await model.commitDraft();
		expect(writeBodies).toEqual([{ address: 0x05, value: 0x21 }]);
		expect(outcome).toMatchObject({
			status: 'ok',
			address: 0x05,
			requested: 0x21,
			reported: 0x31
		});
		expect(model.draft).toBeNull();

		// Typing 0x01 into Hex editor when live value is 0x30 preserves sw=r bits -> 0x31
		snapshotBytes[0x05] = 0x30;
		model.session.frame.commit(snapshotBytes, 2500);
		model.setDraft(0x01);
		expect(model.draft).toBe(0x31);

		// Session reset (disconnect) genuinely clears draft even while loadedTarget stays writable
		await model.session.disconnect();
		expect(model.session.canWriteNetworkTarget).toBe(true);
		expect(model.draft).toBeNull();

		// Replacing RDL with sw=r register genuinely clears draft (stays cleared after clear())
		model.setDraft(0x32);
		expect(model.draft).toBe(0x32);
		model.registerMap.loadSource(
			`addrmap locked {
				reg {
					sw = r;
					field { sw = r; } ALL[7:0];
				} LOCKED @ 0x05;
			};`,
			'locked.rdl'
		);
		expect(model.draft).toBeNull();
		model.registerMap.clear();
		expect(model.draft).toBeNull();

		model.dispose();
	});

	it('defers storage and RDL hydration until initBrowser()', () => {
		const storage = new MemoryStorage();
		storage.setItem(
			SETTINGS_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'network',
				intervalMs: 1000,
				host: '10.0.0.5',
				port: '5259',
				slot: '7',
				watches: [0x01, 0x05]
			})
		);
		storage.setItem(
			RDL_STORAGE_KEY,
			JSON.stringify({
				fileName: 'board.rdl',
				source: 'addrmap b { reg { field {} A[0:0]; } R @ 0x01; };'
			})
		);

		const model = createMonitorModel({ storage, serial: null });
		expect(model.session.host).toBe('');
		expect(model.session.port).toBe('5253');
		expect(model.session.slot).toBe('1');
		expect(model.watchedList).toEqual([]);
		expect(model.registerMap.fileName).toBeNull();

		model.initBrowser();
		expect(model.session.host).toBe('10.0.0.5');
		expect(model.session.port).toBe('5259');
		expect(model.session.slot).toBe('7');
		expect(model.session.intervalMs).toBe(1000);
		expect(model.watchedList).toEqual([0x01, 0x05]);
		expect(model.registerMap.fileName).toBe('board.rdl');

		model.dispose();
	});
});

describe('clipboard helper', () => {
	it('formats compact copy labels and falls back to execCommand when navigator.clipboard is unavailable', async () => {
		expect(formatCopyLabel('idle')).toBe('Copy');
		expect(formatCopyLabel('copied')).toBe('Copied');
		expect(formatCopyLabel('failed')).toBe('Failed');

		let appended = false;
		let removed = false;
		let selectedText = '';
		const fakeTextarea = {
			value: '',
			style: {} as Record<string, string>,
			setAttribute: () => undefined,
			select: () => {
				selectedText = fakeTextarea.value;
			},
			setSelectionRange: () => undefined,
			remove: () => {
				removed = true;
			}
		};

		vi.stubGlobal('navigator', {});
		vi.stubGlobal('document', {
			activeElement: null,
			body: {
				appendChild: () => {
					appended = true;
				}
			},
			createElement: () => fakeTextarea,
			execCommand: (cmd: string) => cmd === 'copy'
		});

		const ok = await copyToClipboard('0x2E');
		expect(ok).toBe(true);
		expect(appended).toBe(true);
		expect(removed).toBe(true);
		expect(selectedText).toBe('0x2E');
	});
});
