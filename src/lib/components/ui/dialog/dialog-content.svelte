<script lang="ts">
	import { DialogContent as DialogContentPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';
	import DialogBackdrop from './dialog-backdrop.svelte';

	type DialogContentProps = ComponentProps<typeof DialogContentPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogContentProps = $props();
</script>

<DialogBackdrop />
<DialogContentPrimitive
	data-slot="dialog-content"
	class={cn(
		'fixed top-1/2 left-1/2 z-50 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-md border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none',
		className
	)}
	{...restProps}
/>
