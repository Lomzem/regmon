import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_CATALOG, buildRegisterCatalog } from './catalog';
import { decodeRegister } from './decode';
import { createRegisterMap } from './model.svelte';
import { parseRdl } from './parser';
import type { PersistedRegisterMap } from './records';

const DEVICE_RDL = `
enum mode_e {
  OFF = 2'b00;
  ACTIVE = 2'b01;
  BYPASS = 2'b10;
};
addrmap device_map {
  reg {
    desc = "Master clock synthesizer control";
    field { desc = "Output phase lock indicator"; } LOCK[7];
    field { encode = mode_e; desc = "Operating frequency mode"; } MODE[3:2];
    field {} ENABLE[0];
  } CTRL @ 0x2A;

  reg {
    desc = "Analog gain calibration";
    field {} GAIN[5:0];
  } GAIN_CAL @ 0x10;

  reg {
    desc = "Firmware revision byte";
    field {} REV[7:0];
  } FW_REV @ 0xFF;
};
`;

const ALT_RDL = `
addrmap alt_map {
  reg { field {} FLAG[0]; } ALT_STATUS @ 0x05;
};
`;

function buildFixtureCatalog(source = DEVICE_RDL, revision = 1) {
	const parsed = Effect.runSync(parseRdl(source));
	return buildRegisterCatalog(parsed.registers, revision);
}

function createDeferredFile(name: string): {
	readonly file: File;
	resolve(content: string): void;
	reject(error: Error): void;
} {
	let resolveText!: (content: string) => void;
	let rejectText!: (error: Error) => void;
	const textPromise = new Promise<string>((resolve, reject) => {
		resolveText = resolve;
		rejectText = reject;
	});
	const file = {
		name,
		text: () => textPromise
	} as unknown as File;
	return { file, resolve: resolveText, reject: rejectText };
}

describe('EMPTY_CATALOG and buildRegisterCatalog', () => {
	it('provides an empty 256-slot catalog whose default search returns 0x00..0x13', () => {
		expect(EMPTY_CATALOG.revision).toBe(0);
		expect(EMPTY_CATALOG.mappedCount).toBe(0);
		expect(EMPTY_CATALOG.byAddress).toHaveLength(256);
		expect(EMPTY_CATALOG.register(0x00)).toBeNull();
		expect(EMPTY_CATALOG.register(0x2a)).toBeNull();

		const initial = EMPTY_CATALOG.search('');
		expect(initial).toHaveLength(20);
		expect(initial[0]).toEqual({ address: 0x00, name: null, matchedField: null });
		expect(initial[19]).toEqual({ address: 0x13, name: null, matchedField: null });
		expect(EMPTY_CATALOG.search('0x2a')[0]).toEqual({
			address: 0x2a,
			name: null,
			matchedField: null
		});
	});

	it('builds O(1) address lookup, bit owners, and enum lookup maps once per RDL', () => {
		const catalog = buildFixtureCatalog(DEVICE_RDL, 3);

		expect(catalog.revision).toBe(3);
		expect(catalog.mappedCount).toBe(3);
		expect(catalog.register(0x2a)?.name).toBe('CTRL');
		expect(catalog.register(0x00)).toBeNull();
		expect(catalog.register(-1)).toBeNull();
		expect(catalog.register(256)).toBeNull();

		expect(catalog.bitOwnersByAddress[0x2a]).toEqual([2, -1, 1, 1, -1, -1, -1, 0]);
		expect(catalog.bitOwnersByAddress[0x00]).toBeNull();

		const ctrl = catalog.register(0x2a);
		expect(ctrl).not.toBeNull();
		const modeField = ctrl!.fields[1];
		expect(catalog.enumLookupByField.get(modeField)?.get(1)).toBe('ACTIVE');
		expect(catalog.enumLookupByField.get(modeField)?.get(2)).toBe('BYPASS');
	});

	it('ranks exact hex, strict 2-hex-digit, and decimal address hits first without duplicates', () => {
		const catalog = buildFixtureCatalog();

		for (const query of ['0x2a', '0X2A', '2a', '42']) {
			const hits = catalog.search(query);
			expect(hits[0]).toEqual({ address: 0x2a, name: 'CTRL', matchedField: null });
			expect(new Set(hits.map((hit) => hit.address)).size).toBe(hits.length);
		}

		expect(catalog.search('ff')[0]).toEqual({ address: 0xff, name: 'FW_REV', matchedField: null });
		expect(catalog.search('16')[0]).toEqual({
			address: 0x10,
			name: 'GAIN_CAL',
			matchedField: null
		});
		expect(catalog.search('255')[0]).toEqual({ address: 0xff, name: 'FW_REV', matchedField: null });
	});

	it('returns mapped registers on empty query and searches names, fields, and hidden descriptions', () => {
		const catalog = buildFixtureCatalog();

		expect(catalog.search('').map((hit) => hit.address)).toEqual([0x10, 0x2a, 0xff]);
		expect(catalog.search('GAIN_CAL')[0]).toMatchObject({ address: 0x10, name: 'GAIN_CAL' });
		expect(catalog.search('LOCK')[0]).toEqual({
			address: 0x2a,
			name: 'CTRL',
			matchedField: 'LOCK'
		});
		expect(catalog.search('synthesizer')[0]).toMatchObject({ address: 0x2a, name: 'CTRL' });
		expect(catalog.search('phase lock')[0]).toEqual({
			address: 0x2a,
			name: 'CTRL',
			matchedField: 'LOCK'
		});
	});
});

describe('decodeRegister', () => {
	it('renders field definitions and MSB-first bit owners even before any snapshot arrives', () => {
		const catalog = buildFixtureCatalog();
		const decoded = decodeRegister(catalog, 0x2a, null, null);

		expect(decoded).toMatchObject({
			address: 0x2a,
			hexAddress: '0x2A',
			byte: null,
			previousByte: null,
			hex: null,
			dec: null,
			bin: null,
			bits: null,
			changedBits: 0
		});
		expect(decoded.bitOwners).toEqual([
			{ bit: 7, fieldIndex: 0, fieldName: 'LOCK' },
			{ bit: 6, fieldIndex: -1, fieldName: null },
			{ bit: 5, fieldIndex: -1, fieldName: null },
			{ bit: 4, fieldIndex: -1, fieldName: null },
			{ bit: 3, fieldIndex: 1, fieldName: 'MODE' },
			{ bit: 2, fieldIndex: 1, fieldName: 'MODE' },
			{ bit: 1, fieldIndex: -1, fieldName: null },
			{ bit: 0, fieldIndex: 2, fieldName: 'ENABLE' }
		]);
		expect(decoded.fields.map((f) => [f.field.name, f.value, f.enumName, f.changed])).toEqual([
			['LOCK', null, null, false],
			['MODE', null, null, false],
			['ENABLE', null, null, false]
		]);
	});

	it('decodes hex/dec/bin/bits, clips byte, resolves enums, and flags XOR field changes', () => {
		const catalog = buildFixtureCatalog();
		const decoded = decodeRegister(catalog, 0x2a, 0x100 | 0b1000_1001, 0b1000_0100);

		expect(decoded.byte).toBe(0x89);
		expect(decoded.hex).toBe('0x89');
		expect(decoded.dec).toBe(0x89);
		expect(decoded.bin).toBe('10001001');
		expect(decoded.bits).toEqual([true, false, false, false, true, false, false, true]);
		expect(decoded.changedBits).toBe(0x0d);
		expect(decoded.fields).toMatchObject([
			{
				field: { name: 'LOCK' },
				value: 1,
				hexValue: '1',
				enumName: null,
				displayValue: '1',
				previousValue: 1,
				previousHexValue: '1',
				previousEnumName: null,
				previousDisplayValue: '1',
				changed: false
			},
			{
				field: { name: 'MODE' },
				value: 2,
				hexValue: '0x2',
				enumName: 'BYPASS',
				displayValue: 'BYPASS',
				previousValue: 1,
				previousHexValue: '0x1',
				previousEnumName: 'ACTIVE',
				previousDisplayValue: 'ACTIVE',
				changed: true
			},
			{
				field: { name: 'ENABLE' },
				value: 1,
				hexValue: '1',
				enumName: null,
				displayValue: '1',
				previousValue: 0,
				previousHexValue: '0',
				previousEnumName: null,
				previousDisplayValue: '0',
				changed: true
			}
		]);

		const unmappedEnumTransition = decodeRegister(catalog, 0x2a, 0b0000_0100, 0b0000_1100);
		expect(unmappedEnumTransition.fields[1]).toMatchObject({
			value: 1,
			enumName: 'ACTIVE',
			displayValue: 'ACTIVE',
			previousValue: 3,
			previousHexValue: '0x3',
			previousEnumName: null,
			previousDisplayValue: '0x3',
			changed: true
		});

		const multiBitScalarDiff = decodeRegister(catalog, 0x10, 0x1a, 0x05);
		expect(multiBitScalarDiff.fields[0]).toMatchObject({
			field: { name: 'GAIN' },
			value: 0x1a,
			hexValue: '0x1A',
			displayValue: '0x1A',
			previousValue: 0x05,
			previousHexValue: '0x05',
			previousDisplayValue: '0x05',
			changed: true
		});

		const firstSnapshot = decodeRegister(catalog, 0x2a, 0b1000_0100, null);
		expect(firstSnapshot.fields[1]).toMatchObject({
			value: 1,
			displayValue: 'ACTIVE',
			previousValue: null,
			previousHexValue: null,
			previousEnumName: null,
			previousDisplayValue: null,
			changed: false
		});

		const noCurrentByte = decodeRegister(catalog, 0x2a, null, 0b1000_0100);
		expect(noCurrentByte.fields.every((field) => field.displayValue === null)).toBe(true);
		expect(noCurrentByte.fields.every((field) => field.previousDisplayValue === null)).toBe(true);
		expect(noCurrentByte.fields.every((field) => !field.changed)).toBe(true);

		const unmapped = decodeRegister(catalog, 0x01, 0x05, null);
		expect(unmapped.register).toBeNull();
		expect(unmapped.fields).toEqual([]);
		expect(unmapped.hex).toBe('0x05');
		expect(unmapped.changedBits).toBe(0);
		expect(unmapped.bitOwners.every((owner) => owner.fieldIndex === -1)).toBe(true);
	});
});

describe('createRegisterMap', () => {
	it('replaces catalog atomically on valid RDL and silently preserves previous map on invalid RDL', () => {
		const persistedCalls: (PersistedRegisterMap | null)[] = [];
		const model = createRegisterMap({
			onPersist: (value) => persistedCalls.push(value)
		});

		expect(model.loadSource(DEVICE_RDL, 'device.rdl')).toBe(true);
		expect(model.revision).toBe(1);
		expect(model.fileName).toBe('device.rdl');
		expect(model.catalog.mappedCount).toBe(3);
		expect(persistedCalls).toEqual([{ source: DEVICE_RDL, fileName: 'device.rdl' }]);

		const validCatalog = model.catalog;
		expect(model.loadSource('addrmap broken { reg {', 'broken.rdl')).toBe(false);
		expect(model.catalog).toBe(validCatalog);
		expect(model.fileName).toBe('device.rdl');
		expect(model.revision).toBe(1);
		expect(persistedCalls).toHaveLength(1);

		model.clear();
		expect(model.catalog).toBe(EMPTY_CATALOG);
		expect(model.fileName).toBeNull();
		expect(model.revision).toBe(0);
		expect(persistedCalls[1]).toBeNull();
	});

	it('silently restores valid persisted RDL and clears corrupt persisted RDL', () => {
		const onPersist = vi.fn();
		const model = createRegisterMap({ onPersist });

		expect(model.restore({ source: DEVICE_RDL, fileName: 'saved.rdl' })).toBe(true);
		expect(model.fileName).toBe('saved.rdl');
		expect(model.catalog.mappedCount).toBe(3);
		expect(onPersist).not.toHaveBeenCalled();

		expect(model.restore({ source: 'not valid rdl {{{', fileName: 'corrupt.rdl' })).toBe(false);
		expect(model.fileName).toBe('saved.rdl');
		expect(onPersist).toHaveBeenCalledWith(null);
	});

	it('guards async loadFile against out-of-order resolution and failed file reads', async () => {
		const model = createRegisterMap();
		const slow = createDeferredFile('slow.rdl');
		const fast = createDeferredFile('fast.rdl');

		const slowLoad = model.loadFile(slow.file);
		expect(model.pendingFileName).toBe('slow.rdl');

		const fastLoad = model.loadFile(fast.file);
		expect(model.pendingFileName).toBe('fast.rdl');

		fast.resolve(ALT_RDL);
		expect(await fastLoad).toBe(true);
		expect(model.pendingFileName).toBeNull();
		expect(model.fileName).toBe('fast.rdl');
		expect(model.catalog.register(0x05)?.name).toBe('ALT_STATUS');

		slow.resolve(DEVICE_RDL);
		expect(await slowLoad).toBe(false);
		expect(model.fileName).toBe('fast.rdl');
		expect(model.catalog.register(0x2a)).toBeNull();

		const broken = createDeferredFile('unreadable.rdl');
		const brokenLoad = model.loadFile(broken.file);
		expect(model.pendingFileName).toBe('unreadable.rdl');
		broken.reject(new Error('disk read failed'));
		expect(await brokenLoad).toBe(false);
		expect(model.pendingFileName).toBeNull();
		expect(model.fileName).toBe('fast.rdl');
		const cancelled = createDeferredFile('cancelled.rdl');
		const cancelledLoad = model.loadFile(cancelled.file);
		expect(model.pendingFileName).toBe('cancelled.rdl');
		model.clear();
		cancelled.resolve(DEVICE_RDL);
		expect(await cancelledLoad).toBe(false);
		expect(model.catalog).toBe(EMPTY_CATALOG);
		expect(model.fileName).toBeNull();
		expect(model.pendingFileName).toBeNull();
	});
});
