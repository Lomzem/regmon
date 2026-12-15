<script lang="ts">
	import { CommandItem as CommandItemPrimitive } from '@ui-sdk/svelte/command';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type CommandItemProps = ComponentProps<typeof CommandItemPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: CommandItemProps = $props();
</script>

<CommandItemPrimitive
	data-slot="command-item"
	class={cn(
		"relative flex cursor-default items-center gap-2 rounded-sm px-2 py-2 text-sm outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
		className
	)}
	{...restProps}
/>
