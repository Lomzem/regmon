import { DEFAULT_OGP_PORT } from '$lib/contracts/device-api';
import {
	REGISTER_COUNT,
	formatHexAddress,
	formatHexByte,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import {
	EVENT_MAX_GLOBAL,
	EVENT_MAX_PER_ADDRESS,
	formatFilenameTimestamp,
	formatLocalIsoTimestamp,
	type PollIntervalMs,
	type RegisterEventCause,
	type RegisterEventEntry
} from '$lib/features/device-session';
import {
	decodeRegister,
	type DecodedField,
	type RegisterCatalog
} from '$lib/features/register-map';

export type HistoryExportScope = 'register' | 'watch' | 'all';
export type HistoryExportFormat = 'csv' | 'json';

export type HistoryExportTarget =
	| {
			readonly mode: 'network';
			readonly host: string;
			readonly port: number;
			readonly slot: number;
	  }
	| {
			readonly mode: 'serial';
			readonly label: string | null;
	  }
	| null;

export interface HistoryExportRdl {
	readonly file: string;
	readonly mapped: number;
}

export interface HistoryExportChangedField {
	readonly name: string;
	readonly from: string;
	readonly to: string;
}

export interface HistoryExportEvent {
	readonly seq: number;
	readonly time: string;
	readonly address: string;
	readonly register: string | null;
	readonly watched: boolean;
	readonly cause: RegisterEventCause;
	readonly from: string | null;
	readonly to: string | null;
	readonly requested: string | null;
	readonly changedBits: string | null;
	readonly changedFields: readonly HistoryExportChangedField[];
	readonly detail: string | null;
}

export interface HistoryExportSnapshotField {
	readonly name: string;
	readonly value: number | null;
	readonly hex: string | null;
	readonly enumName: string | null;
	readonly display: string | null;
	readonly baseline: string | null;
	readonly changed: boolean;
}

export interface HistoryExportSnapshotRegister {
	readonly address: string;
	readonly register: string | null;
	readonly watched: boolean;
	readonly value: string | null;
	readonly baseline: string | null;
	readonly diff: boolean;
	readonly fields: readonly HistoryExportSnapshotField[];
}

export interface HistoryExportSnapshot {
	readonly capturedAt: string | null;
	readonly registers: readonly HistoryExportSnapshotRegister[];
}

export interface HistoryExportDocument {
	readonly version: 1;
	readonly format: 'regmon-history';
	readonly exportedAt: string;
	readonly scope: HistoryExportScope;
	readonly target: HistoryExportTarget;
	readonly pollIntervalMs: PollIntervalMs;
	readonly rdl: HistoryExportRdl | null;
	readonly baselineAt: string | null;
	readonly watches: readonly string[];
	readonly retention: {
		readonly maxGlobal: number;
		readonly maxPerAddress: number;
	};
	readonly events: readonly HistoryExportEvent[];
	readonly snapshot: HistoryExportSnapshot;
}

export interface HistoryExportInput {
	readonly scope: HistoryExportScope;
	readonly selectedAddress: number;
	readonly watches: readonly number[];
	readonly events: readonly RegisterEventEntry[];
	readonly catalog: RegisterCatalog;
	readonly rdlFileName: string | null;
	readonly target: HistoryExportTarget;
	readonly pollIntervalMs: PollIntervalMs;
	readonly hasData: boolean;
	readonly capturedAt: number | null;
	readonly baselineAt: number;
	readonly readByte: (address: number) => number | null;
	readonly readBaseline: (address: number) => number | null;
	readonly exportedAtMs?: number;
	readonly offsetMinutes?: number;
}

export interface ExportFilenameInput {
	readonly target: HistoryExportTarget;
	readonly scope: HistoryExportScope;
	readonly selectedAddress?: number;
	readonly format: HistoryExportFormat;
	readonly exportedAtMs?: number;
	readonly offsetMinutes?: number;
}

const CSV_HEADER =
	'seq,time,address,register,watched,cause,from,to,requested,changed_bits,fields,detail';
const CSV_NEEDS_QUOTE_RE = /[",\r\n]/;
const FILENAME_UNSAFE_RE = /[^A-Za-z0-9._-]+/g;

function normalizeValidByte(value: number | undefined): number | null {
	if (value === undefined || !Number.isInteger(value) || value < 0 || value > 0xff) return null;
	return value;
}

function formatOptionalByte(value: number | null): string | null {
	return value === null ? null : `0x${formatHexByte(value)}`;
}

function normalizeWatches(watches: readonly number[]): number[] {
	const unique = new Set<number>();
	for (const address of watches) {
		if (isValidRegisterAddress(address)) unique.add(address);
	}
	return Array.from(unique).sort((left, right) => left - right);
}

export function resolveScopeAddresses(
	scope: HistoryExportScope,
	selectedAddress: number,
	watches: readonly number[]
): readonly number[] {
	if (scope === 'register') {
		return isValidRegisterAddress(selectedAddress) ? [selectedAddress] : [0];
	}
	if (scope === 'watch') {
		return normalizeWatches(watches);
	}
	return Array.from({ length: REGISTER_COUNT }, (_, address) => address);
}

export function resolveScopeAddressSet(
	scope: HistoryExportScope,
	selectedAddress: number,
	watches: readonly number[]
): ReadonlySet<number> | undefined {
	if (scope === 'all') return undefined;
	return new Set(resolveScopeAddresses(scope, selectedAddress, watches));
}

function extractChangedFields(
	catalog: RegisterCatalog,
	address: number,
	fromByte: number | null,
	toByte: number | null
): readonly HistoryExportChangedField[] {
	if (fromByte === null || toByte === null) return [];
	const decoded = decodeRegister(catalog, address, toByte, fromByte);
	const changed: HistoryExportChangedField[] = [];
	for (const field of decoded.fields) {
		if (!field.changed || field.baselineDisplayValue === null || field.displayValue === null) {
			continue;
		}
		changed.push({
			name: field.field.name,
			from: field.baselineDisplayValue,
			to: field.displayValue
		});
	}
	return changed;
}

function buildExportEvent(
	entry: RegisterEventEntry,
	catalog: RegisterCatalog,
	watchSet: ReadonlySet<number>,
	offsetMinutes: number | undefined
): HistoryExportEvent {
	const fromByte = normalizeValidByte(entry.from);
	const toByte = normalizeValidByte(entry.to);
	const requestedByte = normalizeValidByte(entry.requested);
	const changedBits =
		fromByte !== null && toByte !== null ? `0x${formatHexByte(fromByte ^ toByte)}` : null;
	const register = catalog.register(entry.address);

	return {
		seq: entry.seq,
		time: formatLocalIsoTimestamp(entry.at, offsetMinutes),
		address: formatHexAddress(entry.address),
		register: register?.name ?? null,
		watched: watchSet.has(entry.address),
		cause: entry.cause,
		from: formatOptionalByte(fromByte),
		to: formatOptionalByte(toByte),
		requested: formatOptionalByte(requestedByte),
		changedBits,
		changedFields: extractChangedFields(catalog, entry.address, fromByte, toByte),
		detail: entry.detail ?? null
	};
}

function buildSnapshotField(entry: DecodedField): HistoryExportSnapshotField {
	return {
		name: entry.field.name,
		value: entry.value,
		hex: entry.hexValue,
		enumName: entry.enumName,
		display: entry.displayValue,
		baseline: entry.baselineDisplayValue,
		changed: entry.changed
	};
}

function buildSnapshotRegister(
	address: number,
	input: HistoryExportInput,
	watchSet: ReadonlySet<number>
): HistoryExportSnapshotRegister {
	const byte = input.readByte(address);
	const baseline = input.readBaseline(address);
	const decoded = decodeRegister(input.catalog, address, byte, baseline);
	return {
		address: decoded.hexAddress,
		register: decoded.register?.name ?? null,
		watched: watchSet.has(address),
		value: decoded.hex,
		baseline: formatOptionalByte(decoded.baselineByte),
		diff:
			decoded.byte !== null &&
			decoded.baselineByte !== null &&
			decoded.byte !== decoded.baselineByte,
		fields: decoded.fields.map(buildSnapshotField)
	};
}

export function buildHistoryExport(input: HistoryExportInput): HistoryExportDocument {
	const exportedAtMs = input.exportedAtMs ?? Date.now();
	const sortedWatches = normalizeWatches(input.watches);
	const watchSet = new Set(sortedWatches);
	const scopeSet = resolveScopeAddressSet(input.scope, input.selectedAddress, sortedWatches);
	const scopedAddresses = resolveScopeAddresses(input.scope, input.selectedAddress, sortedWatches);

	const events: HistoryExportEvent[] = [];
	for (const entry of input.events) {
		if (scopeSet && !scopeSet.has(entry.address)) continue;
		events.push(buildExportEvent(entry, input.catalog, watchSet, input.offsetMinutes));
	}

	const registers = input.hasData
		? scopedAddresses.map((address) => buildSnapshotRegister(address, input, watchSet))
		: [];
	const capturedAt =
		input.hasData && input.capturedAt !== null && input.capturedAt > 0
			? formatLocalIsoTimestamp(input.capturedAt, input.offsetMinutes)
			: null;

	return {
		version: 1,
		format: 'regmon-history',
		exportedAt: formatLocalIsoTimestamp(exportedAtMs, input.offsetMinutes),
		scope: input.scope,
		target: input.target,
		pollIntervalMs: input.pollIntervalMs,
		rdl: input.rdlFileName ? { file: input.rdlFileName, mapped: input.catalog.mappedCount } : null,
		baselineAt:
			input.baselineAt > 0 ? formatLocalIsoTimestamp(input.baselineAt, input.offsetMinutes) : null,
		watches: sortedWatches.map(formatHexAddress),
		retention: {
			maxGlobal: EVENT_MAX_GLOBAL,
			maxPerAddress: EVENT_MAX_PER_ADDRESS
		},
		events,
		snapshot: {
			capturedAt,
			registers
		}
	};
}

function escapeCsvCell(value: string): string {
	if (!CSV_NEEDS_QUOTE_RE.test(value)) return value;
	return `"${value.replace(/"/g, '""')}"`;
}

function formatCsvFields(fields: readonly HistoryExportChangedField[]): string {
	return fields.map((field) => `${field.name}=${field.from}->${field.to}`).join('; ');
}

export function serializeHistoryCsv(doc: HistoryExportDocument): string {
	const lines: string[] = [CSV_HEADER];
	for (const event of doc.events) {
		const row = [
			String(event.seq),
			event.time,
			event.address,
			event.register ?? '',
			event.watched ? 'true' : 'false',
			event.cause,
			event.from ?? '',
			event.to ?? '',
			event.requested ?? '',
			event.changedBits ?? '',
			formatCsvFields(event.changedFields),
			event.detail ?? ''
		];
		lines.push(row.map(escapeCsvCell).join(','));
	}
	return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function serializeHistoryJson(doc: HistoryExportDocument): string {
	return JSON.stringify(doc, null, 2);
}

function sanitizeFilenameSegment(raw: string): string {
	return raw.replace(FILENAME_UNSAFE_RE, '-').replace(/^-+|-+$/g, '');
}

function formatTargetSegment(target: HistoryExportTarget): string | null {
	if (target === null) return null;
	if (target.mode === 'serial') return 'serial';
	const host = sanitizeFilenameSegment(target.host) || 'device';
	const portSuffix = target.port !== DEFAULT_OGP_PORT ? `-p${target.port}` : '';
	return `${host}-s${target.slot}${portSuffix}`;
}

function formatScopeSegment(scope: HistoryExportScope, selectedAddress?: number): string {
	if (
		scope === 'register' &&
		selectedAddress !== undefined &&
		isValidRegisterAddress(selectedAddress)
	) {
		return formatHexAddress(selectedAddress);
	}
	return scope;
}

export function formatExportFilename(input: ExportFilenameInput): string {
	const exportedAtMs = input.exportedAtMs ?? Date.now();
	const targetSegment = formatTargetSegment(input.target);
	const scopeSegment = sanitizeFilenameSegment(
		formatScopeSegment(input.scope, input.selectedAddress)
	);
	const timestampSegment = formatFilenameTimestamp(exportedAtMs, input.offsetMinutes);
	const parts = ['regmon'];
	if (targetSegment) parts.push(targetSegment);
	parts.push(scopeSegment, timestampSegment);
	return `${parts.join('_')}.${input.format}`;
}
