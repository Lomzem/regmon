function pad2(value: number): string {
	return value < 10 ? `0${value}` : String(value);
}

function pad3(value: number): string {
	if (value < 10) return `00${value}`;
	if (value < 100) return `0${value}`;
	return String(value);
}

function pad4(value: number): string {
	return String(value).padStart(4, '0');
}

function resolveOffsetMinutes(ms: number, offsetMinutes?: number): number {
	if (offsetMinutes !== undefined && Number.isFinite(offsetMinutes)) {
		return Math.trunc(offsetMinutes);
	}
	return -new Date(ms).getTimezoneOffset();
}

export function formatTimestampMs(ms: number): string {
	const date = new Date(ms);
	const hours = pad2(date.getHours());
	const minutes = pad2(date.getMinutes());
	const seconds = pad2(date.getSeconds());
	const millis = pad3(date.getMilliseconds());
	return `${hours}:${minutes}:${seconds}.${millis}`;
}

export function formatTimestampSec(ms: number): string {
	const date = new Date(ms);
	const hours = pad2(date.getHours());
	const minutes = pad2(date.getMinutes());
	const seconds = pad2(date.getSeconds());
	return `${hours}:${minutes}:${seconds}`;
}

export function formatIsoTimestamp(ms: number): string {
	return new Date(ms).toISOString();
}

export function formatLocalIsoTimestamp(ms: number, offsetMinutes?: number): string {
	const tzOffset = resolveOffsetMinutes(ms, offsetMinutes);
	const shifted = new Date(ms + tzOffset * 60_000);
	const year = pad4(shifted.getUTCFullYear());
	const month = pad2(shifted.getUTCMonth() + 1);
	const day = pad2(shifted.getUTCDate());
	const hours = pad2(shifted.getUTCHours());
	const minutes = pad2(shifted.getUTCMinutes());
	const seconds = pad2(shifted.getUTCSeconds());
	const millis = pad3(shifted.getUTCMilliseconds());
	const sign = tzOffset >= 0 ? '+' : '-';
	const absOffset = Math.abs(tzOffset);
	const offsetHours = pad2(Math.floor(absOffset / 60));
	const offsetMins = pad2(absOffset % 60);
	return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${millis}${sign}${offsetHours}:${offsetMins}`;
}

export function formatFilenameTimestamp(ms: number, offsetMinutes?: number): string {
	const tzOffset = resolveOffsetMinutes(ms, offsetMinutes);
	const shifted = new Date(ms + tzOffset * 60_000);
	const year = pad4(shifted.getUTCFullYear());
	const month = pad2(shifted.getUTCMonth() + 1);
	const day = pad2(shifted.getUTCDate());
	const hours = pad2(shifted.getUTCHours());
	const minutes = pad2(shifted.getUTCMinutes());
	const seconds = pad2(shifted.getUTCSeconds());
	return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}
