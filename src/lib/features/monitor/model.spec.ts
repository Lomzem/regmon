import { describe, expect, it } from 'vitest';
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

	it('controls LogStore visibility from activeTab and keeps search inspection separate from watchlist', () => {
		const storage = new MemoryStorage();
		const model = createMonitorModel({ storage, serial: null });

		model.session.log.append('00: 01 02\n');
		expect(model.session.log.lineCount).toBe(0);

		model.setActiveTab('log');
		expect(model.activeTab).toBe('log');
		expect(model.session.log.lineCount).toBe(1);

		model.inspectFromSearch(0x2a);
		expect(model.selectedAddress).toBe(0x2a);
		expect(model.activeTab).toBe('registers');
		expect(model.watchedList).toEqual([]);

		model.session.log.append('10: 03 04\n');
		expect(model.session.log.lineCount).toBe(1);

		model.dispose();
	});
});
