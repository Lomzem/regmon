export const REGISTER_COUNT = 0x100;
export const ROW_SIZE = 0x10;

export type RegisterSnapshot = Uint8Array;

export function formatHexByte(value: number): string {
	return (value & 0xff).toString(16).padStart(2, '0').toUpperCase();
}
