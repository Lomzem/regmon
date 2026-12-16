import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import { parseRdl } from './parser';

const BASE_FIXTURE = `
// A generic byte-oriented register map.
property documentation { type = string; component = field; };
enum state_e {
  OFF = 2'b00 { name = "Off"; };
  ON = 2'b01 { name = "On"; desc = "Active state"; };
};
addrmap example_map {
  name = "Example";
  desc = "First line
second line";
  default regwidth = 8;
  default sw = rw;

  reg {
    name = "Control";
    field { encode = state_e; reset = state_e.ON; } STATE[1:0];
    field { sw = r; reset = 1'b0; } READY[7];
  } CONTROL @ 0x10;

  reg { field {} VALUE[7:0]; } DATA @ 8'h20;
};
`;

describe('parseRdl', () => {
	it('parses 8-bit registers, enums, defaults, and orders fields descending by bit', () => {
		const result = Effect.runSync(parseRdl(BASE_FIXTURE));

		expect(result).toEqual({
			name: 'example_map',
			displayName: 'Example',
			description: 'First line\nsecond line',
			addressWidth: 8,
			registers: [
				{
					name: 'CONTROL',
					displayName: 'Control',
					description: undefined,
					address: 0x10,
					width: 8,
					softwareAccess: 'rw',
					reset: undefined,
					fields: [
						{
							name: 'READY',
							displayName: undefined,
							description: undefined,
							lowBit: 7,
							highBit: 7,
							width: 1,
							mask: 0x80,
							softwareAccess: 'r',
							reset: 0,
							encode: undefined
						},
						{
							name: 'STATE',
							displayName: undefined,
							description: undefined,
							lowBit: 0,
							highBit: 1,
							width: 2,
							mask: 0x03,
							softwareAccess: 'rw',
							reset: 1,
							encode: {
								name: 'state_e',
								entries: [
									{ name: 'OFF', value: 0, displayName: 'Off', description: undefined },
									{
										name: 'ON',
										value: 1,
										displayName: 'On',
										description: 'Active state'
									}
								]
							}
						}
					]
				},
				{
					name: 'DATA',
					displayName: undefined,
					description: undefined,
					address: 0x20,
					width: 8,
					softwareAccess: 'rw',
					reset: undefined,
					fields: [
						{
							name: 'VALUE',
							displayName: undefined,
							description: undefined,
							lowBit: 0,
							highBit: 7,
							width: 8,
							mask: 0xff,
							softwareAccess: 'rw',
							reset: undefined,
							encode: undefined
						}
					]
				}
			]
		});
		expect('warnings' in result).toBe(false);
	});

	it('flattens nested addrmap instances with base offsets, inherited enums, and bounds checks', () => {
		const source = `
addrmap root {
  default sw = r;
  enum mode_e { IDLE = 2'd0; RUN = 2'd2; };

  addrmap channel_t {
    reg {
      field { encode = mode_e; reset = mode_e::RUN; } MODE[3:2];
    } CFG @ 0x04;
  } CH0 @ 0x10;

  addrmap {
    reg { field {} FLAG[0]; } STAT @ 0x02;
  } CH1 @ 0x20;

  addrmap {
    reg { field {} OVERFLOW[0]; } BAD @ 0x10;
  } FAR @ 0xF8;
};`;
		const result = Effect.runSync(parseRdl(source));

		expect(result.registers.map((register) => [register.name, register.address])).toEqual([
			['CH0.CFG', 0x14],
			['CH1.STAT', 0x22]
		]);
		expect(result.registers[0].fields[0]).toMatchObject({
			name: 'MODE',
			softwareAccess: 'r',
			reset: 2,
			encode: { name: 'mode_e' }
		});
	});

	it('filters non-8-bit registers, out-of-range addresses, missing addresses, and duplicates', () => {
		const source = `addrmap map {
  default regwidth = 32;
  reg { field {} WIDE_DEFAULT[7:0]; } SKIP_DEFAULT @ 0x01;
  reg { regwidth = 16; field {} WIDE_EXPLICIT[7:0]; } SKIP_WIDE @ 0x02;
  reg { regwidth = 8; field {} FIRST_F[0]; field {} FIRST_F[1]; } KEEP @ 0x10;
  reg { regwidth = 8; field {} SECOND_F[7:0]; } DUP_ADDR @ 0x10;
  reg { regwidth = 8; field {} NO_ADDR[0]; } UNADDRESSED;
  reg { regwidth = 8; field {} TOO_FAR[0]; } BEYOND @ 0x100;
};`;
		const result = Effect.runSync(parseRdl(source));

		expect(result.registers.map((register) => [register.name, register.address])).toEqual([
			['KEEP', 0x10]
		]);
		expect(result.registers[0].fields.map((field) => [field.name, field.lowBit])).toEqual([
			['FIRST_F', 0]
		]);
	});

	it('omits out-of-range bitfields so masks never wrap modulo 32', () => {
		const source = `addrmap map {
  reg {
    field {} LOW[1:0];
    field {} BIT8[8];
    field {} WRAP[32];
    field {} HIGH[7:6];
  } CTRL @ 0x10;
};`;
		const result = Effect.runSync(parseRdl(source));

		expect(result.registers[0].fields.map((field) => [field.name, field.mask])).toEqual([
			['HIGH', 0xc0],
			['LOW', 0x03]
		]);
	});

	it('supports register-local enums, scoped resets, and reversed bit order ranges', () => {
		const source = `addrmap scoped {
  reg {
    default sw = r;
    default hw = w;
    enum local_mode {
      IDLE = 3'h0;
      RUN = 3'h5 { name = "Running"; };
    };
    field { encode = local_mode; reset = local_mode::RUN; } MODE[2:5];
  } STATUS @ 0xA5;
};`;
		const result = Effect.runSync(parseRdl(source));

		expect(result.registers[0].fields[0]).toMatchObject({
			name: 'MODE',
			lowBit: 2,
			highBit: 5,
			width: 4,
			mask: 0x3c,
			softwareAccess: 'r',
			reset: 5,
			encode: {
				name: 'local_mode',
				entries: [
					{ name: 'IDLE', value: 0 },
					{ name: 'RUN', value: 5, displayName: 'Running' }
				]
			}
		});
	});

	it('rejects stray closing braces and unclosed blocks without hanging', () => {
		const stray = Effect.runSync(Effect.either(parseRdl('addrmap map {}; }')));
		expect(Either.isLeft(stray)).toBe(true);
		if (Either.isLeft(stray)) {
			expect(stray.left).toMatchObject({ _tag: 'ParseError', line: 1, column: 17 });
		}

		const unclosed = Effect.runSync(Effect.either(parseRdl('addrmap map {\n  reg {')));
		expect(Either.isLeft(unclosed)).toBe(true);
		if (Either.isLeft(unclosed)) {
			expect(unclosed.left).toMatchObject({ _tag: 'ParseError', line: 2, column: 8 });
		}

		const noMap = Effect.runSync(Effect.either(parseRdl('enum only_e { A = 1; };')));
		expect(Either.isLeft(noMap)).toBe(true);
	});

	it('rejects duplicate numeric enum values inside an enum block', () => {
		const source = `addrmap map {
  enum dup_e {
    FIRST = 2'd1;
    SECOND = 2'h1;
  };
  reg { field { encode = dup_e; } MODE[1:0]; } CTRL @ 0x00;
};`;
		const result = Effect.runSync(Effect.either(parseRdl(source)));
		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left).toMatchObject({ _tag: 'ParseError', line: 4 });
		}
	});

	it('rejects duplicate enum member names inside an enum block', () => {
		const source = `addrmap map {
  enum mode_e {
    IDLE = 0;
    IDLE = 1;
  };
  reg { field { encode = mode_e; } MODE[1:0]; } CTRL @ 0x00;
};`;
		const result = Effect.runSync(Effect.either(parseRdl(source)));
		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left).toMatchObject({ _tag: 'ParseError', line: 4 });
		}
	});

	it.each(['0x10GG', '12junk', '0b102', "8'b102", "8'q12", "1'b11", "1'hFF", "4'd16", "0'b0"])(
		'rejects malformed or out-of-width numeric literal %s',
		(literal) => {
			const source = `addrmap map {\n  reg { field {} F[0]; } R @ ${literal};\n};`;
			const result = Effect.runSync(Effect.either(parseRdl(source)));

			expect(Either.isLeft(result)).toBe(true);
			if (Either.isLeft(result)) {
				expect(result.left).toMatchObject({
					_tag: 'ParseError',
					line: 2,
					column: 30
				});
			}
		}
	);
});
