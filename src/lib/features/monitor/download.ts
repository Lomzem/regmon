import { Effect } from 'effect';

export function saveTextFile(name: string, mime: string, text: string): void {
	if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return;
	Effect.runSync(
		Effect.ignore(
			Effect.try(() => {
				const blob = new Blob([text], { type: mime });
				const url = URL.createObjectURL(blob);
				const link = document.createElement('a');
				link.href = url;
				link.download = name;
				link.hidden = true;
				document.body.append(link);
				link.click();
				link.remove();
				setTimeout(() => URL.revokeObjectURL(url), 0);
			})
		)
	);
}
