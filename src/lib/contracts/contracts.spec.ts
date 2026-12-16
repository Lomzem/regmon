import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import {
	BRIDGE_ERROR_CODES,
	BRIDGE_PROTOCOL_VERSION,
	DEFAULT_ALLOWED_ORIGIN,
	decodeBridgeClientMessage,
	decodeBridgeServerMessage,
	encodeBridgeClientMessage,
	encodeBridgeServerMessage,
	isDefaultAllowedOrigin
} from './bridge-wire';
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

describe('bridge-wire v2 contract', () => {
	const validHex = bytesToHex(Uint8Array.from({ length: 256 }, (_, index) => index));

	it('decodes valid v2 client and server messages', () => {
		const snapshotReq = Effect.runSync(
			decodeBridgeClientMessage(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'req-1' })
			)
		);
		expect(snapshotReq).toEqual({ v: 2, type: 'snapshot', id: 'req-1' });

		const cancelReq = Effect.runSync(
			decodeBridgeClientMessage(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'cancel', id: 'req-1' })
			)
		);
		expect(cancelReq).toEqual({ v: 2, type: 'cancel', id: 'req-1' });

		const readyMsg = Effect.runSync(
			decodeBridgeServerMessage(
				encodeBridgeServerMessage({
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'ready',
					target: { host: '192.0.2.10', port: 5253, slot: 3 }
				})
			)
		);
		expect(readyMsg).toEqual({
			v: 2,
			type: 'ready',
			target: { host: '192.0.2.10', port: 5253, slot: 3 }
		});

		const snapshotMsg = Effect.runSync(
			decodeBridgeServerMessage(
				encodeBridgeServerMessage({
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'snapshot',
					id: 'req-1',
					bytes: validHex,
					raw: '00: 00 ...'
				})
			)
		);
		expect(snapshotMsg).toEqual({
			v: 2,
			type: 'snapshot',
			id: 'req-1',
			bytes: validHex,
			raw: '00: 00 ...'
		});

		for (const code of BRIDGE_ERROR_CODES) {
			const errorMsg = Effect.runSync(
				decodeBridgeServerMessage(
					encodeBridgeServerMessage({
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'error',
						id: 'req-1',
						code,
						message: `error:${code}`
					})
				)
			);
			expect(errorMsg).toEqual({
				v: 2,
				type: 'error',
				id: 'req-1',
				code,
				message: `error:${code}`
			});
		}
	});

	it('rejects v1 frames, bad hex lengths, invalid targets, and unknown error codes', () => {
		const invalidClientFrames = [
			'{not-json',
			JSON.stringify({ version: 1, type: 'snapshot', id: 'req-1' }),
			JSON.stringify({ v: 1, type: 'snapshot', id: 'req-1' }),
			JSON.stringify({ v: 2, type: 'snapshot', id: '   ' }),
			JSON.stringify({ v: 2, type: 'ping', id: 'req-1' })
		];
		for (const raw of invalidClientFrames) {
			expect(Either.isLeft(Effect.runSync(Effect.either(decodeBridgeClientMessage(raw))))).toBe(
				true
			);
		}

		const invalidServerFrames = [
			'{not-json',
			JSON.stringify({ version: 1, type: 'done', id: 'req-1' }),
			JSON.stringify({ v: 1, type: 'ready', target: { host: '127.0.0.1', port: 5253, slot: 3 } }),
			JSON.stringify({
				v: 2,
				type: 'ready',
				target: { host: 'bad host!', port: 5253, slot: 3 }
			}),
			JSON.stringify({
				v: 2,
				type: 'ready',
				target: { host: '127.0.0.1', port: 5253, slot: 21 }
			}),
			JSON.stringify({
				v: 2,
				type: 'snapshot',
				id: 'req-1',
				bytes: validHex.slice(0, 510),
				raw: ''
			}),
			JSON.stringify({
				v: 2,
				type: 'snapshot',
				id: 'req-1',
				bytes: `GG${validHex.slice(2)}`,
				raw: ''
			}),
			JSON.stringify({
				v: 2,
				type: 'error',
				id: 'req-1',
				code: 'unknown',
				message: 'boom'
			}),
			JSON.stringify({
				v: 2,
				type: 'error',
				id: 'req-1',
				code: 'incomplete',
				message: 'incomplete dump',
				detail: 'Connect your FPGA device now'
			}),
			JSON.stringify({
				v: 2,
				type: 'error',
				id: 'req-1',
				code: 'incomplete',
				message: 'incomplete dump',
				detail: '10/32'
			})
		];
		for (const raw of invalidServerFrames) {
			expect(Either.isLeft(Effect.runSync(Effect.either(decodeBridgeServerMessage(raw))))).toBe(
				true
			);
		}
		const detailedError = Effect.runSync(
			decodeBridgeServerMessage(
				encodeBridgeServerMessage({
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'error',
					id: 'req-2',
					code: 'incomplete',
					message: 'incomplete dump',
					detail: '10/16',
					raw: '00: 00 01\n'
				})
			)
		);
		expect(detailedError).toEqual({
			v: 2,
			type: 'error',
			id: 'req-2',
			code: 'incomplete',
			message: 'incomplete dump',
			detail: '10/16',
			raw: '00: 00 01\n'
		});
	});

	it('exposes shared default allowed origin checks', () => {
		expect(DEFAULT_ALLOWED_ORIGIN).toBe('https://lomzem.github.io');
		expect(isDefaultAllowedOrigin(DEFAULT_ALLOWED_ORIGIN)).toBe(true);
		expect(isDefaultAllowedOrigin('http://localhost:5173')).toBe(true);
		expect(isDefaultAllowedOrigin('http://127.0.0.1:4173')).toBe(true);
		expect(isDefaultAllowedOrigin('https://evil.example')).toBe(false);
		expect(isDefaultAllowedOrigin('http://localhost:5173/path')).toBe(false);
	});
});
