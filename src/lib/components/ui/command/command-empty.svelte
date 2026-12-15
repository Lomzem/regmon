<script lang="ts">
	import { CommandEmpty as CommandEmptyPrimitive } from '@ui-sdk/svelte/command';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type CommandEmptyProps = ComponentProps<typeof CommandEmptyPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: CommandEmptyProps = $props();
</script>

<CommandEmptyPrimitive
	data-slot="command-empty"
	class={cn('px-3 py-6 text-center text-sm text-muted-foreground', className)}
	{...restProps}
/>
