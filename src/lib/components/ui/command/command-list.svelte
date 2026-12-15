<script lang="ts">
	import { CommandList as CommandListPrimitive } from '@ui-sdk/svelte/command';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type CommandListProps = ComponentProps<typeof CommandListPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: CommandListProps = $props();
</script>

<CommandListPrimitive
	data-slot="command-list"
	class={cn('max-h-72 overflow-x-hidden overflow-y-auto p-1 outline-none', className)}
	{...restProps}
/>
