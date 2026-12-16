import { Effect, Either } from 'effect';

export type CopyState = 'idle' | 'copied' | 'failed';

function fallbackCopyText(text: string): boolean {
	if (typeof document === 'undefined' || !document.body) return false;
	if (typeof document.execCommand !== 'function') return false;

	const previousActive =
		typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
			? document.activeElement
			: null;
	const textarea = document.createElement('textarea');
	textarea.value = text;
	textarea.setAttribute('readonly', '');
	textarea.style.position = 'fixed';
	textarea.style.top = '0';
	textarea.style.left = '0';
	textarea.style.opacity = '0';
	textarea.style.pointerEvents = 'none';

	const copied = Effect.runSync(
		Effect.either(
			Effect.try(() => {
				document.body.appendChild(textarea);
				textarea.select();
				textarea.setSelectionRange(0, text.length);
				return document.execCommand('copy');
			})
		)
	);

	Effect.runSync(
		Effect.ignore(
			Effect.try(() => {
				textarea.remove();
				previousActive?.focus({ preventScroll: true });
			})
		)
	);

	return Either.isRight(copied) && copied.right;
}

export function copyToClipboard(text: string): Promise<boolean> {
	if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
		return navigator.clipboard.writeText(text).then(
			() => true,
			() => fallbackCopyText(text)
		);
	}
	return Promise.resolve(fallbackCopyText(text));
}

export function formatCopyLabel(state: CopyState, idleLabel = 'Copy'): string {
	if (state === 'copied') return 'Copied';
	if (state === 'failed') return 'Failed';
	return idleLabel;
}
