export type EnumEntry = {
	readonly name: string;
	readonly value: number;
	readonly displayName?: string;
	readonly description?: string;
};

export type EnumDefinition = {
	readonly name: string;
	readonly entries: readonly EnumEntry[];
};

export type FieldDefinition = {
	readonly name: string;
	readonly displayName?: string;
	readonly description?: string;
	readonly lowBit: number;
	readonly highBit: number;
	readonly width: number;
	readonly mask: number;
	readonly softwareAccess?: string;
	readonly reset?: number;
	readonly encode?: EnumDefinition;
};

export type RegisterDefinition = {
	readonly name: string;
	readonly displayName?: string;
	readonly description?: string;
	readonly address: number;
	readonly width: 8;
	readonly softwareAccess?: string;
	readonly reset?: number;
	readonly fields: readonly FieldDefinition[];
};

export type BitOwner = {
	readonly bit: number;
	readonly fieldIndex: number;
	readonly fieldName: string | null;
};

export type SearchHit = {
	readonly address: number;
	readonly name: string | null;
	readonly matchedField: string | null;
};

export type DecodedField = {
	readonly field: FieldDefinition;
	readonly value: number | null;
	readonly hexValue: string | null;
	readonly enumName: string | null;
	readonly displayValue: string | null;
	readonly previousValue: number | null;
	readonly previousHexValue: string | null;
	readonly previousEnumName: string | null;
	readonly previousDisplayValue: string | null;
	readonly changed: boolean;
};

export type DecodedRegister = {
	readonly address: number;
	readonly hexAddress: string;
	readonly register: RegisterDefinition | null;
	readonly byte: number | null;
	readonly previousByte: number | null;
	readonly hex: string | null;
	readonly dec: number | null;
	readonly bin: string | null;
	readonly bits: readonly boolean[] | null;
	readonly changedBits: number;
	readonly bitOwners: readonly BitOwner[];
	readonly fields: readonly DecodedField[];
};

export type RegisterCatalog = {
	readonly revision: number;
	readonly byAddress: readonly (RegisterDefinition | null)[];
	readonly mappedCount: number;
	readonly bitOwnersByAddress: readonly (readonly number[] | null)[];
	readonly enumLookupByField: ReadonlyMap<FieldDefinition, ReadonlyMap<number, string>>;
	register(address: number): RegisterDefinition | null;
	search(query: string, limit?: number): readonly SearchHit[];
};

export type PersistedRegisterMap = {
	readonly source: string;
	readonly fileName: string;
};
