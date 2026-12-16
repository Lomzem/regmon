import { Effect, Either } from 'effect';
import {
	DEFAULT_BRIDGE_ALLOW_ORIGINS,
	DEFAULT_BRIDGE_DEADLINE_MS,
	DEFAULT_BRIDGE_LISTEN_PORT,
	DEFAULT_BRIDGE_PORT,
	DEFAULT_BRIDGE_TIMEOUT
} from '../src/lib/bridge/protocol';

const DURATION_SEGMENT_RE = /^(?:\d+(?:ns|us|µs|ms|s|m|h))+$/;

export interface BridgeServerConfig {
	readonly host: string;
	readonly slot: number;
	readonly port: number;
	readonly timeout: string;
	readonly noForce: boolean;
	readonly listenPort: number;
	readonly token?: string;
	readonly allowOrigins: readonly string[];
	readonly ogregBin: string;
	readonly deadlineMs: number;
}

interface ParsedCliState {
	host?: string;
	slot?: number;
	port: number;
	timeout: string;
	noForce: boolean;
	listenPort: number;
	token?: string;
	extraOrigins: string[];
	ogregBin: string;
	deadlineMs: number;
}

function parseIntFlag(raw: string, flag: string, min: number, max: number): number {
	if (!/^\d+$/.test(raw)) {
		throw new Error(`Invalid ${flag}: expected integer in ${min}..${max}`);
	}
	const value = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`Invalid ${flag}: expected integer in ${min}..${max}`);
	}
	return value;
}

function parseNonEmptyFlag(raw: string, flag: string): string {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new Error(`Invalid ${flag}: value must not be empty`);
	}
	return trimmed;
}

function parseTimeoutFlag(raw: string): string {
	const trimmed = raw.trim();
	if (!DURATION_SEGMENT_RE.test(trimmed) || !/[1-9]/.test(trimmed)) {
		throw new Error(`Invalid --timeout: expected duration like 2s or 500ms`);
	}
	return trimmed;
}

function parseOriginFlag(raw: string): string {
	const trimmed = parseNonEmptyFlag(raw, '--allow-origin');
	const parsed = new URL(trimmed);
	const canonicalInput = trimmed.replace(/\/$/, '').toLowerCase();
	const validScheme = parsed.protocol === 'http:' || parsed.protocol === 'https:';
	const bareOrigin =
		parsed.pathname === '/' &&
		parsed.search === '' &&
		parsed.hash === '' &&
		parsed.username === '' &&
		parsed.password === '' &&
		canonicalInput === parsed.origin;
	if (!validScheme || !bareOrigin) {
		throw new Error(`Invalid --allow-origin: expected bare http:// or https:// origin`);
	}
	return parsed.origin;
}

function readNextFlagValue(
	argv: readonly string[],
	index: number,
	flag: string,
	inlineValue: string | undefined
): { readonly value: string; readonly consumed: number } {
	if (inlineValue !== undefined) {
		return { value: inlineValue, consumed: 0 };
	}
	const next = argv[index + 1];
	if (next === undefined) {
		throw new Error(`Missing value for ${flag}`);
	}
	return { value: next, consumed: 1 };
}

function applyCliFlag(
	state: ParsedCliState,
	flag: string,
	argv: readonly string[],
	index: number,
	inlineValue: string | undefined
): number {
	if (flag === '--no-force') {
		if (inlineValue !== undefined) {
			throw new Error('--no-force does not take a value');
		}
		state.noForce = true;
		return 0;
	}

	const { value, consumed } = readNextFlagValue(argv, index, flag, inlineValue);
	switch (flag) {
		case '--host':
			state.host = parseNonEmptyFlag(value, '--host');
			return consumed;
		case '--slot':
			state.slot = parseIntFlag(value, '--slot', 1, 20);
			return consumed;
		case '--port':
			state.port = parseIntFlag(value, '--port', 1, 65_535);
			return consumed;
		case '--timeout':
			state.timeout = parseTimeoutFlag(value);
			return consumed;
		case '--listen-port':
			state.listenPort = parseIntFlag(value, '--listen-port', 0, 65_535);
			return consumed;
		case '--token':
			state.token = parseNonEmptyFlag(value, '--token');
			return consumed;
		case '--allow-origin':
			state.extraOrigins.push(parseOriginFlag(value));
			return consumed;
		case '--ogreg-bin':
			state.ogregBin = parseNonEmptyFlag(value, '--ogreg-bin');
			return consumed;
		case '--deadline-ms':
			state.deadlineMs = parseIntFlag(value, '--deadline-ms', 100, 300_000);
			return consumed;
		default:
			throw new Error(`Unknown option: ${flag}`);
	}
}

function splitFlagToken(token: string): {
	readonly flag: string;
	readonly inlineValue: string | undefined;
} {
	const eqIndex = token.indexOf('=');
	if (eqIndex === -1) return { flag: token, inlineValue: undefined };
	return { flag: token.slice(0, eqIndex), inlineValue: token.slice(eqIndex + 1) };
}

export function parseBridgeCliArgs(
	argv: readonly string[]
): Effect.Effect<BridgeServerConfig, Error> {
	return Effect.try({
		try: () => {
			const state: ParsedCliState = {
				port: DEFAULT_BRIDGE_PORT,
				timeout: DEFAULT_BRIDGE_TIMEOUT,
				noForce: false,
				listenPort: DEFAULT_BRIDGE_LISTEN_PORT,
				extraOrigins: [],
				ogregBin: 'ogreg',
				deadlineMs: DEFAULT_BRIDGE_DEADLINE_MS
			};

			for (let index = 0; index < argv.length; index += 1) {
				const token = argv[index];
				if (!token.startsWith('--')) {
					throw new Error(`Unexpected positional argument: ${token}`);
				}
				const { flag, inlineValue } = splitFlagToken(token);
				index += applyCliFlag(state, flag, argv, index, inlineValue);
			}

			if (state.host === undefined) throw new Error('Missing required --host option');
			if (state.slot === undefined) throw new Error('Missing required --slot option');

			const allowOrigins = Array.from(
				new Set([...DEFAULT_BRIDGE_ALLOW_ORIGINS, ...state.extraOrigins])
			);
			return {
				host: state.host,
				slot: state.slot,
				port: state.port,
				timeout: state.timeout,
				noForce: state.noForce,
				listenPort: state.listenPort,
				token: state.token,
				allowOrigins,
				ogregBin: state.ogregBin,
				deadlineMs: state.deadlineMs
			};
		},
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});
}

export function isAllowedOrigin(
	origin: string | null,
	allowOrigins: readonly string[] = DEFAULT_BRIDGE_ALLOW_ORIGINS
): boolean {
	if (origin === null || origin.length === 0) return false;
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(origin))));
	if (Either.isLeft(parsed) || parsed.right.origin !== origin) return false;
	if (allowOrigins.includes(origin)) return true;
	const { protocol, hostname } = parsed.right;
	return protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
}

export function buildOgregArgs(config: BridgeServerConfig): string[] {
	const args = [
		config.ogregBin,
		'--host',
		config.host,
		'--slot',
		String(config.slot),
		'--port',
		String(config.port),
		'--timeout',
		config.timeout
	];
	if (config.noForce) args.push('--no-force');
	args.push('command', 'fpgara');
	return args;
}
