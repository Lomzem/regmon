<script lang="ts">
	import { Command as CommandPrimitive } from '@ui-sdk/svelte/command';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type CommandProps = ComponentProps<typeof CommandPrimitive> & {
		class?: string;
	};

	let {
		class: className,
		value = $bindable(),
		query = $bindable(),
		...restProps
	}: CommandProps = $props();
</script>

<CommandPrimitive
	bind:value
	bind:query
	data-slot="command"
	class={cn(
		'flex size-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground',
		className
	)}
	{...restProps}
/>
