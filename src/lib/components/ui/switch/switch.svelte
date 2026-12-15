<script lang="ts">
	import { Switch as SwitchPrimitive, SwitchThumb } from '@ui-sdk/svelte/switch';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type SwitchProps = ComponentProps<typeof SwitchPrimitive> & {
		size?: 'sm' | 'default';
		class?: string;
	};

	let {
		class: className,
		size = 'default',
		checked = $bindable(),
		...restProps
	}: SwitchProps = $props();
</script>

<SwitchPrimitive
	bind:checked
	data-slot="switch"
	data-size={size}
	class={cn(
		'group/switch inline-flex shrink-0 items-center rounded-full border border-transparent p-0.5 transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 data-checked:bg-primary data-unchecked:bg-input data-disabled:cursor-not-allowed data-disabled:opacity-50',
		size === 'sm' ? 'h-4 w-7' : 'h-5 w-9',
		className
	)}
	{...restProps}
>
	<SwitchThumb
		data-slot="switch-thumb"
		class={cn(
			'pointer-events-none block rounded-full bg-background shadow-xs transition-transform data-unchecked:translate-x-0',
			size === 'sm' ? 'size-3 data-checked:translate-x-3' : 'size-4 data-checked:translate-x-4'
		)}
	/>
</SwitchPrimitive>
