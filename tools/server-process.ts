/// <reference types="bun" />

/** Reads the `READY <url>` line that `server/main.ts` prints once it listens. */
export async function readReadyUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	const timer = setTimeout(() => {
		void reader.cancel();
	}, 5_000);

	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true });
		const match = /^READY\s+(http:\/\/127\.0\.0\.1:\d+)/m.exec(buffer);
		if (match) {
			clearTimeout(timer);
			void reader.cancel();
			return match[1];
		}
	}

	clearTimeout(timer);
	throw new Error(`Server did not emit READY URL; output=${JSON.stringify(buffer)}`);
}
