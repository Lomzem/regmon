import {
	formatHexAddress,
	formatHexByte,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import type {
	BitOwner,
	DecodedField,
	DecodedRegister,
	RegisterCatalog,
	RegisterDefinition
} from './records';

const UNOWNED_BIT_OWNERS: readonly BitOwner[] = [
	{ bit: 7, fieldIndex: -1, fieldName: null },
	{ bit: 6, fieldIndex: -1, fieldName: null },
	{ bit: 5, fieldIndex: -1, fieldName: null },
	{ bit: 4, fieldIndex: -1, fieldName: null },
	{ bit: 3, fieldIndex: -1, fieldName: null },
	{ bit: 2, fieldIndex: -1, fieldName: null },
	{ bit: 1, fieldIndex: -1, fieldName: null },
	{ bit: 0, fieldIndex: -1, fieldName: null }
];

function buildDecodedBitOwners(
	register: RegisterDefinition | null,
	ownerIndices: readonly number[] | null
): readonly BitOwner[] {
	if (!register || !ownerIndices) return UNOWNED_BIT_OWNERS;
	const owners: BitOwner[] = [];
	for (let bit = 7; bit >= 0; bit -= 1) {
		const fieldIndex = ownerIndices[bit] ?? -1;
		const fieldName = fieldIndex >= 0 ? (register.fields[fieldIndex]?.name ?? null) : null;
		owners.push({ bit, fieldIndex, fieldName });
	}
	return owners;
}

function decodeBits(byte: number): readonly boolean[] {
	return [
		(byte & 0x80) !== 0,
		(byte & 0x40) !== 0,
		(byte & 0x20) !== 0,
		(byte & 0x10) !== 0,
		(byte & 0x08) !== 0,
		(byte & 0x04) !== 0,
		(byte & 0x02) !== 0,
		(byte & 0x01) !== 0
	];
}

export function formatFieldValue(value: number, width: number): string {
	if (width === 1) return String(value);
	const digits = Math.max(1, Math.ceil(width / 4));
	return `0x${value.toString(16).toUpperCase().padStart(digits, '0')}`;
}

function decodeFieldsWithoutByte(register: RegisterDefinition | null): readonly DecodedField[] {
	if (!register) return [];
	return register.fields.map((field) => ({
		field,
		value: null,
		hexValue: null,
		enumName: null,
		displayValue: null,
		previousValue: null,
		previousHexValue: null,
		previousEnumName: null,
		previousDisplayValue: null,
		changed: false
	}));
}

function decodeFieldsWithByte(
	catalog: RegisterCatalog,
	register: RegisterDefinition | null,
	byte: number,
	previousByte: number | null
): readonly DecodedField[] {
	if (!register) return [];
	return register.fields.map((field) => {
		const enumLookup = catalog.enumLookupByField.get(field);
		const value = (byte & field.mask) >>> field.lowBit;
		const hexValue = formatFieldValue(value, field.width);
		const enumName = enumLookup?.get(value) ?? null;
		const displayValue = enumName ?? hexValue;

		const previousValue =
			previousByte === null ? null : (previousByte & field.mask) >>> field.lowBit;
		const previousHexValue =
			previousValue === null ? null : formatFieldValue(previousValue, field.width);
		const previousEnumName =
			previousValue === null ? null : (enumLookup?.get(previousValue) ?? null);
		const previousDisplayValue = previousEnumName ?? previousHexValue;
		const changed = previousValue !== null && previousValue !== value;

		return {
			field,
			value,
			hexValue,
			enumName,
			displayValue,
			previousValue,
			previousHexValue,
			previousEnumName,
			previousDisplayValue,
			changed
		};
	});
}

export function decodeRegister(
	catalog: RegisterCatalog,
	address: number,
	byte: number | null,
	previousByte: number | null
): DecodedRegister {
	const register = catalog.register(address);
	const ownerIndices = isValidRegisterAddress(address) ? catalog.bitOwnersByAddress[address] : null;
	const bitOwners = buildDecodedBitOwners(register, ownerIndices);
	const hexAddress = formatHexAddress(address);
	const normalizedPrevious = previousByte === null ? null : previousByte & 0xff;

	if (byte === null) {
		return {
			address,
			hexAddress,
			register,
			byte: null,
			previousByte: normalizedPrevious,
			hex: null,
			dec: null,
			bin: null,
			bits: null,
			changedBits: 0,
			bitOwners,
			fields: decodeFieldsWithoutByte(register)
		};
	}

	const normalizedByte = byte & 0xff;
	const changedBits = normalizedPrevious === null ? 0 : normalizedByte ^ normalizedPrevious;

	return {
		address,
		hexAddress,
		register,
		byte: normalizedByte,
		previousByte: normalizedPrevious,
		hex: `0x${formatHexByte(normalizedByte)}`,
		dec: normalizedByte,
		bin: normalizedByte.toString(2).padStart(8, '0'),
		bits: decodeBits(normalizedByte),
		changedBits,
		bitOwners,
		fields: decodeFieldsWithByte(catalog, register, normalizedByte, normalizedPrevious)
	};
}
