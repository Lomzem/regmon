<script lang="ts">
	import { ConnectionControl } from '$lib/features/device-session';
	import type { MonitorModel } from './model.svelte';

	let { model }: { model: MonitorModel } = $props();
</script>

<header class="sticky top-0 z-20 border-b border-border bg-background/95 backdrop-blur-xs">
	<div class="mx-auto flex min-h-12 w-full max-w-7xl items-center justify-between gap-3 px-4 py-1">
		<h1 class="shrink-0 font-mono text-base font-semibold tracking-tight text-foreground">
			regmon
		</h1>
		<ConnectionControl session={model.session} />
	</div>
</header>
