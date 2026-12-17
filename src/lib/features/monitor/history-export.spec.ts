import { describe, expect, it } from 'vitest';
import {
	EVENT_MAX_GLOBAL,
	EVENT_MAX_PER_ADDRESS,
	formatFilenameTimestamp,
	formatLocalIsoTimestamp,
	type RegisterEventEntry
} from '$lib/features/device-session';
import { createRegisterMap } from '$lib/features/register-map';
import {
	buildHistoryExport,
	formatExportFilename,
	serializeHistoryCsv,
	serializeHistoryJson
} from './history-export';
import { createMonitorModel } from './model.svelte';

const SAMPLE_RDL = `
enum mode_e {
  OFF = 2'b00;
  ACTIVE = 2'b01;
  BYPASS = 2'b10;
};
addrmap test_map {
  reg {
    field {} LOCK[7];
    field { encode = mode_e; } MODE[3:2];
    field {} GAIN[1:0];
  } CTRL @ 0x2A;
  reg {
    field {} COUNT[7:0];
  } COUNTER @ 0x60;
};
`;

const BASE_MS = Date.UTC(2026, 11, 17, 18, 25, 22, 123);

describe('local timestamp formatting', () => {
	it('formats deterministic local ISO and filename timestamps for negative, positive, and zero offsets', () => {
		expect(formatLocalIsoTimestamp(BASE_MS, -480)).toBe('2026-12-17T10:25:22.123-08:00');
		expect(formatLocalIsoTimestamp(BASE_MS, 330)).toBe('2026-12-17T23:55:22.123+05:30');
		expect(formatLocalIsoTimestamp(BASE_MS, 0)).toBe('2026-12-17T18:25:22.123+00:00');

		expect(formatFilenameTimestamp(BASE_MS, -480)).toBe('20261217-102522');
		expect(formatFilenameTimestamp(BASE_MS, 0)).toBe('20261217-182522');
	});
});

describe('history-export pure serializers', () => {
	function makeCatalog() {
		const map = createRegisterMap();
		expect(map.loadSource(SAMPLE_RDL, 'board.rdl')).toBe(true);
		return map;
	}

	const sampleEvents: readonly RegisterEventEntry[] = [
		{
			seq: 1,
			at: BASE_MS,
			address: 0x2a,
			from: 0x05, // LOCK=0, MODE=ACTIVE(1), GAIN=0x1
			to: 0x8a, // LOCK=1, MODE=BYPASS(2), GAIN=0x2
			cause: 'poll'
		},
		{
			seq: 2,
			at: BASE_MS + 250,
			address: 0x60,
			from: 0x10,
			to: 0x11,
			requested: 0x15,
			cause: 'write-mismatch'
		},
		{
			seq: 3,
			at: BASE_MS + 500,
			address: 0x2a,
			from: 0x8a,
			to: -1,
			requested: 0x00,
			cause: 'write-error',
			detail: 'Read-only, "locked"\nretry'
		}
	];

	it('builds scoped HistoryExportDocument with decoded changedFields, retention metadata, and snapshot', () => {
		const map = makeCatalog();
		const bytes = new Uint8Array(256);
		const baseline = new Uint8Array(256);
		bytes[0x2a] = 0x8a;
		baseline[0x2a] = 0x05;
		bytes[0x60] = 0x11;
		baseline[0x60] = 0x10;

		const allDoc = buildHistoryExport({
			scope: 'all',
			selectedAddress: 0x2a,
			watches: [0x60, 0x2a],
			events: sampleEvents,
			catalog: map.catalog,
			rdlFileName: map.fileName,
			target: { mode: 'network', host: '10.0.0.1', port: 5253, slot: 1 },
			pollIntervalMs: 250,
			hasData: true,
			capturedAt: BASE_MS + 500,
			baselineAt: BASE_MS - 1000,
			readByte: (addr) => bytes[addr],
			readBaseline: (addr) => baseline[addr],
			exportedAtMs: BASE_MS + 1000,
			offsetMinutes: -480
		});

		expect(allDoc.version).toBe(1);
		expect(allDoc.format).toBe('regmon-history');
		expect(allDoc.exportedAt).toBe('2026-12-17T10:25:23.123-08:00');
		expect(allDoc.rdl).toEqual({ file: 'board.rdl', mapped: 2 });
		expect(allDoc.watches).toEqual(['0x2A', '0x60']);
		expect(allDoc.retention).toEqual({
			maxGlobal: EVENT_MAX_GLOBAL,
			maxPerAddress: EVENT_MAX_PER_ADDRESS
		});
		expect(allDoc.events).toHaveLength(3);
		expect(allDoc.events[0]).toMatchObject({
			seq: 1,
			time: '2026-12-17T10:25:22.123-08:00',
			address: '0x2A',
			register: 'CTRL',
			watched: true,
			cause: 'poll',
			from: '0x05',
			to: '0x8A',
			requested: null,
			changedBits: '0x8F',
			changedFields: [
				{ name: 'LOCK', from: '0', to: '1' },
				{ name: 'MODE', from: 'ACTIVE', to: 'BYPASS' },
				{ name: 'GAIN', from: '0x1', to: '0x2' }
			],
			detail: null
		});
		expect(allDoc.events[2]).toMatchObject({
			seq: 3,
			cause: 'write-error',
			from: '0x8A',
			to: null,
			requested: '0x00',
			changedBits: null,
			changedFields: []
		});
		expect(allDoc.snapshot.registers).toHaveLength(256);
		expect(allDoc.snapshot.registers[0x2a]).toMatchObject({
			address: '0x2A',
			register: 'CTRL',
			watched: true,
			value: '0x8A',
			baseline: '0x05',
			diff: true
		});

		const regDoc = buildHistoryExport({
			scope: 'register',
			selectedAddress: 0x2a,
			watches: [0x60],
			events: sampleEvents,
			catalog: map.catalog,
			rdlFileName: map.fileName,
			target: null,
			pollIntervalMs: 250,
			hasData: true,
			capturedAt: BASE_MS + 500,
			baselineAt: 0,
			readByte: (addr) => bytes[addr],
			readBaseline: (addr) => baseline[addr],
			exportedAtMs: BASE_MS + 1000,
			offsetMinutes: 0
		});
		expect(regDoc.events.map((event) => event.seq)).toEqual([1, 3]);
		expect(regDoc.snapshot.registers).toHaveLength(1);
		expect(regDoc.snapshot.registers[0]?.address).toBe('0x2A');

		const watchDoc = buildHistoryExport({
			scope: 'watch',
			selectedAddress: 0x2a,
			watches: [0x60],
			events: sampleEvents,
			catalog: map.catalog,
			rdlFileName: null,
			target: { mode: 'serial', label: 'ttyUSB0' },
			pollIntervalMs: 100,
			hasData: false,
			capturedAt: null,
			baselineAt: 0,
			readByte: () => null,
			readBaseline: () => null,
			exportedAtMs: BASE_MS,
			offsetMinutes: 0
		});
		expect(watchDoc.events.map((event) => event.seq)).toEqual([2]);
		expect(watchDoc.snapshot.capturedAt).toBeNull();
		expect(watchDoc.snapshot.registers).toEqual([]);
	});

	it('serializes RFC 4180 CSV with UTF-8 BOM, CRLF, decoded fields, and proper quoting', () => {
		const map = makeCatalog();
		const doc = buildHistoryExport({
			scope: 'all',
			selectedAddress: 0x2a,
			watches: [0x2a],
			events: sampleEvents,
			catalog: map.catalog,
			rdlFileName: map.fileName,
			target: null,
			pollIntervalMs: 250,
			hasData: false,
			capturedAt: null,
			baselineAt: 0,
			readByte: () => null,
			readBaseline: () => null,
			exportedAtMs: BASE_MS,
			offsetMinutes: -480
		});

		const csv = serializeHistoryCsv(doc);
		expect(csv.startsWith('\uFEFF')).toBe(true);
		expect(csv.endsWith('\r\n')).toBe(true);

		const withoutBom = csv.slice(1);
		const headerLine = withoutBom.split('\r\n')[0];
		expect(headerLine).toBe(
			'seq,time,address,register,watched,cause,from,to,requested,changed_bits,fields,detail'
		);
		expect(withoutBom).toContain(
			'1,2026-12-17T10:25:22.123-08:00,0x2A,CTRL,true,poll,0x05,0x8A,,0x8F,LOCK=0->1; MODE=ACTIVE->BYPASS; GAIN=0x1->0x2,'
		);
		expect(withoutBom).toContain(
			'2,2026-12-17T10:25:22.373-08:00,0x60,COUNTER,false,write-mismatch,0x10,0x11,0x15,0x01,COUNT=0x10->0x11,'
		);
		expect(withoutBom).toContain(
			'3,2026-12-17T10:25:22.623-08:00,0x2A,CTRL,true,write-error,0x8A,,0x00,,,"Read-only, ""locked""\nretry"'
		);

		const json = serializeHistoryJson(doc);
		expect(JSON.parse(json)).toEqual(doc);
	});

	it('formats sanitized export filenames for network, custom port, serial, and unconnected states', () => {
		expect(
			formatExportFilename({
				target: { mode: 'network', host: '10.0.0.1', port: 5253, slot: 1 },
				scope: 'all',
				format: 'csv',
				exportedAtMs: BASE_MS,
				offsetMinutes: -480
			})
		).toBe('regmon_10.0.0.1-s1_all_20261217-102522.csv');

		expect(
			formatExportFilename({
				target: { mode: 'network', host: 'fe80::1/eth0', port: 5259, slot: 4 },
				scope: 'register',
				selectedAddress: 0x2a,
				format: 'json',
				exportedAtMs: BASE_MS,
				offsetMinutes: -480
			})
		).toBe('regmon_fe80-1-eth0-s4-p5259_0x2A_20261217-102522.json');

		expect(
			formatExportFilename({
				target: { mode: 'serial', label: 'USB' },
				scope: 'watch',
				format: 'csv',
				exportedAtMs: BASE_MS,
				offsetMinutes: -480
			})
		).toBe('regmon_serial_watch_20261217-102522.csv');

		expect(
			formatExportFilename({
				target: null,
				scope: 'all',
				format: 'json',
				exportedAtMs: BASE_MS,
				offsetMinutes: -480
			})
		).toBe('regmon_all_20261217-102522.json');
	});

	it('exports history end-to-end through MonitorModel including quiet registers preserved in addrRing', () => {
		const model = createMonitorModel({ storage: null, serial: null });
		model.registerMap.loadSource(SAMPLE_RDL, 'board.rdl');
		model.selectAddress(0x2a);
		model.toggleWatch(0x2a);

		const initial = new Uint8Array(256);
		model.session.frame.commit(initial, BASE_MS);
		model.session.events.record({
			at: BASE_MS + 10,
			address: 0x2a,
			from: 0x00,
			to: 0x04,
			cause: 'poll'
		});
		for (let step = 0; step < EVENT_MAX_GLOBAL + 10; step += 1) {
			model.session.events.record({
				at: BASE_MS + 20 + step,
				address: 0x60,
				from: step & 0xff,
				to: (step + 1) & 0xff,
				cause: 'poll'
			});
		}

		const regCsv = model.exportHistory('register', 'csv');
		expect(regCsv.mime).toBe('text/csv;charset=utf-8');
		expect(regCsv.name).toMatch(/^regmon_0x2A_\d{8}-\d{6}\.csv$/);
		expect(regCsv.text).toContain('0x2A,CTRL,true,poll,0x00,0x04,,0x04,MODE=OFF->ACTIVE,');

		const allJson = model.exportHistory('all', 'json');
		expect(allJson.mime).toBe('application/json;charset=utf-8');
		const parsed = JSON.parse(allJson.text) as {
			events: Array<{ seq: number; address: string }>;
			snapshot: { registers: unknown[] };
		};
		// Quiet 0x2A event (seq 1) survived globalRing eviction via addrRing merge!
		expect(parsed.events[0]).toMatchObject({ seq: 1, address: '0x2A' });
		expect(parsed.events).toHaveLength(EVENT_MAX_GLOBAL + 1);
		expect(parsed.snapshot.registers).toHaveLength(256);

		model.dispose();
	});
});
