import {
	formatHexAddress,
	formatHexByte,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import type {
	BitOwner,
	DecodedField,
	DecodedRegister,
	FieldDefinition,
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

function effectiveAccess(register: RegisterDefinition, field: FieldDefinition): string | undefined {
	return (field.softwareAccess ?? register.softwareAccess)?.toLowerCase();
}

function findMaxEnumLabel(field: FieldDefinition): string | null {
	const entries = field.encode?.entries;
	if (!entries || entries.length === 0) return null;
	let longest = entries[0].name;
	for (let index = 1; index < entries.length; index += 1) {
		if (entries[index].name.length > longest.length) {
			longest = entries[index].name;
		}
	}
	return longest;
}

function computeAccessBitMasks(
	register: RegisterDefinition | null,
	ownerIndices: readonly number[] | null
): { readonly readOnlyBitMask: number; readonly writeOnlyBitMask: number } {
	if (!register) return { readOnlyBitMask: 0, writeOnlyBitMask: 0 };
	const regSw = register.softwareAccess?.toLowerCase();
	let readOnlyBitMask = 0;
	let writeOnlyBitMask = 0;

	for (let bit = 0; bit < 8; bit += 1) {
		const ownerIndex = ownerIndices?.[bit] ?? -1;
		const owner = ownerIndex >= 0 ? register.fields[ownerIndex] : undefined;
		const sw = owner ? effectiveAccess(register, owner) : regSw;
		if (sw === 'r') readOnlyBitMask |= 1 << bit;
		else if (sw === 'w') writeOnlyBitMask |= 1 << bit;
	}

	return { readOnlyBitMask, writeOnlyBitMask };
}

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

export function computeWriteEditMask(
	draft: number,
	current: number | null,
	writeOnlyBitMask: number,
	readOnlyBitMask = 0
): number {
	const editableMask = ~(writeOnlyBitMask | readOnlyBitMask) & 0xff;
	if (current === null) return editableMask;
	return (draft ^ current) & editableMask & 0xff;
}

export function maskWritableDraft(
	draft: number,
	current: number | null,
	readOnlyBitMask: number
): number {
	const normalized = draft & 0xff;
	if (current === null || readOnlyBitMask === 0) return normalized;
	const roMask = readOnlyBitMask & 0xff;
	return (normalized & ~roMask) | (current & roMask);
}

function decodeFieldsWithoutByte(register: RegisterDefinition | null): readonly DecodedField[] {
	if (!register) return [];
	return register.fields.map((field) => {
		const sw = effectiveAccess(register, field);
		return {
			field,
			value: null,
			hexValue: null,
			enumName: null,
			displayValue: null,
			baselineValue: null,
			baselineHexValue: null,
			baselineEnumName: null,
			baselineDisplayValue: null,
			changed: false,
			readOnly: sw === 'r',
			writeOnly: sw === 'w',
			maxEnumLabel: findMaxEnumLabel(field)
		};
	});
}

function decodeFieldsWithByte(
	catalog: RegisterCatalog,
	register: RegisterDefinition | null,
	byte: number,
	baselineByte: number | null
): readonly DecodedField[] {
	if (!register) return [];
	return register.fields.map((field) => {
		const enumLookup = catalog.enumLookupByField.get(field);
		const value = (byte & field.mask) >>> field.lowBit;
		const hexValue = formatFieldValue(value, field.width);
		const enumName = enumLookup?.get(value) ?? null;
		const displayValue = enumName ?? hexValue;

		const baselineValue =
			baselineByte === null ? null : (baselineByte & field.mask) >>> field.lowBit;
		const baselineHexValue =
			baselineValue === null ? null : formatFieldValue(baselineValue, field.width);
		const baselineEnumName =
			baselineValue === null ? null : (enumLookup?.get(baselineValue) ?? null);
		const baselineDisplayValue = baselineEnumName ?? baselineHexValue;
		const changed = baselineValue !== null && baselineValue !== value;
		const sw = effectiveAccess(register, field);

		return {
			field,
			value,
			hexValue,
			enumName,
			displayValue,
			baselineValue,
			baselineHexValue,
			baselineEnumName,
			baselineDisplayValue,
			changed,
			readOnly: sw === 'r',
			writeOnly: sw === 'w',
			maxEnumLabel: findMaxEnumLabel(field)
		};
	});
}

export function decodeRegister(
	catalog: RegisterCatalog,
	address: number,
	byte: number | null,
	baselineByte: number | null
): DecodedRegister {
	const register = catalog.register(address);
	const ownerIndices = isValidRegisterAddress(address) ? catalog.bitOwnersByAddress[address] : null;
	const bitOwners = buildDecodedBitOwners(register, ownerIndices);
	const hexAddress = formatHexAddress(address);
	const normalizedBaseline = baselineByte === null ? null : baselineByte & 0xff;
	const { readOnlyBitMask, writeOnlyBitMask } = computeAccessBitMasks(register, ownerIndices);
	const readOnly = register !== null && readOnlyBitMask === 0xff;

	if (byte === null) {
		return {
			address,
			hexAddress,
			register,
			byte: null,
			baselineByte: normalizedBaseline,
			hex: null,
			dec: null,
			bin: null,
			bits: null,
			diffBitMask: 0,
			readOnly,
			readOnlyBitMask,
			writeOnlyBitMask,
			bitOwners,
			fields: decodeFieldsWithoutByte(register)
		};
	}

	const normalizedByte = byte & 0xff;
	const diffBitMask = normalizedBaseline === null ? 0 : normalizedByte ^ normalizedBaseline;

	return {
		address,
		hexAddress,
		register,
		byte: normalizedByte,
		baselineByte: normalizedBaseline,
		hex: `0x${formatHexByte(normalizedByte)}`,
		dec: normalizedByte,
		bin: normalizedByte.toString(2).padStart(8, '0'),
		bits: decodeBits(normalizedByte),
		diffBitMask,
		readOnly,
		readOnlyBitMask,
		writeOnlyBitMask,
		bitOwners,
		fields: decodeFieldsWithByte(catalog, register, normalizedByte, normalizedBaseline)
	};
}
