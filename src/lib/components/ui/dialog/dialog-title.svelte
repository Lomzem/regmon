<script lang="ts">
	import { DialogTitle as DialogTitlePrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogTitleProps = ComponentProps<typeof DialogTitlePrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogTitleProps = $props();
</script>

<DialogTitlePrimitive
	data-slot="dialog-title"
	class={cn('text-base leading-none font-semibold tracking-tight text-foreground', className)}
	{...restProps}
/>
