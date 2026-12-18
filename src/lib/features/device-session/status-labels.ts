import type { ConnectionLifecycle, SessionError, SessionErrorCode } from './types';

const ERROR_LABELS: Record<SessionErrorCode, string> = {
	'invalid-target': 'Invalid target',
	unreachable: 'Unreachable',
	timeout: 'Timeout',
	refused: 'Refused',
	revoked: 'Revoked',
	protocol: 'Protocol',
	incomplete: 'Incomplete',
	unsupported: 'Unsupported',
	'read-only': 'Read-only',
	busy: 'Busy',
	'server-error': 'Server error',
	disconnected: 'Disconnected',
	'serial-unsupported': 'No serial',
	permission: 'Permission',
	'port-busy': 'Port busy',
	'port-lost': 'Port lost',
	'write-failed': 'Write error',
	'read-failed': 'Read error'
};

export function formatSessionErrorLabel(error: SessionError): string {
	const base = ERROR_LABELS[error.code];
	if (error.code === 'incomplete' && error.detail) {
		return `${base} ${error.detail}`;
	}
	return base;
}

export type LifecycleTone = 'idle' | 'pending' | 'live' | 'error';

export function lifecycleError(lifecycle: ConnectionLifecycle): SessionError | null {
	if (lifecycle.kind === 'idle') return lifecycle.lastError;
	if (lifecycle.kind === 'degraded') return lifecycle.error;
	return null;
}

export function lifecycleTone(lifecycle: ConnectionLifecycle): LifecycleTone {
	if (lifecycleError(lifecycle) !== null) return 'error';
	if (lifecycle.kind === 'live') return 'live';
	if (lifecycle.kind === 'connecting') return 'pending';
	return 'idle';
}

export function formatLifecycleLabel(lifecycle: ConnectionLifecycle): string {
	const error = lifecycleError(lifecycle);
	if (error !== null) return formatSessionErrorLabel(error);
	switch (lifecycle.kind) {
		case 'connecting':
			return 'Connecting';
		case 'live':
			return 'Connected';
		default:
			return 'Idle';
	}
}
