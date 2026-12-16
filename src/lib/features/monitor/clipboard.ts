export type CopyState = 'idle' | 'copied' | 'failed';

export function copyToClipboard(text: string): Promise<boolean> {
	if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
		return Promise.resolve(false);
	}
	return navigator.clipboard.writeText(text).then(
		() => true,
		() => false
	);
}

export function formatCopyLabel(state: CopyState, idleLabel = 'Copy'): string {
	if (state === 'copied') return 'Copied';
	if (state === 'failed') return 'Copy failed';
	return idleLabel;
}
