import {
	REGISTER_COLUMN_COUNT,
	REGISTER_COUNT,
	REGISTER_ROW_COUNT,
	type RegisterSnapshot
} from './register-values';

export const MAX_PENDING_LINE_LENGTH = 4096 as const;

const ROW_PATTERN = /^\s*([0-9a-fA-F]{2}):\s*([0-9a-fA-F]{2}(?:\s+[0-9a-fA-F]{2}){15})\s*$/;
const HEADER_PATTERN =
	/^\s*00\s+01\s+02\s+03\s+04\s+05\s+06\s+07\s+08\s+09\s+0a\s+0b\s+0c\s+0d\s+0e\s+0f\s*$/i;
const SEPARATOR_PATTERN = /^\s*-{16,}\s*$/;

export interface ParsedRegisterRow {
	readonly offset: number;
	readonly bytes: Uint8Array;
}

export interface RegisterDumpAssemblerOptions {
	readonly requireStartRow0?: boolean;
}

export function parseRegisterDumpRow(line: string): ParsedRegisterRow | null {
	const match = ROW_PATTERN.exec(line);
	if (!match) return null;

	const offset = Number.parseInt(match[1], 16);
	if (offset % REGISTER_COLUMN_COUNT !== 0) return null;

	const tokens = match[2].split(/\s+/);
	const bytes = new Uint8Array(REGISTER_COLUMN_COUNT);
	for (let index = 0; index < REGISTER_COLUMN_COUNT; index += 1) {
		bytes[index] = Number.parseInt(tokens[index], 16);
	}
	return { offset, bytes };
}

function findLineBreak(chunk: string, from: number): number {
	for (let index = from; index < chunk.length; index += 1) {
		const code = chunk.charCodeAt(index);
		if (code === 10 || code === 13) return index;
	}
	return -1;
}

export class RegisterDumpAssembler {
	private buffer = '';
	private overflowed = false;
	private pendingCr = false;
	private sawRow = false;
	private readonly rows = new Map<number, Uint8Array>();
	private readonly requireStartRow0: boolean;

	constructor(options: RegisterDumpAssemblerOptions = {}) {
		this.requireStartRow0 = options.requireStartRow0 ?? false;
	}

	push(chunk: string): RegisterSnapshot[] {
		if (chunk.length === 0) return [];
		const snapshots: RegisterSnapshot[] = [];
		let cursor = this.consumePendingLf(chunk);

		while (cursor < chunk.length) {
			const breakIndex = findLineBreak(chunk, cursor);
			if (breakIndex === -1) {
				this.appendPending(chunk.slice(cursor));
				break;
			}
			this.finishLine(chunk.slice(cursor, breakIndex), snapshots);
			cursor = this.advancePastLineBreak(chunk, breakIndex);
		}

		return snapshots;
	}

	receivedRowCount(): number {
		return this.rows.size;
	}

	hasParsedRow(): boolean {
		return this.sawRow;
	}

	missingRows(): number[] {
		const missing: number[] = [];
		for (let row = 0; row < REGISTER_ROW_COUNT; row += 1) {
			const offset = row * REGISTER_COLUMN_COUNT;
			if (!this.rows.has(offset)) missing.push(offset);
		}
		return missing;
	}

	reset(): void {
		this.buffer = '';
		this.overflowed = false;
		this.pendingCr = false;
		this.sawRow = false;
		this.rows.clear();
	}

	private consumePendingLf(chunk: string): number {
		if (!this.pendingCr) return 0;
		this.pendingCr = false;
		return chunk.charCodeAt(0) === 10 ? 1 : 0;
	}

	private advancePastLineBreak(chunk: string, breakIndex: number): number {
		if (chunk.charCodeAt(breakIndex) !== 13) return breakIndex + 1;
		if (breakIndex + 1 >= chunk.length) {
			this.pendingCr = true;
			return breakIndex + 1;
		}
		return chunk.charCodeAt(breakIndex + 1) === 10 ? breakIndex + 2 : breakIndex + 1;
	}

	private appendPending(segment: string): void {
		if (this.overflowed) return;
		if (this.buffer.length + segment.length > MAX_PENDING_LINE_LENGTH) {
			this.buffer = '';
			this.overflowed = true;
			return;
		}
		this.buffer += segment;
	}

	private finishLine(segment: string, snapshots: RegisterSnapshot[]): void {
		if (this.overflowed) {
			this.overflowed = false;
			this.buffer = '';
			return;
		}
		if (this.buffer.length + segment.length > MAX_PENDING_LINE_LENGTH) {
			this.buffer = '';
			return;
		}
		const line = this.buffer.length === 0 ? segment : this.buffer + segment;
		this.buffer = '';
		this.consumeLine(line, snapshots);
	}

	private consumeLine(line: string, snapshots: RegisterSnapshot[]): void {
		if (HEADER_PATTERN.test(line) || SEPARATOR_PATTERN.test(line)) {
			if (this.rows.size > 0) this.rows.clear();
			return;
		}
		const parsed = parseRegisterDumpRow(line);
		if (!parsed) return;

		if (parsed.offset === 0 && this.rows.size > 0) {
			this.rows.clear();
		}
		if (this.requireStartRow0 && this.rows.size === 0 && parsed.offset !== 0) {
			return;
		}

		this.sawRow = true;
		this.rows.set(parsed.offset, parsed.bytes);
		if (this.rows.size !== REGISTER_ROW_COUNT) return;

		const snapshot = new Uint8Array(REGISTER_COUNT);
		for (const [rowOffset, row] of this.rows) snapshot.set(row, rowOffset);
		snapshots.push(snapshot);
		this.rows.clear();
	}
}
