<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { Cause, Data, Effect } from 'effect';
	import { Button } from '$lib/components/ui/button';
	import { getMonitorContext } from '$lib/monitor/context';
	import { onDestroy } from 'svelte';

	class ClipboardWriteError extends Data.TaggedError('ClipboardWriteError')<{
		readonly message: string;
		readonly cause?: unknown;
	}> {}

	const monitor = getMonitorContext();
	let view = $derived(monitor.view);
	let copied = $state(false);
	let copyError = $state<string | null>(null);
	let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
	let destroyed = false;

	function resetCopyTimer(): void {
		if (destroyed) return;
		if (copyResetTimer) clearTimeout(copyResetTimer);
		copyResetTimer = setTimeout(() => {
			if (destroyed) return;
			copied = false;
			copyError = null;
		}, 2_000);
	}

	function copyLog(): void {
		copyError = null;
		const write = Effect.tryPromise({
			try: () => {
				if (!navigator.clipboard?.writeText) {
					return Promise.reject(new Error('Clipboard API is unavailable.'));
				}
				return navigator.clipboard.writeText(view.rawLog);
			},
			catch: (cause) =>
				new ClipboardWriteError({
					message: cause instanceof Error ? cause.message : 'Clipboard write failed.',
					cause
				})
		});

		void Effect.runPromiseExit(write).then((exit) => {
			if (destroyed) return;
			if (exit._tag === 'Success') {
				copied = true;
				resetCopyTimer();
				return;
			}
			copied = false;
			const failure = Cause.failureOption(exit.cause);
			copyError = failure._tag === 'Some' ? failure.value.message : 'Clipboard write failed.';
			resetCopyTimer();
		});
	}

	onDestroy(() => {
		destroyed = true;
		if (copyResetTimer) clearTimeout(copyResetTimer);
	});
</script>

<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
	<div class="flex flex-wrap items-center gap-3">
		<p class="font-mono text-xs text-muted-foreground tabular-nums">
			{view.rawLog.length.toLocaleString()} characters
		</p>
		{#if copyError}
			<p role="status" class="text-xs text-destructive">Copy failed: {copyError}</p>
		{/if}
	</div>
	<div class="flex items-center gap-1">
		<Button variant="ghost" size="sm" onclick={copyLog} disabled={!view.rawLog}>
			{#if copied}
				<Check /> Copied
			{:else}
				<Copy /> Copy log
			{/if}
		</Button>
		<Button
			variant="ghost"
			size="sm"
			onclick={() => monitor.dispatch({ type: 'clear-log' })}
			disabled={!view.rawLog}
		>
			<Trash2 /> Clear log
		</Button>
	</div>
</div>
<pre
	class="max-h-96 min-h-52 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground tabular-nums">{view.rawLog ||
		'No raw output received.'}</pre>
