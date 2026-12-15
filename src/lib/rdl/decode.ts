import type { EnumValue, Register, RegisterField, RegisterMap } from './types';

export type DecodedField = {
	readonly field: RegisterField;
	readonly value: number;
	readonly enumValue?: EnumValue;
};

export type DecodedRegister = {
	readonly register: Register;
	readonly value: number;
	readonly fields: readonly DecodedField[];
};

function decodeRegister(register: Register, byte: number): DecodedRegister {
	const value = byte & 0xff;
	return {
		register,
		value,
		fields: register.fields.map((field) => {
			const fieldValue = (value & field.mask) >>> field.lowBit;
			const enumValue = field.encode?.values.find((candidate) => candidate.value === fieldValue);
			return {
				field,
				value: fieldValue,
				enumValue
			};
		})
	};
}

export function decodeRegisterMap(
	registerMap: RegisterMap,
	address: number,
	byte: number
): DecodedRegister | undefined {
	const register = registerMap.registers.find((candidate) => candidate.address === address);
	return register && decodeRegister(register, byte);
}
