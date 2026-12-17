import { formatHexByte } from '$lib/contracts/register-values';
import type { RegisterEventCause, RegisterEventEntry } from '$lib/features/device-session';

const HEX_INPUT_RE = /^(?:0[xX])?([0-9a-fA-F]{1,2})$/;
const DEC_INPUT_RE = /^(\d{1,3})$/;
const BIN_INPUT_RE = /^([01]{1,8})$/;
const FIELD_HEX_RE = /^(?:0[xX])?([0-9a-fA-F]+)$/;

export function parseHexByteInput(raw: string): number | null {
	const match = HEX_INPUT_RE.exec(raw.trim());
	if (!match) return null;
	return Number.parseInt(match[1], 16);
}

export function parseDecByteInput(raw: string): number | null {
	const match = DEC_INPUT_RE.exec(raw.trim());
	if (!match) return null;
	const value = Number.parseInt(match[1], 10);
	return value >= 0 && value <= 255 ? value : null;
}

export function parseBinByteInput(raw: string): number | null {
	const compact = raw.replace(/[\s_]+/g, '');
	const match = BIN_INPUT_RE.exec(compact);
	if (!match) return null;
	return Number.parseInt(match[1], 2);
}

export function parseFieldValueInput(raw: string, width: number): number | null {
	const trimmed = raw.trim();
	const match = FIELD_HEX_RE.exec(trimmed);
	if (!match) return null;
	const value = Number.parseInt(match[1], 16);
	const max = (1 << width) - 1;
	return value >= 0 && value <= max ? value : null;
}

export function formatSpacedBin(byte: number): string {
	const bin = (byte & 0xff).toString(2).padStart(8, '0');
	return `${bin.slice(0, 4)} ${bin.slice(4)}`;
}

export function formatEventCauseGlyph(cause: RegisterEventCause): string {
	switch (cause) {
		case 'write':
			return '✎';
		case 'remote-write':
			return '↗';
		case 'write-mismatch':
			return '≠';
		case 'write-error':
			return '!';
		case 'poll':
			return '';
	}
}

export function formatHistoryTransition(entry: RegisterEventEntry): string {
	if (entry.cause === 'write-error') {
		const req = entry.requested !== undefined ? `0x${formatHexByte(entry.requested)}` : '--';
		return entry.detail ? `${req} ${entry.detail}` : req;
	}
	const from = entry.from >= 0 ? `0x${formatHexByte(entry.from)}` : '--';
	const to = entry.to >= 0 ? `0x${formatHexByte(entry.to)}` : '--';
	return `${from} → ${to}`;
}
