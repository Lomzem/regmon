import type { SessionError, SessionErrorCode, SessionStatus } from './types';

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

export function formatSessionStatusLabel(status: SessionStatus): string {
	switch (status.kind) {
		case 'idle':
			return 'Idle';
		case 'connecting':
			return 'Connecting';
		case 'connected':
			return 'Connected';
		case 'error':
			return formatSessionErrorLabel(status.error);
	}
}
