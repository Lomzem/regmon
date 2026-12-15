import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RegisterDumpAssembler } from './dump';

function row(offset: number, value = offset): string {
	const bytes = Array.from({ length: 16 }, (_, index) =>
		((value + index) & 0xff).toString(16).padStart(2, '0')
	).join(' ');
	return `${offset.toString(16).padStart(2, '0')}: ${bytes}`;
}

describe('RegisterDumpAssembler', () => {
	it('assembles rows arriving in arbitrary chunks and order', () => {
		const assembler = new RegisterDumpAssembler();
		const text = [
			'register dump',
			'----------------',
			...Array.from({ length: 16 }, (_, index) => row((15 - index) * 16)),
			'prompt>'
		].join('\r\n');
		const snapshots = [
			...assembler.push(text.slice(0, 37)),
			...assembler.push(text.slice(37, 143)),
			...assembler.push(text.slice(143) + '\r'),
			...assembler.push('\n')
		];

		expect(snapshots).toHaveLength(1);
		expect(Array.from(snapshots[0])).toEqual(Array.from({ length: 256 }, (_, index) => index));
	});

	it('uses the latest duplicate row and ignores malformed row-like lines', () => {
		const assembler = new RegisterDumpAssembler();
		const malformedOnly = [
			row(0x00, 0xaa),
			'01: ' + '00 '.repeat(15) + '00',
			'20: ' + '00 '.repeat(15),
			'30: ' + '00 '.repeat(16) + '00',
			'40: ' + '00 '.repeat(15) + 'gg',
			row(0x00, 0x00),
			row(0x10),
			...Array.from({ length: 11 }, (_, i) => row((i + 5) * 16))
		];

		expect(assembler.push(malformedOnly.join('\n') + '\n')).toEqual([]);

		const snapshots = assembler.push([row(0x20), row(0x30), row(0x40)].join('\n') + '\n');

		expect(snapshots).toHaveLength(1);
		expect(Array.from(snapshots[0])).toEqual(Array.from({ length: 256 }, (_, i) => i));
	});

	it('returns every complete snapshot contained in one chunk', () => {
		const assembler = new RegisterDumpAssembler();
		const dump = (base: number) =>
			Array.from({ length: 16 }, (_, index) => row(index * 16, base)).join('\n') + '\n';

		const snapshots = assembler.push(dump(0x10) + 'read all\n' + dump(0x80));

		expect(snapshots).toHaveLength(2);
		expect(snapshots[0][0]).toBe(0x10);
		expect(snapshots[1][0]).toBe(0x80);
	});

	it('waits for all 16 terminated rows before emitting a snapshot', () => {
		const assembler = new RegisterDumpAssembler();
		const lines = Array.from({ length: 16 }, (_, index) => row(index * 16));

		expect(assembler.push(lines.slice(0, 15).join('\n') + '\n')).toEqual([]);
		expect(assembler.push(lines[15])).toEqual([]);

		const snapshots = assembler.push('\n');
		expect(snapshots).toHaveLength(1);
		expect(Array.from(snapshots[0])).toEqual(Array.from({ length: 256 }, (_, index) => index));
	});

	it.each([
		{
			file: 'examples/example_uart.txt',
			sentinels: [
				[0x00, 0x2e],
				[0x05, 0x10],
				[0x0d, 0x78],
				[0x49, 0x80],
				[0x4f, 0x21],
				[0xbf, 0x98],
				[0xc0, 0x3a],
				[0xcf, 0xe8],
				[0xf1, 0x5a],
				[0xf4, 0x0a],
				[0xff, 0x00]
			] as const
		},
		{
			file: 'examples/fpgara_output.txt',
			sentinels: [
				[0x00, 0x2e],
				[0x02, 0x07],
				[0x07, 0x43],
				[0x10, 0x83],
				[0x1a, 0xaa],
				[0x1f, 0x08],
				[0x50, 0x9f],
				[0x53, 0xff],
				[0xa0, 0x9f],
				[0xa1, 0x25],
				[0xf1, 0x5a],
				[0xf4, 0x0a],
				[0xff, 0x00]
			] as const
		}
	])('parses real UART fixture $file', ({ file, sentinels }) => {
		const text = readFileSync(resolve(process.cwd(), file), 'utf8');
		const assembler = new RegisterDumpAssembler();
		const snapshots = assembler.push(`${text}\n`);

		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]).toHaveLength(256);
		for (const [address, expected] of sentinels) {
			expect(snapshots[0][address]).toBe(expected);
		}
	});
});
