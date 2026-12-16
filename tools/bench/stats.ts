import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface NumericSummary {
	readonly n: number;
	readonly median: number;
	readonly p95: number;
	readonly min: number;
	readonly max: number;
	readonly samples: readonly number[];
}

const HEX_ROW_RE = /^\s*([0-9a-fA-F]{2}):\s+((?:[0-9a-fA-F]{2}\s*){16})$/;
const WORD_TOKEN_RE = /[\p{L}\p{N}]/u;

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

export function summarize(samples: readonly number[]): NumericSummary {
	if (samples.length === 0) {
		throw new Error('Cannot summarize empty sample list');
	}
	const sorted = [...samples].sort((left, right) => left - right);
	const mid = Math.floor(sorted.length / 2);
	const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
	return {
		n: sorted.length,
		median: round3(median),
		p95: round3(sorted[p95Index]),
		min: round3(sorted[0]),
		max: round3(sorted[sorted.length - 1]),
		samples: samples.map(round3)
	};
}

export function countWords(text: string): number {
	const trimmed = text.trim();
	if (trimmed.length === 0) return 0;
	return trimmed.split(/\s+/u).filter((token) => WORD_TOKEN_RE.test(token)).length;
}

export function formatHexByte(value: number): string {
	return (value & 0xff).toString(16).padStart(2, '0').toUpperCase();
}

export function formatLowerHexByte(value: number): string {
	return (value & 0xff).toString(16).padStart(2, '0');
}

export function bytesToHex(bytes: Uint8Array): string {
	let hex = '';
	for (let index = 0; index < bytes.length; index += 1) {
		hex += formatHexByte(bytes[index]);
	}
	return hex;
}

export function hexToBytes(hex: string): Uint8Array | null {
	if (!/^[0-9a-fA-F]{512}$/.test(hex)) return null;
	const bytes = new Uint8Array(256);
	for (let index = 0; index < 256; index += 1) {
		bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	}
	return bytes;
}

export function checksumBytes(bytes: Uint8Array): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < bytes.length; index += 1) {
		hash ^= bytes[index];
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash;
}

export function parseFpgaraText(text: string): Uint8Array | null {
	const rows = new Map<number, readonly number[]>();
	for (const line of text.split(/\r?\n/)) {
		const match = HEX_ROW_RE.exec(line);
		if (!match) continue;
		const rowAddress = Number.parseInt(match[1], 16);
		if (rowAddress % 16 !== 0 || rowAddress < 0 || rowAddress > 0xf0) continue;
		const values = match[2]
			.trim()
			.split(/\s+/)
			.map((token) => Number.parseInt(token, 16));
		if (values.length === 16) rows.set(rowAddress, values);
	}
	if (rows.size !== 16) return null;
	const output = new Uint8Array(256);
	for (let row = 0; row < 16; row += 1) {
		const values = rows.get(row * 16);
		if (!values) return null;
		output.set(values, row * 16);
	}
	return output;
}

export function formatFpgaraDump(bytes: Uint8Array): string {
	if (bytes.length !== 256) {
		throw new Error(`Expected 256 bytes for fpgara dump, got ${bytes.length}`);
	}
	const lines: string[] = [
		'    00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f ',
		'----------------------------------------------------'
	];
	for (let row = 0; row < 16; row += 1) {
		const offset = row * 16;
		const prefix = row % 2 === 1 ? ' ' : '';
		const cells: string[] = [];
		for (let col = 0; col < 16; col += 1) {
			cells.push(formatLowerHexByte(bytes[offset + col]));
		}
		lines.push(`${prefix}${formatLowerHexByte(offset)}: ${cells.join(' ')} `);
	}
	return `${lines.join('\n')}\n`;
}

export function loadBaseFixtureBytes(rootDir: string): {
	readonly rawText: string;
	readonly bytes: Uint8Array;
} {
	const rawText = readFileSync(join(rootDir, 'examples', 'fpgara_output.txt'), 'utf8');
	const bytes = parseFpgaraText(rawText);
	if (!bytes) {
		throw new Error('Failed to parse examples/fpgara_output.txt into 256 bytes');
	}
	return { rawText, bytes };
}

export function mutateSingleByte(base: Uint8Array, address: number, delta: number): Uint8Array {
	const next = base.slice();
	const idx = address & 0xff;
	next[idx] = (next[idx] + delta) & 0xff;
	return next;
}

export function generateRdlFixture(): string {
	const registers = Array.from(
		{ length: 256 },
		(_, index) =>
			`reg {name="Register ${index}"; desc="Performance fixture register"; field {encode=state_e;} STATE[0:0]; field {} DATA[7:1];} REG_${index} @ ${index};`
	);
	return `enum state_e { OFF = 0; ON = 1; }; addrmap bench { default regwidth = 8;\n${registers.join('\n')}\n};`;
}
