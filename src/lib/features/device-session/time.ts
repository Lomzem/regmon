function pad2(value: number): string {
	return value < 10 ? `0${value}` : String(value);
}

function pad3(value: number): string {
	if (value < 10) return `00${value}`;
	if (value < 100) return `0${value}`;
	return String(value);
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
