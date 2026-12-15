<script lang="ts">
	import { DialogBackdrop as DialogBackdropPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogOverlayProps = ComponentProps<typeof DialogBackdropPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogOverlayProps = $props();
</script>

<DialogBackdropPrimitive
	data-slot="dialog-overlay"
	class={cn(
		'fixed inset-0 z-50 bg-background/80 backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
		className
	)}
	{...restProps}
/>
