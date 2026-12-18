import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import {
	DEFAULT_OGP_PORT,
	DEVICE_ERROR_CODES,
	HEADER_CLIENT_ID,
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	POLL_INTERVAL_MAX_MS,
	POLL_INTERVAL_MIN_MS,
	canonicalTargetKey,
	decodeDeviceErrorPayload,
	decodeDeviceHealth,
	decodeDeviceWriteRequest,
	decodeDeviceWriteResult,
	decodeSnapshotBase64,
	decodeSseEvent,
	encodeSnapshotBase64,
	encodeSseEvent,
	normalizeDeviceHost,
	parseDevicePort,
	parseDeviceSlot,
	parsePollIntervalMs,
	validateDeviceTarget
} from './device-api';
import {
	MAX_PENDING_LINE_LENGTH,
	RegisterDumpAssembler,
	parseRegisterDumpRow
} from './register-dump';
import {
	HEX_256,
	REGISTER_COLUMN_COUNT,
	REGISTER_COUNT,
	REGISTER_ROW_COUNT,
	bytesToHex,
	formatHexAddress,
	formatHexByte,
	hexToBytes,
	isValidRegisterAddress
} from './register-values';

function dumpRow(offset: number, base = offset): string {
	const bytes = Array.from({ length: 16 }, (_, index) =>
		((base + index) & 0xff).toString(16).padStart(2, '0')
	).join(' ');
	return `${offset.toString(16).padStart(2, '0')}: ${bytes}`;
}

describe('register-values contract', () => {
	it('exposes exact dimensions, HEX_256 lookup, and address validation', () => {
		expect(REGISTER_COUNT).toBe(256);
		expect(REGISTER_ROW_COUNT).toBe(16);
		expect(REGISTER_COLUMN_COUNT).toBe(16);
		expect(HEX_256).toHaveLength(256);
		expect(HEX_256[0x00]).toBe('00');
		expect(HEX_256[0x0a]).toBe('0A');
		expect(HEX_256[0xff]).toBe('FF');
		expect(formatHexByte(0x2e)).toBe('2E');
		expect(formatHexByte(0x1ff)).toBe('FF');
		expect(formatHexAddress(0x00)).toBe('0x00');
		expect(formatHexAddress(0xaf)).toBe('0xAF');

		expect(isValidRegisterAddress(0)).toBe(true);
		expect(isValidRegisterAddress(255)).toBe(true);
		expect(isValidRegisterAddress(-1)).toBe(false);
		expect(isValidRegisterAddress(256)).toBe(false);
		expect(isValidRegisterAddress(1.5)).toBe(false);
		expect(isValidRegisterAddress(Number.NaN)).toBe(false);
	});

	it('round-trips 256-byte snapshots through uppercase 512-char hex and rejects malformed hex', () => {
		const original = Uint8Array.from({ length: 256 }, (_, index) => index);
		const encoded = bytesToHex(original);
		expect(encoded).toHaveLength(512);
		expect(encoded.startsWith('0001020304050607')).toBe(true);
		expect(encoded.endsWith('FCFDFEFF')).toBe(true);
		expect(hexToBytes(encoded)).toEqual(original);
		expect(hexToBytes(encoded.toLowerCase())).toEqual(original);

		expect(hexToBytes('')).toBeNull();
		expect(hexToBytes(encoded.slice(0, 510))).toBeNull();
		expect(hexToBytes(`${encoded}00`)).toBeNull();
		expect(hexToBytes(`ZZ${encoded.slice(2)}`)).toBeNull();
	});
});

describe('register-dump contract', () => {
	it.each([
		{
			file: 'examples/example_uart.txt',
			sentinels: [
				[0x00, 0x2e],
				[0x0d, 0x78],
				[0x4f, 0x21],
				[0xbf, 0x98],
				[0xf4, 0x0a],
				[0xff, 0x00]
			] as const
		},
		{
			file: 'examples/fpgara_output.txt',
			sentinels: [
				[0x00, 0x2e],
				[0x07, 0x43],
				[0x10, 0x83],
				[0x50, 0x9f],
				[0xbf, 0x98],
				[0xf4, 0x0a]
			] as const
		}
	])('parses $file across arbitrary chunk splits', ({ file, sentinels }) => {
		const text = readFileSync(resolve(process.cwd(), file), 'utf8');
		const assembler = new RegisterDumpAssembler();
		const snapshots: Uint8Array[] = [];

		for (let offset = 0; offset < text.length; offset += 19) {
			snapshots.push(...assembler.push(text.slice(offset, offset + 19)));
		}

		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]).toHaveLength(256);
		for (const [address, value] of sentinels) {
			expect(snapshots[0][address]).toBe(value);
		}
		expect(assembler.receivedRowCount()).toBe(0);
		expect(assembler.missingRows()).toHaveLength(16);
	});

	it('reports receivedRowCount and missingRows accurately before completion', () => {
		const assembler = new RegisterDumpAssembler();
		expect(assembler.receivedRowCount()).toBe(0);
		expect(assembler.missingRows()).toEqual(Array.from({ length: 16 }, (_, row) => row * 16));

		expect(parseRegisterDumpRow('01: ' + '00 '.repeat(15) + '00')).toBeNull();
		expect(parseRegisterDumpRow(dumpRow(0x10))?.offset).toBe(0x10);

		const partial = Array.from({ length: 14 }, (_, index) => dumpRow(index * 16)).join('\r\n');
		expect(assembler.push(`${partial}\r\n`)).toEqual([]);
		expect(assembler.receivedRowCount()).toBe(14);
		expect(assembler.missingRows()).toEqual([0xe0, 0xf0]);

		const snapshots = assembler.push(`${dumpRow(0xe0)}\n${dumpRow(0xf0)}\n`);
		expect(snapshots).toHaveLength(1);
		expect(assembler.receivedRowCount()).toBe(0);
	});

	it('caps unterminated lines at 4096 chars and recovers cleanly on the next newline', () => {
		const assembler = new RegisterDumpAssembler();
		const oversizedGarbage = 'x'.repeat(MAX_PENDING_LINE_LENGTH + 128) + dumpRow(0x00);

		expect(assembler.push(oversizedGarbage)).toEqual([]);
		expect(assembler.push('\n')).toEqual([]);
		expect(assembler.receivedRowCount()).toBe(0);

		const fullDump = Array.from({ length: 16 }, (_, index) => dumpRow(index * 16)).join('\n');
		const snapshots = assembler.push(`${fullDump}\n`);
		expect(snapshots).toHaveLength(1);
		expect(Array.from(snapshots[0])).toEqual(Array.from({ length: 256 }, (_, index) => index));
	});

	it('discards stray tail rows before 00: when requireStartRow0 is enabled and resets on new header or 00:', () => {
		const assembler = new RegisterDumpAssembler({ requireStartRow0: true });
		expect(assembler.push(`${dumpRow(0xf0, 0xaa)}\n`)).toEqual([]);
		expect(assembler.receivedRowCount()).toBe(0);

		const partial = Array.from({ length: 4 }, (_, index) => dumpRow(index * 16, 0x10)).join('\n');
		expect(assembler.push(`${partial}\n`)).toEqual([]);
		expect(assembler.receivedRowCount()).toBe(4);

		expect(assembler.push('----------------------------------------------------\n')).toEqual([]);
		expect(assembler.receivedRowCount()).toBe(0);

		const fullDump = Array.from({ length: 16 }, (_, index) =>
			dumpRow(index * 16, index * 16 + 1)
		).join('\n');
		const snapshots = assembler.push(`${fullDump}\n`);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0][0xff]).toBe(0x00);
	});

	it('parses bare CR line endings and CRLF split across chunk boundaries', () => {
		const crDump = `${Array.from({ length: 16 }, (_, index) => dumpRow(index * 16)).join('\r')}\r`;
		const crAssembler = new RegisterDumpAssembler();
		const crSnapshots: Uint8Array[] = [];
		for (let offset = 0; offset < crDump.length; offset += 13) {
			crSnapshots.push(...crAssembler.push(crDump.slice(offset, offset + 13)));
		}
		expect(crSnapshots).toHaveLength(1);
		expect(Array.from(crSnapshots[0])).toEqual(Array.from({ length: 256 }, (_, index) => index));

		const crlfAssembler = new RegisterDumpAssembler();
		const crlfSnapshots: Uint8Array[] = [];
		for (let row = 0; row < 16; row += 1) {
			crlfSnapshots.push(...crlfAssembler.push(`${dumpRow(row * 16, row * 16 + 2)}\r`));
			crlfSnapshots.push(...crlfAssembler.push('\n'));
		}
		expect(crlfSnapshots).toHaveLength(1);
		expect(crlfSnapshots[0][0x00]).toBe(0x02);
		expect(crlfSnapshots[0][0xff]).toBe(0x01);
	});
});

describe('device-api contract', () => {
	it('normalizes and validates device targets, ports, slots, and poll intervals', () => {
		expect(HEADER_SNAPSHOT_SEQ).toBe('x-regmon-seq');
		expect(HEADER_SNAPSHOT_CAPTURED_AT).toBe('x-regmon-captured-at');

		expect(normalizeDeviceHost('  Frame-01.Lab.Local  ')).toBe('frame-01.lab.local');
		expect(normalizeDeviceHost('192.0.2.10')).toBe('192.0.2.10');
		expect(normalizeDeviceHost('::1')).toBe('::1');
		expect(normalizeDeviceHost('fe80::1')).toBe('fe80::1');

		for (const badHost of [
			'',
			'   ',
			'-flag',
			'bad host',
			'host;rm -rf /',
			'host\nname',
			'...',
			'a'.repeat(254)
		]) {
			expect(normalizeDeviceHost(badHost)).toBeNull();
		}

		expect(parseDevicePort(5253)).toBe(5253);
		expect(parseDevicePort(' 65535 ')).toBe(65535);
		expect(parseDevicePort(0)).toBeNull();
		expect(parseDevicePort(65536)).toBeNull();
		expect(parseDevicePort('5253abc')).toBeNull();
		expect(parseDevicePort(12.5)).toBeNull();

		expect(parseDeviceSlot(1)).toBe(1);
		expect(parseDeviceSlot('20')).toBe(20);
		expect(parseDeviceSlot(0)).toBeNull();
		expect(parseDeviceSlot(21)).toBeNull();
		expect(parseDeviceSlot('3x')).toBeNull();

		expect(parsePollIntervalMs(POLL_INTERVAL_MIN_MS)).toBe(100);
		expect(parsePollIntervalMs(POLL_INTERVAL_MAX_MS)).toBe(1000);
		expect(parsePollIntervalMs(99)).toBeNull();
		expect(parsePollIntervalMs(1001)).toBeNull();

		const defaulted = validateDeviceTarget({ host: 'FRAME-A', slot: '3' });
		expect(defaulted).toEqual({ host: 'frame-a', port: DEFAULT_OGP_PORT, slot: 3 });
		if (defaulted !== null) {
			expect(canonicalTargetKey(defaulted)).toBe('frame-a:5253:3');
		}
		expect(canonicalTargetKey({ host: 'FRAME-B.Local', port: 6000, slot: 14 })).toBe(
			'frame-b.local:6000:14'
		);

		expect(validateDeviceTarget({ host: '127.0.0.1', port: '', slot: 4 })).toEqual({
			host: '127.0.0.1',
			port: DEFAULT_OGP_PORT,
			slot: 4
		});
		expect(validateDeviceTarget({ host: '127.0.0.1', port: '0', slot: 4 })).toBeNull();
		expect(validateDeviceTarget({ host: '127.0.0.1', slot: 21 })).toBeNull();
		expect(validateDeviceTarget({ host: '', slot: 1 })).toBeNull();
	});

	it('round-trips 256-byte snapshots through canonical base64 and rejects malformed encodings', () => {
		const sample = Uint8Array.from({ length: 256 }, (_, index) => (index * 73 + 19) & 0xff);
		const encoded = encodeSnapshotBase64(sample);
		expect(encoded).toHaveLength(344);
		expect(encoded.endsWith('==')).toBe(true);
		expect(encoded).toBe(Buffer.from(sample).toString('base64'));
		expect(decodeSnapshotBase64(encoded)).toEqual(sample);

		expect(() => encodeSnapshotBase64(new Uint8Array(255))).toThrow(RangeError);
		expect(() => encodeSnapshotBase64(new Uint8Array(257))).toThrow(RangeError);

		// Mutate trailing padding bits to non-canonical value
		const nonCanonical = `${encoded.slice(0, 341)}B==`;
		expect(decodeSnapshotBase64(nonCanonical)).toBeNull();
		expect(decodeSnapshotBase64('')).toBeNull();
		expect(decodeSnapshotBase64(encoded.slice(0, 340))).toBeNull();
		expect(decodeSnapshotBase64(`${encoded}AAAA`)).toBeNull();
		expect(decodeSnapshotBase64(`!${encoded.slice(1)}`)).toBeNull();
		expect(decodeSnapshotBase64(`${encoded.slice(0, 342)}A=`)).toBeNull();
	});

	it('encodes and decodes SSE snapshot, tick, and error events with strict validation', () => {
		const data = encodeSnapshotBase64(Uint8Array.from({ length: 256 }, (_, index) => index));

		const snapshotWire = encodeSseEvent({
			type: 'snapshot',
			seq: 7,
			capturedAt: 1_700_000_000_000,
			data,
			raw: '00: 00 01\n'
		});
		expect(snapshotWire.startsWith('event: snapshot\ndata: ')).toBe(true);
		expect(snapshotWire.endsWith('\n\n')).toBe(true);
		const snapshotData = snapshotWire.split('\n')[1].slice('data: '.length);
		expect(Effect.runSync(decodeSseEvent('snapshot', snapshotData))).toEqual({
			type: 'snapshot',
			seq: 7,
			capturedAt: 1_700_000_000_000,
			data,
			raw: '00: 00 01\n'
		});

		const tickWire = encodeSseEvent({ type: 'tick', seq: 8, capturedAt: 1_700_000_000_250 });
		const tickData = tickWire.split('\n')[1].slice('data: '.length);
		expect(Effect.runSync(decodeSseEvent('tick', tickData))).toEqual({
			type: 'tick',
			seq: 8,
			capturedAt: 1_700_000_000_250
		});

		for (const code of DEVICE_ERROR_CODES) {
			const wire = encodeSseEvent({ type: 'error', code });
			const payload = wire.split('\n')[1].slice('data: '.length);
			expect(Effect.runSync(decodeSseEvent('error', payload))).toEqual({ type: 'error', code });
			expect(Effect.runSync(decodeDeviceErrorPayload(JSON.stringify({ code })))).toEqual({ code });
		}

		expect(
			Effect.runSync(
				decodeDeviceErrorPayload(JSON.stringify({ code: 'incomplete', detail: '10/16' }))
			)
		).toEqual({ code: 'incomplete', detail: '10/16' });

		const invalidEvents: ReadonlyArray<readonly [string, string]> = [
			['tick', snapshotData],
			['snapshot', '{not-json'],
			['snapshot', JSON.stringify({ type: 'snapshot', seq: -1, capturedAt: 1, data })],
			['snapshot', JSON.stringify({ type: 'snapshot', seq: 1, capturedAt: 1, data: 'AAAA' })],
			['error', JSON.stringify({ type: 'error', code: 'unknown' })],
			['error', JSON.stringify({ type: 'error', code: 'incomplete', detail: '17/16' })],
			[
				'error',
				JSON.stringify({
					type: 'error',
					code: 'incomplete',
					detail: 'Error: stack trace at line 1'
				})
			],
			[
				'error',
				JSON.stringify({ type: 'error', code: 'protocol', detail: 'stack trace with spaces' })
			]
		];
		for (const [eventName, raw] of invalidEvents) {
			expect(Either.isLeft(Effect.runSync(Effect.either(decodeSseEvent(eventName, raw))))).toBe(
				true
			);
		}

		expect(
			Either.isLeft(
				Effect.runSync(
					Effect.either(
						decodeDeviceErrorPayload(JSON.stringify({ code: 'incomplete', detail: '10/32' }))
					)
				)
			)
		).toBe(true);
	});

	it('validates write requests, write results, health payloads, and snapshot write notifications', () => {
		expect(HEADER_CLIENT_ID).toBe('x-regmon-client');
		expect(DEVICE_ERROR_CODES).toContain('read-only');
		expect(DEVICE_ERROR_CODES).toContain('busy');

		// Valid write requests (with and without optional port, boundary values)
		expect(
			Effect.runSync(
				decodeDeviceWriteRequest(
					JSON.stringify({ host: '127.0.0.1', slot: 1, address: 0, value: 0 })
				)
			)
		).toEqual({ host: '127.0.0.1', slot: 1, address: 0, value: 0 });

		expect(
			Effect.runSync(
				decodeDeviceWriteRequest(
					JSON.stringify({
						host: 'frame-01.lab',
						port: 65_535,
						slot: 20,
						address: 255,
						value: 255
					})
				)
			)
		).toEqual({
			host: 'frame-01.lab',
			port: 65_535,
			slot: 20,
			address: 255,
			value: 255
		});

		const invalidWriteRequests: readonly Record<string, unknown>[] = [
			{ host: '127.0.0.1', slot: 1, address: -1, value: 0 },
			{ host: '127.0.0.1', slot: 1, address: 256, value: 0 },
			{ host: '127.0.0.1', slot: 1, address: 1.5, value: 0 },
			{ host: '127.0.0.1', slot: 1, address: 0, value: -1 },
			{ host: '127.0.0.1', slot: 1, address: 0, value: 256 },
			{ host: '127.0.0.1', slot: 1, address: 0, value: 1.5 },
			{ host: '127.0.0.1', slot: 0, address: 0, value: 0 },
			{ host: '127.0.0.1', slot: 21, address: 0, value: 0 },
			{ host: '127.0.0.1', port: 0, slot: 1, address: 0, value: 0 },
			{ host: '127.0.0.1', port: 65_536, slot: 1, address: 0, value: 0 },
			{ host: 'bad host', slot: 1, address: 0, value: 0 },
			{ host: '', slot: 1, address: 0, value: 0 }
		];
		for (const payload of invalidWriteRequests) {
			expect(
				Either.isLeft(
					Effect.runSync(Effect.either(decodeDeviceWriteRequest(JSON.stringify(payload))))
				)
			).toBe(true);
		}

		// Write results (including readback mismatch)
		expect(
			Effect.runSync(
				decodeDeviceWriteResult(
					JSON.stringify({
						address: 0x20,
						requested: 0x11,
						reported: 0x10,
						seq: 42,
						at: 1_700_000_000_000,
						raw: 'fpgarw 0x20 0x11\nRegister 0x20 = 0x10\n'
					})
				)
			)
		).toEqual({
			address: 0x20,
			requested: 0x11,
			reported: 0x10,
			seq: 42,
			at: 1_700_000_000_000,
			raw: 'fpgarw 0x20 0x11\nRegister 0x20 = 0x10\n'
		});

		const invalidWriteResults: readonly Record<string, unknown>[] = [
			{ address: 0x20, requested: 0x11, reported: 256, seq: 1, at: 1, raw: '' },
			{ address: 0x20, requested: 0x11, reported: 0x10, seq: -1, at: 1, raw: '' },
			{ address: 0x20, requested: 0x11, reported: 0x10, seq: 1, at: -1, raw: '' },
			{ address: 0x20, requested: 0x11, reported: 0x10, seq: 1, at: 1 }
		];
		for (const payload of invalidWriteResults) {
			expect(
				Either.isLeft(
					Effect.runSync(Effect.either(decodeDeviceWriteResult(JSON.stringify(payload))))
				)
			).toBe(true);
		}

		// Health payloads
		expect(
			Effect.runSync(decodeDeviceHealth(JSON.stringify({ ok: true, writable: true })))
		).toEqual({ ok: true, writable: true });
		expect(
			Effect.runSync(decodeDeviceHealth(JSON.stringify({ ok: true, writable: false })))
		).toEqual({ ok: true, writable: false });
		expect(
			Effect.runSync(
				decodeDeviceHealth(JSON.stringify({ ok: true, writable: true, writeDeadlineMs: 20_250 }))
			)
		).toEqual({ ok: true, writable: true, writeDeadlineMs: 20_250 });
		for (const writeDeadlineMs of [2_700, 810_000]) {
			expect(
				Effect.runSync(
					decodeDeviceHealth(JSON.stringify({ ok: true, writable: true, writeDeadlineMs }))
				)
			).toEqual({ ok: true, writable: true, writeDeadlineMs });
		}

		for (const badHealth of [
			{ ok: false, writable: true },
			{ ok: true },
			{ writable: true },
			// The bound is 27 OGP timeouts, so the 100..30000 ms timeout range gives 2700..810000 ms.
			{ ok: true, writable: true, writeDeadlineMs: 2_699 },
			{ ok: true, writable: true, writeDeadlineMs: 810_001 },
			{ ok: true, writable: true, writeDeadlineMs: 20_250.5 },
			{ ok: true, writable: true, writeDeadlineMs: '20250' }
		]) {
			expect(
				Either.isLeft(Effect.runSync(Effect.either(decodeDeviceHealth(JSON.stringify(badHealth)))))
			).toBe(true);
		}

		// Snapshot SSE event with optional writes notifications
		const data = encodeSnapshotBase64(Uint8Array.from({ length: 256 }, (_, index) => index));
		const withWritesWire = encodeSseEvent({
			type: 'snapshot',
			seq: 9,
			capturedAt: 1_700_000_000_500,
			data,
			writes: [
				{ address: 0x20, requested: 0x11, reported: 0x11, at: 1_700_000_000_500, client: 'tab-1' },
				{ address: 0x21, requested: 0x05, reported: 0x04, at: 1_700_000_000_501 }
			]
		});
		const withWritesData = withWritesWire.split('\n')[1].slice('data: '.length);
		expect(Effect.runSync(decodeSseEvent('snapshot', withWritesData))).toEqual({
			type: 'snapshot',
			seq: 9,
			capturedAt: 1_700_000_000_500,
			data,
			writes: [
				{ address: 0x20, requested: 0x11, reported: 0x11, at: 1_700_000_000_500, client: 'tab-1' },
				{ address: 0x21, requested: 0x05, reported: 0x04, at: 1_700_000_000_501 }
			]
		});

		expect(
			Either.isLeft(
				Effect.runSync(
					Effect.either(
						decodeSseEvent(
							'snapshot',
							JSON.stringify({
								type: 'snapshot',
								seq: 9,
								capturedAt: 1_700_000_000_500,
								data,
								writes: [{ address: 256, requested: 0, reported: 0, at: 1 }]
							})
						)
					)
				)
			)
		).toBe(true);
	});
});
