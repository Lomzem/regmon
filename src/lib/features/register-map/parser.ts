import { Data, Effect } from 'effect';
import type { EnumDefinition, EnumEntry, FieldDefinition, RegisterDefinition } from './records';

type TokenKind = 'identifier' | 'number' | 'string' | 'symbol' | 'eof';

type Token = {
	readonly kind: TokenKind;
	readonly text: string;
	readonly line: number;
	readonly column: number;
};

type PropertyValue = string | number;

type Properties = Record<string, PropertyValue>;

type PendingField = Omit<FieldDefinition, 'reset' | 'encode'> & {
	readonly resetValue?: PropertyValue;
	readonly encodeValue?: PropertyValue;
	readonly enumScope: ReadonlyMap<string, EnumDefinition>;
};

type PendingRegister = Omit<RegisterDefinition, 'reset' | 'fields'> & {
	readonly resetValue?: PropertyValue;
	readonly enumScope: ReadonlyMap<string, EnumDefinition>;
	readonly fields: readonly PendingField[];
};

type AddressMapScope = {
	readonly properties: Properties;
	readonly defaults: Properties;
	readonly enums: Map<string, EnumDefinition>;
	readonly registers: PendingRegister[];
};

export type ParsedRegisterMap = {
	readonly name: string;
	readonly displayName?: string;
	readonly description?: string;
	readonly addressWidth: 8;
	readonly registers: readonly RegisterDefinition[];
};

export class ParseError extends Data.TaggedError('ParseError')<{
	readonly message: string;
	readonly line: number;
	readonly column: number;
}> {}

class ParseFailure extends Error {
	constructor(
		message: string,
		readonly line: number,
		readonly column: number
	) {
		super(message);
	}
}

const BASE_DIGITS: Readonly<Record<string, { readonly prefix: string; readonly pattern: RegExp }>> =
	{
		h: { prefix: '0x', pattern: /^[0-9a-fA-F]+$/ },
		b: { prefix: '0b', pattern: /^[01]+$/ },
		o: { prefix: '0o', pattern: /^[0-7]+$/ },
		d: { prefix: '', pattern: /^[0-9]+$/ }
	};

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isWhitespace(character: string): boolean {
	return character === ' ' || character === '\t' || character === '\r' || character === '\n';
}

function isIdentifierStart(character: string): boolean {
	return (
		(character >= 'a' && character <= 'z') ||
		(character >= 'A' && character <= 'Z') ||
		character === '_'
	);
}

function isIdentifierPart(character: string): boolean {
	return isIdentifierStart(character) || (character >= '0' && character <= '9');
}

function isNumberPart(character: string): boolean {
	return isIdentifierPart(character) || character === "'";
}

function decodeEscape(escaped: string): string {
	if (escaped === 'n') return '\n';
	if (escaped === 'r') return '\r';
	if (escaped === 't') return '\t';
	return escaped;
}

class Tokenizer {
	private offset = 0;
	private line = 1;
	private column = 1;

	constructor(private readonly source: string) {}

	tokenize(): Token[] {
		const tokens: Token[] = [];
		while (this.offset < this.source.length) {
			const token = this.nextToken();
			if (token) tokens.push(token);
		}
		tokens.push({ kind: 'eof', text: '', line: this.line, column: this.column });
		return tokens;
	}

	private advance(): string {
		const character = this.source[this.offset++] ?? '';
		if (character === '\n') {
			this.line += 1;
			this.column = 1;
		} else {
			this.column += 1;
		}
		return character;
	}

	private nextToken(): Token | undefined {
		const character = this.source[this.offset];
		if (isWhitespace(character)) {
			this.advance();
			return undefined;
		}
		if (character === '/' && this.source[this.offset + 1] === '/') {
			this.skipLineComment();
			return undefined;
		}
		if (character === '/' && this.source[this.offset + 1] === '*') {
			this.skipBlockComment();
			return undefined;
		}
		if (character === '"') return this.readString();
		if (isIdentifierStart(character)) return this.readWhile('identifier', isIdentifierPart);
		if (character >= '0' && character <= '9') return this.readWhile('number', isNumberPart);
		if ('{}[]:;=@,.'.includes(character)) {
			const startLine = this.line;
			const startColumn = this.column;
			return { kind: 'symbol', text: this.advance(), line: startLine, column: startColumn };
		}
		throw new ParseFailure(
			`Unexpected character ${JSON.stringify(character)}`,
			this.line,
			this.column
		);
	}

	private skipLineComment(): void {
		while (this.offset < this.source.length && this.advance() !== '\n') {
			continue;
		}
	}

	private skipBlockComment(): void {
		const startLine = this.line;
		const startColumn = this.column;
		this.advance();
		this.advance();
		while (
			this.offset < this.source.length &&
			!(this.source[this.offset] === '*' && this.source[this.offset + 1] === '/')
		) {
			this.advance();
		}
		if (this.offset >= this.source.length) {
			throw new ParseFailure('Unterminated block comment', startLine, startColumn);
		}
		this.advance();
		this.advance();
	}

	private readString(): Token {
		const startLine = this.line;
		const startColumn = this.column;
		this.advance();
		let value = '';
		while (this.offset < this.source.length) {
			const next = this.advance();
			if (next === '"') {
				return { kind: 'string', text: value, line: startLine, column: startColumn };
			}
			value += next === '\\' ? decodeEscape(this.advance()) : next;
		}
		throw new ParseFailure('Unterminated string', startLine, startColumn);
	}

	private readWhile(kind: 'identifier' | 'number', predicate: (ch: string) => boolean): Token {
		const startLine = this.line;
		const startColumn = this.column;
		let text = '';
		while (this.offset < this.source.length && predicate(this.source[this.offset])) {
			text += this.advance();
		}
		return { kind, text, line: startLine, column: startColumn };
	}
}

function parseVerilogNumber(text: string): number | undefined {
	const match = /^([0-9]+)'[sS]?([hHbBdDoO])([0-9a-fA-F]+)$/.exec(text);
	if (!match) return undefined;
	const width = Number.parseInt(match[1], 10);
	const spec = BASE_DIGITS[match[2].toLowerCase()];
	if (width <= 0 || !Number.isSafeInteger(width) || !spec || !spec.pattern.test(match[3])) {
		return undefined;
	}
	const value = BigInt(`${spec.prefix}${match[3]}`);
	if (value > MAX_SAFE_BIGINT) return undefined;
	if (width < 53 && value >= 1n << BigInt(width)) return undefined;
	return Number(value);
}

function parsePrefixedNumber(text: string): number | undefined {
	if (/^0[xX][0-9a-fA-F]+$/.test(text)) return Number.parseInt(text.slice(2), 16);
	if (/^0[bB][01]+$/.test(text)) return Number.parseInt(text.slice(2), 2);
	if (/^[0-9]+$/.test(text)) return Number.parseInt(text, 10);
	return undefined;
}

function numericValue(token: Token): number {
	const text = token.text.split('_').join('');
	const value = text.includes("'") ? parseVerilogNumber(text) : parsePrefixedNumber(text);
	if (value === undefined || !Number.isSafeInteger(value)) {
		throw new ParseFailure(`Invalid number '${token.text}'`, token.line, token.column);
	}
	return value;
}

function propertyText(properties: Properties, name: string): string | undefined {
	const value = properties[name];
	return typeof value === 'string' ? value : undefined;
}

function resolveEncode(
	value: PropertyValue | undefined,
	enumScope: ReadonlyMap<string, EnumDefinition>
): EnumDefinition | undefined {
	if (typeof value !== 'string') return undefined;
	return enumScope.get(value);
}

function resolveReset(
	value: PropertyValue | undefined,
	enumName: string | undefined,
	enumScope: ReadonlyMap<string, EnumDefinition>
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === 'number') return value;
	const pieces = value.split('.');
	const memberName = pieces[pieces.length - 1];
	const targetEnum =
		pieces.length > 1 ? enumScope.get(pieces[pieces.length - 2]) : enumScope.get(enumName ?? '');
	return targetEnum?.entries.find((entry) => entry.name === memberName)?.value;
}

function compareFieldsDescending(left: FieldDefinition, right: FieldDefinition): number {
	return right.highBit - left.highBit || right.lowBit - left.lowBit;
}

class Parser {
	private index = 0;
	private readonly enums = new Map<string, EnumDefinition>();
	private readonly seenAddresses = new Set<number>();
	private readonly pendingRegisters: PendingRegister[] = [];
	private mapName = '';
	private mapProperties: Properties = {};

	constructor(private readonly tokens: readonly Token[]) {}

	parse(): ParsedRegisterMap {
		while (!this.at('eof')) {
			const startIndex = this.index;
			this.parseTopLevelItem();
			if (this.index === startIndex) {
				this.fail(this.current(), `Unexpected token '${this.current().text}'`);
			}
		}
		if (!this.mapName) this.fail(this.current(), 'Expected an addrmap declaration');

		const registers = this.pendingRegisters
			.map((register) => this.finalizeRegister(register))
			.sort((left, right) => left.address - right.address);

		return {
			name: this.mapName,
			displayName: propertyText(this.mapProperties, 'name'),
			description: propertyText(this.mapProperties, 'desc'),
			addressWidth: 8,
			registers
		};
	}

	private parseTopLevelItem(): void {
		if (this.atText('}')) this.fail(this.current(), "Unexpected '}'");
		if (this.atText('property')) this.skipPropertyDeclaration();
		else if (this.atText('enum')) this.parseEnum(this.enums);
		else if (this.atText('addrmap')) this.parseTopLevelAddressMap();
		else this.skipThroughDeclaration();
	}

	private finalizeRegister(register: PendingRegister): RegisterDefinition {
		const fields = register.fields
			.map((field) => this.finalizeField(field))
			.sort(compareFieldsDescending);
		return {
			name: register.name,
			displayName: register.displayName,
			description: register.description,
			address: register.address,
			width: register.width,
			softwareAccess: register.softwareAccess,
			reset: resolveReset(register.resetValue, undefined, register.enumScope),
			fields
		};
	}

	private finalizeField(field: PendingField): FieldDefinition {
		const encode = resolveEncode(field.encodeValue, field.enumScope);
		const encodeName = typeof field.encodeValue === 'string' ? field.encodeValue : undefined;
		return {
			name: field.name,
			displayName: field.displayName,
			description: field.description,
			lowBit: field.lowBit,
			highBit: field.highBit,
			width: field.width,
			mask: field.mask,
			softwareAccess: field.softwareAccess,
			reset: resolveReset(field.resetValue, encodeName, field.enumScope),
			encode
		};
	}

	private parseTopLevelAddressMap(): void {
		this.take();
		if (this.mapName) {
			this.skipThroughDeclaration();
			return;
		}
		this.mapName = this.expectKind('identifier', 'Expected addrmap name').text;
		const scope: AddressMapScope = {
			properties: this.mapProperties,
			defaults: {},
			enums: new Map(this.enums),
			registers: []
		};
		this.parseAddressMapBody(scope);
		if (this.current().kind === 'identifier') this.take();
		this.takeIf(';');
		this.commitRegisters(scope.registers, 0, '');
	}

	private parseNestedAddressMap(parent: AddressMapScope): void {
		this.take();
		if (this.current().kind === 'identifier') this.take();
		const nested: AddressMapScope = {
			properties: {},
			defaults: { ...parent.defaults },
			enums: new Map(parent.enums),
			registers: []
		};
		this.parseAddressMapBody(nested);
		const instanceName = this.current().kind === 'identifier' ? this.take().text : undefined;
		const offset = this.takeIf('@')
			? numericValue(this.expectKind('number', 'Expected addrmap address'))
			: 0;
		this.takeIf(';');
		if (!instanceName) return;
		this.appendPrefixedRegisters(parent.registers, nested.registers, offset, `${instanceName}.`);
	}

	private parseAddressMapBody(scope: AddressMapScope): void {
		this.expectText('{');
		while (!this.atText('}') && !this.at('eof')) {
			const startIndex = this.index;
			this.parseAddressMapItem(scope);
			if (this.index === startIndex) {
				this.fail(this.current(), `Unexpected token '${this.current().text}'`);
			}
		}
		this.expectText('}');
	}

	private parseAddressMapItem(scope: AddressMapScope): void {
		if (this.atText('default')) this.parseDefault(scope.defaults);
		else if (this.atText('enum')) this.parseEnum(scope.enums);
		else if (this.atText('reg')) this.parseRegister(scope);
		else if (this.atText('addrmap')) this.parseNestedAddressMap(scope);
		else if (this.atText('property')) this.skipPropertyDeclaration();
		else if (this.isPropertyAssignment()) this.assignProperty(scope.properties);
		else this.skipThroughDeclaration();
	}

	private appendPrefixedRegisters(
		target: PendingRegister[],
		source: readonly PendingRegister[],
		offset: number,
		prefix: string
	): void {
		for (const register of source) {
			target.push({
				...register,
				name: `${prefix}${register.name}`,
				address: register.address + offset
			});
		}
	}

	private commitRegisters(
		registers: readonly PendingRegister[],
		offset: number,
		prefix: string
	): void {
		for (const register of registers) {
			const address = register.address + offset;
			if (address < 0 || address > 0xff || this.seenAddresses.has(address)) continue;
			this.seenAddresses.add(address);
			this.pendingRegisters.push({
				...register,
				name: `${prefix}${register.name}`,
				address
			});
		}
	}

	private parseDefault(defaults: Properties): void {
		this.take();
		const component = this.atText('field') || this.atText('reg') ? this.take().text : undefined;
		const name = this.expectKind('identifier', 'Expected default property name').text;
		this.expectText('=');
		const value = this.parseValue();
		this.expectText(';');
		if (component && component !== 'field') return;
		if (name === 'sw' || name === 'reset' || name === 'regwidth') {
			defaults[name] = value;
		}
	}

	private parseRegister(scope: AddressMapScope): void {
		this.take();
		this.expectText('{');
		const properties: Properties = {};
		const localDefaults: Properties = { ...scope.defaults };
		const localEnums = new Map(scope.enums);
		const fields: PendingField[] = [];
		const seenFieldNames = new Set<string>();
		while (!this.atText('}') && !this.at('eof')) {
			const startIndex = this.index;
			this.parseRegisterItem(properties, localDefaults, localEnums, fields, seenFieldNames);
			if (this.index === startIndex) {
				this.fail(this.current(), `Unexpected token '${this.current().text}'`);
			}
		}
		this.expectText('}');
		const name = this.expectKind('identifier', 'Expected register instance name').text;
		if (!this.takeIf('@')) {
			this.skipUntil(';');
			this.takeIf(';');
			return;
		}
		const address = numericValue(this.expectKind('number', 'Expected register address'));
		this.expectText(';');
		const regwidth =
			properties.regwidth ?? localDefaults.regwidth ?? scope.properties.regwidth ?? 8;
		if (regwidth !== 8) return;
		scope.registers.push({
			name,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc'),
			address,
			width: 8,
			softwareAccess: propertyText(properties, 'sw') ?? propertyText(localDefaults, 'sw'),
			resetValue: properties.reset,
			enumScope: localEnums,
			fields
		});
	}

	private parseRegisterItem(
		properties: Properties,
		localDefaults: Properties,
		localEnums: Map<string, EnumDefinition>,
		fields: PendingField[],
		seenFieldNames: Set<string>
	): void {
		if (this.atText('default')) {
			this.parseDefault(localDefaults);
			return;
		}
		if (this.atText('enum')) {
			this.parseEnum(localEnums);
			return;
		}
		if (this.atText('field')) {
			this.appendField(this.parseField(localDefaults, localEnums), fields, seenFieldNames);
			return;
		}
		if (this.isPropertyAssignment()) {
			this.assignProperty(properties);
			return;
		}
		this.skipThroughDeclaration();
	}

	private appendField(
		field: PendingField | undefined,
		fields: PendingField[],
		seenFieldNames: Set<string>
	): void {
		if (!field || seenFieldNames.has(field.name)) return;
		seenFieldNames.add(field.name);
		fields.push(field);
	}

	private parseField(
		defaults: Properties,
		enumScope: ReadonlyMap<string, EnumDefinition>
	): PendingField | undefined {
		this.take();
		const properties = this.parseOptionalPropertyBlock();
		const name = this.expectKind('identifier', 'Expected field instance name').text;
		const { lowBit, highBit } = this.parseBitRange();
		this.expectText(';');
		if (lowBit < 0 || highBit > 7) return undefined;
		const width = highBit - lowBit + 1;
		const mask = ((1 << width) - 1) << lowBit;
		return {
			name,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc'),
			lowBit,
			highBit,
			width,
			mask,
			softwareAccess: propertyText(properties, 'sw') ?? propertyText(defaults, 'sw'),
			resetValue: properties.reset ?? defaults.reset,
			encodeValue: properties.encode,
			enumScope
		};
	}

	private parseBitRange(): { readonly lowBit: number; readonly highBit: number } {
		if (!this.takeIf('[')) return { lowBit: 0, highBit: 0 };
		let highBit = numericValue(this.expectKind('number', 'Expected field bit'));
		let lowBit = this.takeIf(':')
			? numericValue(this.expectKind('number', 'Expected low bit'))
			: highBit;
		this.expectText(']');
		if (lowBit > highBit) [lowBit, highBit] = [highBit, lowBit];
		return { lowBit, highBit };
	}

	private parseEnum(target: Map<string, EnumDefinition>): void {
		this.take();
		const name = this.expectKind('identifier', 'Expected enum name').text;
		this.expectText('{');
		const entries: EnumEntry[] = [];
		const seenNames = new Set<string>();
		const seenValues = new Set<number>();
		while (!this.atText('}') && !this.at('eof')) {
			entries.push(this.parseEnumMember(seenNames, seenValues));
		}
		this.expectText('}');
		this.takeIf(';');
		target.set(name, { name, entries });
	}

	private parseEnumMember(seenNames: Set<string>, seenValues: Set<number>): EnumEntry {
		const member = this.expectKind('identifier', 'Expected enum member');
		if (seenNames.has(member.text)) {
			this.fail(member, `Duplicate enum member '${member.text}'`);
		}
		seenNames.add(member.text);
		this.expectText('=');
		const valueToken = this.expectKind('number', 'Expected enum value');
		const value = numericValue(valueToken);
		if (seenValues.has(value)) {
			this.fail(valueToken, `Duplicate enum value ${value}`);
		}
		seenValues.add(value);
		const properties = this.parseOptionalPropertyBlock();
		this.expectText(';');
		return {
			name: member.text,
			value,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc')
		};
	}

	private parseOptionalPropertyBlock(): Properties {
		const properties: Properties = {};
		if (!this.takeIf('{')) return properties;
		while (!this.atText('}') && !this.at('eof')) {
			if (this.isPropertyAssignment()) this.assignProperty(properties);
			else this.skipThroughDeclaration();
		}
		this.expectText('}');
		return properties;
	}

	private assignProperty(target: Properties): void {
		const token = this.take();
		this.expectText('=');
		const value = this.parseValue();
		this.expectText(';');
		target[token.text] = value;
	}

	private parseValue(): PropertyValue {
		const token = this.current();
		if (token.kind === 'number') {
			this.take();
			return numericValue(token);
		}
		if (token.kind === 'string') return this.parseStringValue();
		if (token.kind === 'identifier') return this.parseReferenceValue();
		this.fail(token, 'Expected property value');
	}

	private parseStringValue(): string {
		let value = this.take().text;
		while (this.current().kind === 'string') value += this.take().text;
		return value;
	}

	private parseReferenceValue(): string {
		let value = this.take().text;
		while (this.atText('.') || this.atText(':')) {
			if (this.takeIf(':')) this.expectText(':');
			else this.take();
			value += `.${this.expectKind('identifier', 'Expected reference name').text}`;
		}
		return value;
	}

	private skipPropertyDeclaration(): void {
		this.take();
		this.skipThroughDeclaration();
	}

	private skipThroughDeclaration(): void {
		let depth = 0;
		while (!this.at('eof')) {
			const token = this.take();
			if (token.text === '{') {
				depth += 1;
				continue;
			}
			if (token.text === ';' && depth === 0) return;
			if (token.text !== '}') continue;
			if (depth === 0) {
				this.index -= 1;
				return;
			}
			depth -= 1;
			if (depth === 0) {
				this.takeIf(';');
				return;
			}
		}
	}

	private skipUntil(text: string): void {
		while (!this.atText(text) && !this.at('eof')) this.take();
	}

	private isPropertyAssignment(): boolean {
		return this.current().kind === 'identifier' && this.tokens[this.index + 1]?.text === '=';
	}

	private current(): Token {
		return this.tokens[this.index];
	}

	private at(kind: TokenKind): boolean {
		return this.current().kind === kind;
	}

	private atText(text: string): boolean {
		return this.current().text === text;
	}

	private take(): Token {
		return this.tokens[this.index++];
	}

	private takeIf(text: string): boolean {
		if (!this.atText(text)) return false;
		this.take();
		return true;
	}

	private expectText(text: string): Token {
		const token = this.current();
		if (!this.takeIf(text)) this.fail(token, `Expected '${text}'`);
		return token;
	}

	private expectKind(kind: TokenKind, message: string): Token {
		const token = this.current();
		if (token.kind !== kind) this.fail(token, message);
		return this.take();
	}

	private fail(token: Token, message: string): never {
		throw new ParseFailure(message, token.line, token.column);
	}
}

export function parseRdl(source: string): Effect.Effect<ParsedRegisterMap, ParseError> {
	return Effect.try({
		try: () => new Parser(new Tokenizer(source).tokenize()).parse(),
		catch: (error) => {
			if (error instanceof ParseFailure) {
				return new ParseError({ message: error.message, line: error.line, column: error.column });
			}
			return new ParseError({
				message: error instanceof Error ? error.message : 'Unknown parser error',
				line: 1,
				column: 1
			});
		}
	});
}
