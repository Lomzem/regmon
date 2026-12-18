import type { DeviceErrorCode, DeviceTarget } from '$lib/contracts/device-api';

export type TransportMode = 'network' | 'serial';

export const POLL_INTERVALS = [100, 250, 1000] as const;
export type PollIntervalMs = (typeof POLL_INTERVALS)[number];
export const DEFAULT_POLL_INTERVAL_MS: PollIntervalMs = 250;

export type SessionErrorCode =
	| DeviceErrorCode
	| 'disconnected'
	| 'serial-unsupported'
	| 'permission'
	| 'port-busy'
	| 'port-lost'
	| 'write-failed'
	| 'read-failed';

export interface SessionError {
	readonly code: SessionErrorCode;
	readonly detail?: string;
}

/**
 * The one owned connection lifecycle. `target` is the pinned network target, or null for Serial.
 * - idle: no attempt-owned stream, port, timer, or poll is active (a register write in flight keeps
 *   its own deadline timer; see below). `lastError` explains why the last attempt ended.
 * - connecting: an attempt holds a resource but has not received a frame yet. Any failure ends it.
 * - live: the attempt has received a frame and the last read succeeded.
 * - degraded: the attempt has received a frame, the last read failed, and recovery continues.
 *
 * After the first frame, a structured device error (an SSE `error` event, a snapshot whose register
 * data does not decode, a failed Serial read) enters degraded and keeps the stream or poll running.
 * Terminal transport loss is the exception: SSE end-of-stream, any stream rejection (including an
 * SSE block that does not parse), and Serial port loss end the attempt and return to idle with
 * `lastError`, so the form unlocks and offers Retry.
 *
 * Register writes are not owned by the lifecycle. No transition aborts one. A write always settles
 * (its owning request releases the address), but its local effects (frame byte, event, displayed
 * outcome) apply only while the loaded target is non-null, network, and equal to the write's target.
 * Each write has its own deadline: the server's end-to-end write bound (`writeDeadlineMs` in
 * `/api/health`, else `deviceWriteBoundMs` of the default timeout) plus transport slack. When it
 * expires the request is aborted, the address is released, and the outcome is `timeout`; the
 * device may still have been written, and nothing is replayed.
 */
export type ConnectionLifecycle =
	| { readonly kind: 'idle'; readonly lastError: SessionError | null }
	| { readonly kind: 'connecting'; readonly target: DeviceTarget | null }
	| { readonly kind: 'live'; readonly target: DeviceTarget | null }
	| {
			readonly kind: 'degraded';
			readonly target: DeviceTarget | null;
			readonly error: SessionError;
	  };

export type LogEntryKind = 'rx' | 'tx' | 'err';

export interface LogEntry {
	readonly at: number;
	readonly kind: LogEntryKind;
	readonly text: string;
}

export type RegisterEventCause =
	| 'poll'
	| 'write'
	| 'remote-write'
	| 'write-mismatch'
	| 'write-error';

export interface RegisterEventEntry {
	readonly seq: number;
	readonly at: number;
	readonly address: number;
	readonly from: number;
	readonly to: number;
	readonly requested?: number;
	readonly cause: RegisterEventCause;
	readonly detail?: string;
}

export type RegisterEventInput = Omit<RegisterEventEntry, 'seq'>;

export interface PendingWrite {
	readonly value: number;
	readonly editMask: number;
	readonly requestedAt: number;
}

export type WriteOutcome =
	| {
			readonly status: 'ok';
			readonly address: number;
			readonly requested: number;
			readonly reported: number;
			readonly at: number;
	  }
	| {
			readonly status: 'mismatch';
			readonly address: number;
			readonly requested: number;
			readonly reported: number;
			readonly at: number;
	  }
	| {
			readonly status: 'error';
			readonly address: number;
			readonly requested: number;
			readonly error: SessionError;
			readonly at: number;
	  };

export interface SerialPortOption {
	readonly port: SerialPort;
	readonly info: SerialPortInfo;
	readonly label: string;
}

export interface SnapshotPayload {
	readonly bytes: Uint8Array;
	readonly raw: string;
}

export interface DeviceSessionConfig {
	readonly transportMode: TransportMode;
	readonly intervalMs: PollIntervalMs;
	readonly host: string;
	readonly port: string;
	readonly slot: string;
}

export interface DeviceSessionOptions {
	readonly initialMode?: TransportMode;
	readonly initialIntervalMs?: PollIntervalMs;
	readonly initialHost?: string;
	readonly initialPort?: string;
	readonly initialSlot?: string;
	readonly serial?: Serial | null;
	readonly requestTimeoutMs?: number;
	readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
	readonly onSessionReset?: () => void;
}

export type { DeviceTarget };
