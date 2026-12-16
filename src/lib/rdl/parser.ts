import { Effect } from 'effect';
import type {
	EnumValue,
	RdlEnum,
	RdlWarning,
	Register,
	RegisterField,
	RegisterMap,
	SourceLocation
} from './types';
import { RdlError } from './types';

type TokenKind = 'identifier' | 'number' | 'string' | 'symbol' | 'eof';

type Token = SourceLocation & {
	readonly kind: TokenKind;
	readonly text: string;
};

type PropertyValue = string | number;

type PropertyEntry = {
	readonly value: PropertyValue;
	readonly token: Token;
};

type Properties = Record<string, PropertyEntry>;

type PendingField = Omit<RegisterField, 'reset' | 'encode'> & {
	readonly nameToken: Token;
	readonly resetEntry?: PropertyEntry;
	readonly encodeEntry?: PropertyEntry;
	readonly enumScope: ReadonlyMap<string, RdlEnum>;
};

type PendingRegister = Omit<Register, 'reset' | 'fields'> & {
	readonly resetEntry?: PropertyEntry;
	readonly fields: readonly PendingField[];
};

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

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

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
	const value = properties[name]?.value;
	return typeof value === 'string' ? value : undefined;
}

class Parser {
	private index = 0;
	private readonly warnings: RdlWarning[] = [];
	private readonly enums = new Map<string, RdlEnum>();
	private readonly seenAddresses = new Set<number>();
	private readonly pendingRegisters: PendingRegister[] = [];
	private mapName = '';
	private mapProperties: Properties = {};
	private defaults: Properties = {};

	constructor(private readonly tokens: readonly Token[]) {}

	parse(): RegisterMap {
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
			registers,
			warnings: this.warnings
		};
	}

	private parseTopLevelItem(): void {
		if (this.atText('}')) this.fail(this.current(), "Unexpected '}'");
		if (this.atText('property')) this.skipPropertyDeclaration();
		else if (this.atText('enum')) this.parseEnum();
		else if (this.atText('addrmap')) this.parseAddressMap();
		else this.skipUnsupported('top-level construct');
	}

	private finalizeRegister(register: PendingRegister): Register {
		return {
			name: register.name,
			displayName: register.displayName,
			description: register.description,
			address: register.address,
			width: register.width,
			softwareAccess: register.softwareAccess,
			reset: this.resolveReset(register.resetEntry, undefined, this.enums),
			fields: register.fields.map((field) => this.finalizeField(field))
		};
	}

	private finalizeField(field: PendingField): RegisterField {
		const encode = this.resolveEncode(field.encodeEntry, field.enumScope);
		const encodeName =
			typeof field.encodeEntry?.value === 'string' ? field.encodeEntry.value : undefined;
		return {
			name: field.name,
			displayName: field.displayName,
			description: field.description,
			lowBit: field.lowBit,
			highBit: field.highBit,
			width: field.width,
			mask: field.mask,
			softwareAccess: field.softwareAccess,
			reset: this.resolveReset(field.resetEntry, encodeName, field.enumScope),
			encode
		};
	}

	private parseAddressMap(): void {
		const declaration = this.take();
		if (this.mapName) {
			this.warning(declaration, 'unsupported', 'Only one addrmap is supported');
			this.skipThroughDeclaration();
			return;
		}
		this.mapName = this.expectKind('identifier', 'Expected addrmap name').text;
		this.expectText('{');
		while (!this.atText('}') && !this.at('eof')) {
			this.parseAddressMapItem();
		}
		this.expectText('}');
		if (this.current().kind === 'identifier') this.take();
		this.takeIf(';');
		this.checkRegWidth(this.mapProperties);
	}

	private parseAddressMapItem(): void {
		if (this.atText('default')) this.parseDefault(this.defaults);
		else if (this.atText('enum')) this.parseEnum();
		else if (this.atText('reg')) this.parseRegister();
		else if (this.atText('property')) this.skipPropertyDeclaration();
		else if (this.isPropertyAssignment()) this.assignProperty(this.mapProperties);
		else this.skipUnsupported('addrmap construct');
	}

	private parseDefault(defaults: Properties, allowHardware = false): void {
		const token = this.take();
		const component = this.atText('field') || this.atText('reg') ? this.take().text : undefined;
		const name = this.expectKind('identifier', 'Expected default property name').text;
		this.expectText('=');
		const value = this.parseValue();
		this.expectText(';');
		if (component && component !== 'field') {
			this.warning(token, 'unsupported', `Component default '${component}' is not supported`);
			return;
		}
		if (name === 'sw' || name === 'reset') {
			defaults[name] = { value, token };
			return;
		}
		if (name === 'hw' && allowHardware) return;
		if (name === 'regwidth') {
			if (value !== 8) this.warning(token, 'unsupported', 'Only an 8-bit regwidth is supported');
			return;
		}
		this.warning(token, 'unsupported', `Default property '${name}' is not supported`);
	}

	private parseRegister(): void {
		const declaration = this.take();
		this.expectText('{');
		const properties: Properties = {};
		const localDefaults: Properties = { ...this.defaults };
		const localEnums = new Map(this.enums);
		const fields: PendingField[] = [];
		const seenFieldNames = new Set<string>();
		while (!this.atText('}') && !this.at('eof')) {
			this.parseRegisterItem(properties, localDefaults, localEnums, fields, seenFieldNames);
		}
		this.expectText('}');
		this.checkRegWidth(properties);
		const name = this.expectKind('identifier', 'Expected register instance name').text;
		if (!this.takeIf('@')) {
			this.warning(declaration, 'unsupported', `Register '${name}' has no explicit address`);
			this.skipUntil(';');
			this.takeIf(';');
			return;
		}
		const addressToken = this.expectKind('number', 'Expected register address');
		const address = numericValue(addressToken);
		this.expectText(';');
		if (address < 0 || address > 0xff) {
			this.warning(
				addressToken,
				'out-of-range',
				`Register '${name}' is outside address range 0x00..0xFF`
			);
			return;
		}
		if (this.seenAddresses.has(address)) {
			const hex = address.toString(16).padStart(2, '0').toUpperCase();
			this.warning(addressToken, 'duplicate', `Duplicate register address 0x${hex} for '${name}'`);
			return;
		}
		this.seenAddresses.add(address);
		this.pendingRegisters.push({
			name,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc'),
			address,
			width: 8,
			softwareAccess: propertyText(properties, 'sw') ?? propertyText(localDefaults, 'sw'),
			resetEntry: properties.reset,
			fields
		});
	}

	private parseRegisterItem(
		properties: Properties,
		localDefaults: Properties,
		localEnums: Map<string, RdlEnum>,
		fields: PendingField[],
		seenFieldNames: Set<string>
	): void {
		if (this.atText('default')) {
			this.parseDefault(localDefaults, true);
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
		this.skipUnsupported('register construct');
	}

	private appendField(
		field: PendingField | undefined,
		fields: PendingField[],
		seenFieldNames: Set<string>
	): void {
		if (!field) return;
		if (seenFieldNames.has(field.name)) {
			this.warning(field.nameToken, 'duplicate', `Duplicate field '${field.name}'`);
			return;
		}
		seenFieldNames.add(field.name);
		fields.push(field);
	}

	private parseField(
		defaults: Properties,
		enumScope: ReadonlyMap<string, RdlEnum>
	): PendingField | undefined {
		const declaration = this.take();
		const properties = this.parseOptionalPropertyBlock('field construct');
		const nameToken = this.expectKind('identifier', 'Expected field instance name');
		const name = nameToken.text;
		const { lowBit, highBit } = this.parseBitRange(declaration, name);
		this.expectText(';');
		if (lowBit < 0 || highBit > 7) {
			this.warning(declaration, 'out-of-range', `Field '${name}' extends beyond an 8-bit register`);
			return undefined;
		}
		const width = highBit - lowBit + 1;
		const mask = ((1 << width) - 1) << lowBit;
		return {
			name,
			nameToken,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc'),
			lowBit,
			highBit,
			width,
			mask,
			softwareAccess: propertyText(properties, 'sw') ?? propertyText(defaults, 'sw'),
			resetEntry: properties.reset ?? defaults.reset,
			encodeEntry: properties.encode,
			enumScope
		};
	}

	private parseBitRange(
		declaration: Token,
		name: string
	): { readonly lowBit: number; readonly highBit: number } {
		if (!this.takeIf('[')) {
			this.warning(declaration, 'unsupported', `Field '${name}' has no explicit bit range`);
			return { lowBit: 0, highBit: 0 };
		}
		let highBit = numericValue(this.expectKind('number', 'Expected field bit'));
		let lowBit = this.takeIf(':')
			? numericValue(this.expectKind('number', 'Expected low bit'))
			: highBit;
		this.expectText(']');
		if (lowBit > highBit) [lowBit, highBit] = [highBit, lowBit];
		return { lowBit, highBit };
	}

	private parseEnum(target = this.enums): void {
		this.take();
		const name = this.expectKind('identifier', 'Expected enum name').text;
		this.expectText('{');
		const values: EnumValue[] = [];
		while (!this.atText('}') && !this.at('eof')) {
			values.push(this.parseEnumMember());
		}
		this.expectText('}');
		this.takeIf(';');
		target.set(name, { name, values });
	}

	private parseEnumMember(): EnumValue {
		const member = this.expectKind('identifier', 'Expected enum member');
		this.expectText('=');
		const value = numericValue(this.expectKind('number', 'Expected enum value'));
		const properties = this.parseOptionalPropertyBlock('enum member construct');
		this.expectText(';');
		return {
			name: member.text,
			value,
			displayName: propertyText(properties, 'name'),
			description: propertyText(properties, 'desc')
		};
	}

	private parseOptionalPropertyBlock(label: string): Properties {
		const properties: Properties = {};
		if (!this.takeIf('{')) return properties;
		while (!this.atText('}') && !this.at('eof')) {
			if (this.isPropertyAssignment()) this.assignProperty(properties);
			else this.skipUnsupported(label);
		}
		this.expectText('}');
		return properties;
	}

	private assignProperty(target: Properties): void {
		const token = this.take();
		this.expectText('=');
		const value = this.parseValue();
		this.expectText(';');
		target[token.text] = { value, token };
	}

	private checkRegWidth(properties: Properties): void {
		const entry = properties.regwidth;
		if (entry && entry.value !== 8) {
			this.warning(entry.token, 'unsupported', 'Only an 8-bit regwidth is supported');
		}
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

	private resolveEncode(
		entry: PropertyEntry | undefined,
		enumScope: ReadonlyMap<string, RdlEnum>
	): RdlEnum | undefined {
		if (!entry) return undefined;
		if (typeof entry.value !== 'string') {
			this.warning(entry.token, 'invalid-value', 'Enum encode property must name an enum');
			return undefined;
		}
		const resolved = enumScope.get(entry.value);
		if (!resolved) {
			this.warning(entry.token, 'invalid-value', `Unresolved enum '${entry.value}'`);
		}
		return resolved;
	}

	private resolveReset(
		entry: PropertyEntry | undefined,
		enumName: string | undefined,
		enumScope: ReadonlyMap<string, RdlEnum>
	): number | undefined {
		if (!entry) return undefined;
		if (typeof entry.value === 'number') return entry.value;
		const pieces = entry.value.split('.');
		const memberName = pieces[pieces.length - 1];
		const targetEnum =
			pieces.length > 1 ? enumScope.get(pieces[pieces.length - 2]) : enumScope.get(enumName ?? '');
		const resolved = targetEnum?.values.find((member) => member.name === memberName)?.value;
		if (resolved === undefined) {
			this.warning(entry.token, 'invalid-value', `Unresolved reset value '${entry.value}'`);
		}
		return resolved;
	}

	private skipPropertyDeclaration(): void {
		this.take();
		this.skipThroughDeclaration();
	}

	private skipUnsupported(label: string): void {
		const token = this.current();
		this.warning(token, 'unsupported', `Unsupported ${label} '${token.text}'`);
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

	private warning(token: Token, code: RdlWarning['code'], message: string): void {
		this.warnings.push({ code, message, line: token.line, column: token.column });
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

export function parseSystemRdl(source: string): Effect.Effect<RegisterMap, RdlError> {
	return Effect.try({
		try: () => new Parser(new Tokenizer(source).tokenize()).parse(),
		catch: (error) => {
			if (error instanceof ParseFailure) {
				return new RdlError({ message: error.message, line: error.line, column: error.column });
			}
			return new RdlError({
				message: error instanceof Error ? error.message : 'Unknown parser error',
				line: 1,
				column: 1
			});
		}
	});
}
