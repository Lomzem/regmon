import { Effect, Either } from 'effect';
import {
	BRIDGE_HOST_PATTERN,
	BRIDGE_SLOT_MAX,
	BRIDGE_SLOT_MIN,
	BRIDGE_TIMEOUT_MAX_MS,
	BRIDGE_TIMEOUT_MIN_MS,
	DEFAULT_BRIDGE_ALLOW_ORIGINS,
	DEFAULT_BRIDGE_LISTEN_PORT,
	DEFAULT_BRIDGE_PORT,
	DEFAULT_BRIDGE_TIMEOUT_MS,
	isDefaultAllowedOrigin
} from '../../contracts/bridge-wire';

export interface BridgeServerConfig {
	readonly host: string;
	readonly slot: number;
	readonly port: number;
	readonly listenPort: number;
	readonly timeoutMs: number;
	readonly force: boolean;
	readonly debug: boolean;
	readonly allowOrigins: readonly string[];
}

export const BRIDGE_CLI_USAGE = `Usage: bun bridge.js --host <frame-host> --slot <1-20> [options]

Options:
  --host <host>           OGP frame hostname or IP (required)
  --slot <1-20>           OGP frame slot number (required)
  --port <1-65535>        OGP frame TCP port (default: 5253)
  --listen-port <port>    Localhost WebSocket port, 0 for ephemeral (default: 8765)
  --allow-origin <origin> Additional allowed Origin header (repeatable)
  --timeout <ms>          Snapshot deadline in milliseconds, 100-30000 (default: 2000)
  --no-force              Do not evict an existing frame connection when full
  --debug                 Log OGP frames and connection diagnostics to stderr
  -h, --help              Show this help message`;

interface ParsedCliState {
	host?: string;
	slot?: number;
	port: number;
	listenPort: number;
	timeoutMs: number;
	force: boolean;
	debug: boolean;
	extraOrigins: string[];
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

function parseHostFlag(raw: string): string {
	const trimmed = raw.trim();
	if (!BRIDGE_HOST_PATTERN.test(trimmed)) {
		throw new Error('Invalid --host: expected characters matching [A-Za-z0-9.:-]+');
	}
	return trimmed;
}

function normalizeBareOrigin(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(trimmed))));
	if (Either.isLeft(parsed)) return null;

	const url = parsed.right;
	const validScheme = url.protocol === 'http:' || url.protocol === 'https:';
	const canonicalInput = trimmed.replace(/\/$/, '').toLowerCase();
	const isBareOrigin =
		url.pathname === '/' &&
		url.search === '' &&
		url.hash === '' &&
		url.username === '' &&
		url.password === '' &&
		canonicalInput === url.origin;
	return validScheme && isBareOrigin ? url.origin : null;
}

function parseOriginFlag(raw: string): string {
	const normalized = normalizeBareOrigin(raw);
	if (normalized === null) {
		throw new Error('Invalid --allow-origin: expected bare http:// or https:// origin');
	}
	return normalized;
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

function splitFlagToken(token: string): {
	readonly flag: string;
	readonly inlineValue: string | undefined;
} {
	const eqIndex = token.indexOf('=');
	if (eqIndex === -1) return { flag: token, inlineValue: undefined };
	return { flag: token.slice(0, eqIndex), inlineValue: token.slice(eqIndex + 1) };
}

function applyCliFlag(
	state: ParsedCliState,
	flag: string,
	argv: readonly string[],
	index: number,
	inlineValue: string | undefined
): number {
	if (flag === '--no-force') {
		if (inlineValue !== undefined) throw new Error('--no-force does not take a value');
		state.force = false;
		return 0;
	}
	if (flag === '--debug') {
		if (inlineValue !== undefined) throw new Error('--debug does not take a value');
		state.debug = true;
		return 0;
	}

	const { value, consumed } = readNextFlagValue(argv, index, flag, inlineValue);
	switch (flag) {
		case '--host':
			state.host = parseHostFlag(value);
			return consumed;
		case '--slot':
			state.slot = parseIntFlag(value, '--slot', BRIDGE_SLOT_MIN, BRIDGE_SLOT_MAX);
			return consumed;
		case '--port':
			state.port = parseIntFlag(value, '--port', 1, 65_535);
			return consumed;
		case '--listen-port':
			state.listenPort = parseIntFlag(value, '--listen-port', 0, 65_535);
			return consumed;
		case '--timeout':
			state.timeoutMs = parseIntFlag(
				value,
				'--timeout',
				BRIDGE_TIMEOUT_MIN_MS,
				BRIDGE_TIMEOUT_MAX_MS
			);
			return consumed;
		case '--allow-origin':
			state.extraOrigins.push(parseOriginFlag(value));
			return consumed;
		default:
			throw new Error(`Unknown option: ${flag}`);
	}
}

export function isHelpRequested(argv: readonly string[]): boolean {
	return argv.includes('--help') || argv.includes('-h');
}

export function parseBridgeCliArgs(
	argv: readonly string[]
): Effect.Effect<BridgeServerConfig, Error> {
	return Effect.try({
		try: () => {
			const state: ParsedCliState = {
				port: DEFAULT_BRIDGE_PORT,
				listenPort: DEFAULT_BRIDGE_LISTEN_PORT,
				timeoutMs: DEFAULT_BRIDGE_TIMEOUT_MS,
				force: true,
				debug: false,
				extraOrigins: []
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
				listenPort: state.listenPort,
				timeoutMs: state.timeoutMs,
				force: state.force,
				debug: state.debug,
				allowOrigins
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
	if (Either.isLeft(parsed)) return false;

	const url = parsed.right;
	const bareOrigin =
		url.pathname === '/' &&
		url.search === '' &&
		url.hash === '' &&
		url.username === '' &&
		url.password === '' &&
		origin.toLowerCase() === url.origin;
	if (!bareOrigin) return false;

	if (allowOrigins.includes(url.origin)) return true;
	return isDefaultAllowedOrigin(url.origin);
}
