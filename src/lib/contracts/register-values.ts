export const REGISTER_COUNT = 256 as const;
export const REGISTER_ROW_COUNT = 16 as const;
export const REGISTER_COLUMN_COUNT = 16 as const;
export const SNAPSHOT_HEX_LENGTH = REGISTER_COUNT * 2;

export type RegisterSnapshot = Uint8Array;

export const HEX_256: readonly string[] = Array.from({ length: REGISTER_COUNT }, (_, value) =>
	value.toString(16).toUpperCase().padStart(2, '0')
);

const HEX_SNAPSHOT_RE = /^[0-9a-fA-F]{512}$/;

export function isValidRegisterAddress(address: number): boolean {
	return Number.isInteger(address) && address >= 0 && address < REGISTER_COUNT;
}

export function formatHexByte(value: number): string {
	return HEX_256[value & 0xff];
}

export function formatHexAddress(address: number): string {
	return `0x${HEX_256[address & 0xff]}`;
}

export function bytesToHex(bytes: Uint8Array): string {
	let hex = '';
	for (let index = 0; index < bytes.length; index += 1) {
		hex += HEX_256[bytes[index]];
	}
	return hex;
}

export function hexToBytes(hex: string): Uint8Array | null {
	if (!HEX_SNAPSHOT_RE.test(hex)) return null;
	const bytes = new Uint8Array(REGISTER_COUNT);
	for (let index = 0; index < REGISTER_COUNT; index += 1) {
		bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	}
	return bytes;
}
