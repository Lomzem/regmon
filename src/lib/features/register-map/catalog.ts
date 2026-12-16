import Fuse, { type FuseResultMatch } from 'fuse.js';
import {
	HEX_256,
	REGISTER_COUNT,
	formatHexAddress,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import type {
	EnumDefinition,
	FieldDefinition,
	RegisterCatalog,
	RegisterDefinition,
	SearchHit
} from './records';

type SearchDocument = {
	readonly address: number;
	readonly hexAddress: string;
	readonly hexByte: string;
	readonly name: string;
	readonly displayName: string;
	readonly description: string;
	readonly fieldNames: readonly string[];
	readonly fieldDescriptions: readonly string[];
};

const DEFAULT_SEARCH_LIMIT = 20;
const PREFIXED_HEX_RE = /^0[xX]([0-9a-fA-F]{1,2})$/;
const STRICT_HEX_PAIR_RE = /^(?=.*[a-fA-F])[0-9a-fA-F]{2}$/;
const DECIMAL_RE = /^[0-9]{1,3}$/;

function parseExactAddress(query: string): number | null {
	const prefixedHex = PREFIXED_HEX_RE.exec(query);
	if (prefixedHex) return Number.parseInt(prefixedHex[1], 16);
	if (STRICT_HEX_PAIR_RE.test(query)) return Number.parseInt(query, 16);
	if (!DECIMAL_RE.test(query)) return null;
	const decimal = Number.parseInt(query, 10);
	return isValidRegisterAddress(decimal) ? decimal : null;
}

function buildBitOwners(fields: readonly FieldDefinition[]): readonly number[] {
	const owners = [-1, -1, -1, -1, -1, -1, -1, -1];
	for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
		const field = fields[fieldIndex];
		assignFieldBits(owners, fieldIndex, field.lowBit, field.highBit);
	}
	return owners;
}

function assignFieldBits(
	owners: number[],
	fieldIndex: number,
	lowBit: number,
	highBit: number
): void {
	const start = Math.max(0, lowBit);
	const end = Math.min(7, highBit);
	for (let bit = start; bit <= end; bit += 1) {
		if (owners[bit] === -1) owners[bit] = fieldIndex;
	}
}

function buildEnumLookup(encode: EnumDefinition): ReadonlyMap<number, string> {
	const lookup = new Map<number, string>();
	for (const entry of encode.entries) {
		lookup.set(entry.value, entry.name);
	}
	return lookup;
}

function indexRegisterEnums(
	register: RegisterDefinition,
	enumLookupByField: Map<FieldDefinition, ReadonlyMap<number, string>>
): void {
	for (const field of register.fields) {
		if (!field.encode) continue;
		enumLookupByField.set(field, buildEnumLookup(field.encode));
	}
}

function createSearchDocument(
	address: number,
	register: RegisterDefinition | null
): SearchDocument {
	return {
		address,
		hexAddress: formatHexAddress(address),
		hexByte: HEX_256[address],
		name: register?.name ?? '',
		displayName: register?.displayName ?? '',
		description: register?.description ?? '',
		fieldNames: register ? register.fields.map((field) => field.name) : [],
		fieldDescriptions: register ? register.fields.map((field) => field.description ?? '') : []
	};
}

function resolveMatchedField(
	register: RegisterDefinition | null,
	matches: readonly FuseResultMatch[] | undefined
): string | null {
	if (!register || !matches) return null;
	for (const match of matches) {
		const isFieldMatch = match.key === 'fieldNames' || match.key === 'fieldDescriptions';
		if (isFieldMatch && match.refIndex !== undefined) {
			return register.fields[match.refIndex]?.name ?? null;
		}
	}
	return null;
}

function defaultSearchHits(
	registers: readonly RegisterDefinition[],
	limit: number
): readonly SearchHit[] {
	if (registers.length > 0) {
		const count = Math.min(limit, registers.length);
		const hits: SearchHit[] = [];
		for (let index = 0; index < count; index += 1) {
			const register = registers[index];
			hits.push({ address: register.address, name: register.name, matchedField: null });
		}
		return hits;
	}
	const count = Math.min(limit, REGISTER_COUNT);
	const hits: SearchHit[] = [];
	for (let address = 0; address < count; address += 1) {
		hits.push({ address, name: null, matchedField: null });
	}
	return hits;
}

export function buildRegisterCatalog(
	registers: readonly RegisterDefinition[],
	revision: number
): RegisterCatalog {
	const byAddress = Array<RegisterDefinition | null>(REGISTER_COUNT).fill(null);
	const bitOwnersByAddress = Array<readonly number[] | null>(REGISTER_COUNT).fill(null);
	const enumLookupByField = new Map<FieldDefinition, ReadonlyMap<number, string>>();
	const mappedRegisters: RegisterDefinition[] = [];

	for (const register of registers) {
		if (!isValidRegisterAddress(register.address) || byAddress[register.address] !== null) {
			continue;
		}
		byAddress[register.address] = register;
		bitOwnersByAddress[register.address] = buildBitOwners(register.fields);
		indexRegisterEnums(register, enumLookupByField);
		mappedRegisters.push(register);
	}

	mappedRegisters.sort((left, right) => left.address - right.address);

	const documents: SearchDocument[] = Array.from({ length: REGISTER_COUNT }, (_, address) =>
		createSearchDocument(address, byAddress[address])
	);

	const fuse = new Fuse(documents, {
		includeMatches: true,
		ignoreLocation: true,
		threshold: 0.35,
		keys: [
			{ name: 'name', weight: 4 },
			{ name: 'displayName', weight: 3 },
			{ name: 'fieldNames', weight: 3 },
			{ name: 'hexAddress', weight: 2 },
			{ name: 'hexByte', weight: 1.5 },
			{ name: 'description', weight: 1 },
			{ name: 'fieldDescriptions', weight: 1 }
		]
	});

	function register(address: number): RegisterDefinition | null {
		return isValidRegisterAddress(address) ? byAddress[address] : null;
	}

	function search(query: string, limit = DEFAULT_SEARCH_LIMIT): readonly SearchHit[] {
		if (limit <= 0) return [];
		const trimmed = query.trim();
		if (trimmed.length === 0) return defaultSearchHits(mappedRegisters, limit);

		const hits: SearchHit[] = [];
		const seen = new Set<number>();
		const exactAddress = parseExactAddress(trimmed);
		if (exactAddress !== null) {
			seen.add(exactAddress);
			hits.push({
				address: exactAddress,
				name: byAddress[exactAddress]?.name ?? null,
				matchedField: null
			});
		}

		if (hits.length >= limit) return hits;

		const results = fuse.search(trimmed, { limit: limit + 1 });
		for (const result of results) {
			const address = result.item.address;
			if (seen.has(address)) continue;
			seen.add(address);
			const matchedRegister = byAddress[address];
			hits.push({
				address,
				name: matchedRegister?.name ?? null,
				matchedField: resolveMatchedField(matchedRegister, result.matches)
			});
			if (hits.length >= limit) break;
		}

		return hits;
	}

	return {
		revision,
		byAddress,
		mappedCount: mappedRegisters.length,
		bitOwnersByAddress,
		enumLookupByField,
		register,
		search
	};
}

export const EMPTY_CATALOG: RegisterCatalog = buildRegisterCatalog([], 0);
