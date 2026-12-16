import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard, formatCopyLabel } from './clipboard';
import { createMonitorModel } from './model.svelte';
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

	it('controls LogStore visibility and rawLogEnabled from activeTab', () => {
		const storage = new MemoryStorage();
		const model = createMonitorModel({ storage, serial: null });

		model.session.log.append('00: 01 02\n');
		expect(model.session.log.lineCount).toBe(0);
		expect(model.session.rawLogEnabled).toBe(false);

		model.setActiveTab('log');
		expect(model.activeTab).toBe('log');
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

	it('defers storage and RDL hydration until initBrowser() when deferBrowserInit is enabled', () => {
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

		const model = createMonitorModel({ storage, serial: null, deferBrowserInit: true });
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
