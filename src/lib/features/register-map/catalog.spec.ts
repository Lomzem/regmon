import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_CATALOG, buildRegisterCatalog } from './catalog';
import { computeWriteEditMask, decodeRegister, maskWritableDraft } from './decode';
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

const RECALL_RDL = `
enum video_fmt_e {
  FMT_AUTO = 0 { name = "Automatic Scan"; };
  FMT_1920X1080P = 1 { name = "Full HD 1080p"; };
  FMT_3840X2160P = 2 { name = "Ultra HD 4K"; };
  FMT_1280X720P = 3 { name = "HD Ready 720p"; };
};
enum frame_rate_e {
  FPS_23_98 = 0;
  FPS_29_97 = 1;
  FPS_59_94 = 2;
  FPS_60_00 = 3;
};
enum diag_mode_e {
  DIAG_OFF = 0;
  EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE = 1;
  STANDARD_BYPASS_MODE = 2;
};
addrmap ux_baseline {
  default regwidth = 8;

  reg {
    name = "Video Format Configuration";
    desc = "Primary output timing and resolution control";
    sw = rw;
    field {
      name = "Preferred Video Format";
      desc = "Output scan geometry selector";
      encode = video_fmt_e;
      sw = rw;
    } VIDEO_FMT[3:0];
    field {
      name = "Frame Rate";
      desc = "Nominal vertical cadence selector";
      encode = frame_rate_e;
      sw = rw;
    } FRAME_RATE[6:4];
    field {
      name = "Output Enable";
      desc = "Master video transmitter gate";
      sw = rw;
    } OUT_EN[7:7];
  } VIDEO_FMT_CFG @ 0x10;

  reg {
    name = "Long Enum Configuration Register With Extended Display Title";
    desc = "Stress register verifying long register names and long enum tokens";
    sw = rw;
    field {
      name = "Diagnostic Calibration Mode Selection";
      desc = "Self-test signal path selector";
      encode = diag_mode_e;
      sw = rw;
    } DIAG_MODE[3:0];
    field {
      name = "Secondary Clock Divider";
      desc = "Auxiliary prescaler ratio";
      sw = rw;
    } AUX_DIV[7:4];
  } LONG_ENUM_CFG @ 0x11;

  reg {
    name = "System Status";
    desc = "Live board telemetry flags";
    sw = r;
    field {
      name = "PLL Lock";
      desc = "Main phase-locked loop status";
      sw = r;
    } PLL_LOCK[0:0];
    field {
      name = "Heartbeat Counter";
      desc = "Rolling telemetry tick counter";
      sw = r;
    } HEARTBEAT[7:1];
  } SYS_STATUS @ 0x20;

  reg {
    name = "Mixed Access Control";
    sw = rw;
    field { sw = w; } STROBE[7];
    field { sw = r; } BUSY[6:5];
    field { sw = rw; } LEVEL[3:0];
  } MIXED_CTRL @ 0x30;

  reg {
    name = "Read Only With Override";
    sw = r;
    field { sw = rw; } CLEAR_ERR[0];
    field {} LATCHED[7:1];
  } RO_OVERRIDE @ 0x31;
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
	it('provides an empty 256-slot catalog whose default search returns all 256 addresses and honors explicit limits', () => {
		expect(EMPTY_CATALOG.revision).toBe(0);
		expect(EMPTY_CATALOG.mappedCount).toBe(0);
		expect(EMPTY_CATALOG.byAddress).toHaveLength(256);
		expect(EMPTY_CATALOG.register(0x00)).toBeNull();
		expect(EMPTY_CATALOG.register(0x2a)).toBeNull();

		const initial = EMPTY_CATALOG.search('');
		expect(initial).toHaveLength(256);
		expect(initial[0]).toEqual({
			address: 0x00,
			name: null,
			matchedField: null,
			matchedEnum: null
		});
		expect(initial[255]).toEqual({
			address: 0xff,
			name: null,
			matchedField: null,
			matchedEnum: null
		});
		expect(EMPTY_CATALOG.search('', 12)).toHaveLength(12);
		expect(EMPTY_CATALOG.search('0x2a')[0]).toEqual({
			address: 0x2a,
			name: null,
			matchedField: null,
			matchedEnum: null
		});
	});

	it('returns all 225+ mapped registers on empty search by default', () => {
		const regs = Array.from({ length: 230 }, (_, index) => ({
			address: index,
			name: `REG_${index.toString(16).toUpperCase().padStart(2, '0')}`,
			width: 8 as const,
			fields: []
		}));
		const catalog = buildRegisterCatalog(regs, 1);
		const hits = catalog.search('');
		expect(hits).toHaveLength(230);
		expect(hits[0]?.address).toBe(0);
		expect(hits[229]?.address).toBe(229);
		expect(catalog.search('', 20)).toHaveLength(20);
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
			expect(hits[0]).toEqual({
				address: 0x2a,
				name: 'CTRL',
				matchedField: null,
				matchedEnum: null
			});
			expect(new Set(hits.map((hit) => hit.address)).size).toBe(hits.length);
		}

		expect(catalog.search('ff')[0]).toEqual({
			address: 0xff,
			name: 'FW_REV',
			matchedField: null,
			matchedEnum: null
		});
		expect(catalog.search('16')[0]).toEqual({
			address: 0x10,
			name: 'GAIN_CAL',
			matchedField: null,
			matchedEnum: null
		});
		expect(catalog.search('255')[0]).toEqual({
			address: 0xff,
			name: 'FW_REV',
			matchedField: null,
			matchedEnum: null
		});
	});

	it('returns mapped registers on empty query and searches names, fields, and hidden descriptions', () => {
		const catalog = buildFixtureCatalog();

		expect(catalog.search('').map((hit) => hit.address)).toEqual([0x10, 0x2a, 0xff]);
		expect(catalog.search('GAIN_CAL')[0]).toMatchObject({ address: 0x10, name: 'GAIN_CAL' });
		expect(catalog.search('LOCK')[0]).toEqual({
			address: 0x2a,
			name: 'CTRL',
			matchedField: 'LOCK',
			matchedEnum: null
		});
		expect(catalog.search('synthesizer')[0]).toMatchObject({ address: 0x2a, name: 'CTRL' });
		expect(catalog.search('phase lock')[0]).toEqual({
			address: 0x2a,
			name: 'CTRL',
			matchedField: 'LOCK',
			matchedEnum: null
		});
	});

	it('achieves 10/10 recall across addresses, register/field display names, enum IDs, and enum display names', () => {
		const catalog = buildFixtureCatalog(RECALL_RDL);

		const cases: ReadonlyArray<{
			readonly query: string;
			readonly address: number;
			readonly matchedField?: string | null;
			readonly matchedEnum?: string | null;
		}> = [
			{ query: '0x10', address: 0x10, matchedField: null, matchedEnum: null },
			{ query: 'VIDEO_FMT_CFG', address: 0x10 },
			{ query: 'Long Enum Configuration', address: 0x11 },
			{ query: 'VIDEO_FMT', address: 0x10, matchedField: 'VIDEO_FMT' },
			{ query: 'phase-locked loop', address: 0x20, matchedField: 'PLL_LOCK' },
			{ query: 'Preferred Video', address: 0x10, matchedField: 'VIDEO_FMT', matchedEnum: null },
			{
				query: 'Secondary Clock Divider',
				address: 0x11,
				matchedField: 'AUX_DIV',
				matchedEnum: null
			},
			{
				query: 'FMT_1920X1080P',
				address: 0x10,
				matchedField: 'VIDEO_FMT',
				matchedEnum: 'FMT_1920X1080P'
			},
			{
				query: 'FPS_59_94',
				address: 0x10,
				matchedField: 'FRAME_RATE',
				matchedEnum: 'FPS_59_94'
			},
			{
				query: 'LOOPBACK_CALIBRATION',
				address: 0x11,
				matchedField: 'DIAG_MODE',
				matchedEnum: 'EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE'
			},
			{
				query: 'Ultra HD 4K',
				address: 0x10,
				matchedField: 'VIDEO_FMT',
				matchedEnum: 'FMT_3840X2160P'
			}
		];

		for (const testCase of cases) {
			const hit = catalog.search(testCase.query)[0];
			expect(hit, `query "${testCase.query}"`).toBeDefined();
			expect(hit.address, `query "${testCase.query}"`).toBe(testCase.address);
			if (testCase.matchedField !== undefined) {
				expect(hit.matchedField, `query "${testCase.query}"`).toBe(testCase.matchedField);
			}
			if (testCase.matchedEnum !== undefined) {
				expect(hit.matchedEnum, `query "${testCase.query}"`).toBe(testCase.matchedEnum);
			}
		}
	});
});

describe('decodeRegister', () => {
	it('renders field definitions, access masks, maxEnumLabel, and MSB-first bit owners before any snapshot', () => {
		const catalog = buildFixtureCatalog();
		const decoded = decodeRegister(catalog, 0x2a, null, null);

		expect(decoded).toMatchObject({
			address: 0x2a,
			hexAddress: '0x2A',
			byte: null,
			baselineByte: null,
			hex: null,
			dec: null,
			bin: null,
			bits: null,
			diffBitMask: 0,
			readOnly: false,
			readOnlyBitMask: 0,
			writeOnlyBitMask: 0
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
		expect(
			decoded.fields.map((f) => [f.field.name, f.value, f.enumName, f.maxEnumLabel, f.changed])
		).toEqual([
			['LOCK', null, null, null, false],
			['MODE', null, null, 'ACTIVE', false],
			['ENABLE', null, null, null, false]
		]);
	});

	it('decodes baseline diffs independently per field so multi-field transitions preserve earlier diffs', () => {
		const catalog = buildFixtureCatalog();
		const baselineByte = 0b1000_0100; // LOCK=1, MODE=ACTIVE(1), ENABLE=0

		// Step 1: MODE changes ACTIVE -> BYPASS
		const step1 = decodeRegister(catalog, 0x2a, 0b1000_1000, baselineByte);
		expect(step1.diffBitMask).toBe(0x0c);
		expect(
			step1.fields.map((f) => [f.field.name, f.changed, f.baselineDisplayValue, f.displayValue])
		).toEqual([
			['LOCK', false, '1', '1'],
			['MODE', true, 'ACTIVE', 'BYPASS'],
			['ENABLE', false, '0', '0']
		]);

		// Step 2: ENABLE also changes 0 -> 1; MODE diff against baseline is STILL preserved
		const step2 = decodeRegister(catalog, 0x2a, 0x100 | 0b1000_1001, baselineByte);
		expect(step2.byte).toBe(0x89);
		expect(step2.hex).toBe('0x89');
		expect(step2.dec).toBe(0x89);
		expect(step2.bin).toBe('10001001');
		expect(step2.bits).toEqual([true, false, false, false, true, false, false, true]);
		expect(step2.diffBitMask).toBe(0x0d);
		expect(step2.fields).toMatchObject([
			{
				field: { name: 'LOCK' },
				value: 1,
				hexValue: '1',
				enumName: null,
				displayValue: '1',
				baselineValue: 1,
				baselineHexValue: '1',
				baselineEnumName: null,
				baselineDisplayValue: '1',
				changed: false
			},
			{
				field: { name: 'MODE' },
				value: 2,
				hexValue: '0x2',
				enumName: 'BYPASS',
				displayValue: 'BYPASS',
				baselineValue: 1,
				baselineHexValue: '0x1',
				baselineEnumName: 'ACTIVE',
				baselineDisplayValue: 'ACTIVE',
				changed: true
			},
			{
				field: { name: 'ENABLE' },
				value: 1,
				hexValue: '1',
				enumName: null,
				displayValue: '1',
				baselineValue: 0,
				baselineHexValue: '0',
				baselineEnumName: null,
				baselineDisplayValue: '0',
				changed: true
			}
		]);

		const unmappedEnumTransition = decodeRegister(catalog, 0x2a, 0b0000_0100, 0b0000_1100);
		expect(unmappedEnumTransition.fields[1]).toMatchObject({
			value: 1,
			enumName: 'ACTIVE',
			displayValue: 'ACTIVE',
			baselineValue: 3,
			baselineHexValue: '0x3',
			baselineEnumName: null,
			baselineDisplayValue: '0x3',
			changed: true
		});

		const multiBitScalarDiff = decodeRegister(catalog, 0x10, 0x1a, 0x05);
		expect(multiBitScalarDiff.fields[0]).toMatchObject({
			field: { name: 'GAIN' },
			value: 0x1a,
			hexValue: '0x1A',
			displayValue: '0x1A',
			baselineValue: 0x05,
			baselineHexValue: '0x05',
			baselineDisplayValue: '0x05',
			changed: true
		});

		const noBaseline = decodeRegister(catalog, 0x2a, 0b1000_0100, null);
		expect(noBaseline.fields[1]).toMatchObject({
			value: 1,
			displayValue: 'ACTIVE',
			baselineValue: null,
			baselineHexValue: null,
			baselineEnumName: null,
			baselineDisplayValue: null,
			changed: false
		});

		const noCurrentByte = decodeRegister(catalog, 0x2a, null, 0b1000_0100);
		expect(noCurrentByte.fields.every((field) => field.displayValue === null)).toBe(true);
		expect(noCurrentByte.fields.every((field) => field.baselineDisplayValue === null)).toBe(true);
		expect(noCurrentByte.fields.every((field) => !field.changed)).toBe(true);

		const unmapped = decodeRegister(catalog, 0x01, 0x05, null);
		expect(unmapped.register).toBeNull();
		expect(unmapped.fields).toEqual([]);
		expect(unmapped.hex).toBe('0x05');
		expect(unmapped.diffBitMask).toBe(0);
		expect(unmapped.readOnly).toBe(false);
		expect(unmapped.bitOwners.every((owner) => owner.fieldIndex === -1)).toBe(true);
	});

	it('computes readOnly, readOnlyBitMask, writeOnlyBitMask, maxEnumLabel, and write edit masks', () => {
		const catalog = buildFixtureCatalog(RECALL_RDL);

		const sysStatus = decodeRegister(catalog, 0x20, 0x05, 0x05);
		expect(sysStatus.readOnly).toBe(true);
		expect(sysStatus.readOnlyBitMask).toBe(0xff);
		expect(sysStatus.writeOnlyBitMask).toBe(0x00);
		expect(sysStatus.fields.every((field) => field.readOnly && !field.writeOnly)).toBe(true);

		const mixed = decodeRegister(catalog, 0x30, 0x21, 0x21);
		expect(mixed.readOnly).toBe(false);
		expect(mixed.readOnlyBitMask).toBe(0b0110_0000);
		expect(mixed.writeOnlyBitMask).toBe(0b1000_0000);
		expect(mixed.fields.map((f) => [f.field.name, f.readOnly, f.writeOnly])).toEqual([
			['STROBE', false, true],
			['BUSY', true, false],
			['LEVEL', false, false]
		]);

		// Register sw=r with a rw field override on bit 0: bits 7:1 remain RO, register is writable
		const roOverride = decodeRegister(catalog, 0x31, 0x00, 0x00);
		expect(roOverride.readOnly).toBe(false);
		expect(roOverride.readOnlyBitMask).toBe(0xfe);
		expect(roOverride.fields.map((f) => [f.field.name, f.readOnly])).toEqual([
			['LATCHED', true],
			['CLEAR_ERR', false]
		]);

		const longEnum = decodeRegister(catalog, 0x11, 0x31, 0x31);
		expect(longEnum.fields.find((f) => f.field.name === 'DIAG_MODE')?.maxEnumLabel).toBe(
			'EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE'
		);
		expect(longEnum.fields.find((f) => f.field.name === 'AUX_DIV')?.maxEnumLabel).toBeNull();

		// Write edit mask excludes BOTH write-only strobe bits AND read-only bits
		expect(computeWriteEditMask(0x83, 0x01, mixed.writeOnlyBitMask, mixed.readOnlyBitMask)).toBe(
			0x02
		);
		expect(computeWriteEditMask(0x63, 0x01, mixed.writeOnlyBitMask, mixed.readOnlyBitMask)).toBe(
			0x02
		);
		// Writing only a write-only bit yields editMask 0 (never falsely mismatches on readback 0)
		expect(computeWriteEditMask(0x80, 0x00, mixed.writeOnlyBitMask, mixed.readOnlyBitMask)).toBe(
			0x00
		);
		// Writing before first snapshot checks all editable (non-WO, non-RO) bits
		expect(computeWriteEditMask(0x85, null, mixed.writeOnlyBitMask, mixed.readOnlyBitMask)).toBe(
			0x1f
		);
		// maskWritableDraft preserves live sw=r bits while applying writable draft bits
		expect(maskWritableDraft(0x01, 0x30, 0xf0)).toBe(0x31);
		expect(maskWritableDraft(0x11, 0x20, 0xf0)).toBe(0x21);
		expect(maskWritableDraft(0xff, 0x20, 0b0110_0000)).toBe(0xbf);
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
