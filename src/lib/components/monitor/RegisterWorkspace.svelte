<script lang="ts">
	import Fuse from 'fuse.js';
	import Binoculars from '@lucide/svelte/icons/binoculars';
	import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
	import X from '@lucide/svelte/icons/x';
	import RawUartLog from '$lib/components/monitor/RawUartLog.svelte';
	import { Badge } from '$lib/components/ui/badge';
	import { Button, buttonVariants } from '$lib/components/ui/button';
	import { Card, CardContent } from '$lib/components/ui/card';
	import {
		Command,
		CommandEmpty,
		CommandInput,
		CommandItem,
		CommandList
	} from '$lib/components/ui/command';
	import { Popover, PopoverContent, PopoverTrigger } from '$lib/components/ui/popover';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
	import { getMonitorContext } from '$lib/monitor/context';
	import { formatHexByte } from '$lib/registers/types';
	import { cn } from '$lib/utils.js';

	const monitor = getMonitorContext();
	const addresses = Array.from({ length: 256 }, (_, address) => address);
	const nibbles = Array.from({ length: 16 }, (_, nibble) => nibble.toString(16).toUpperCase());

	let view = $derived(monitor.view);
	let watchSearchOpen = $state(false);
	let watchSearch = $state('');
	let watchSelection = $state<string | null>(null);
	let activeTab = $state<string | null>('all');

	let watchOptions = $derived(
		addresses.map((address) => {
			const register = view.registerMap?.registers.find(
				(candidate) => candidate.address === address
			);
			const fields = register?.fields
				.flatMap((field) => [field.name, field.displayName, field.description])
				.filter(Boolean)
				.join(' ');
			const hexAddress = formatHexByte(address);
			return {
				address,
				label: register?.displayName ?? register?.name ?? 'Unmapped register',
				fields: register?.fields.map((field) => field.displayName ?? field.name).join(', ') ?? '',
				search:
					`0x${hexAddress} ${hexAddress} ${address} ${register?.name ?? ''} ${register?.displayName ?? ''} ${register?.description ?? ''} ${fields ?? ''}`.toLowerCase()
			};
		})
	);

	let watchFuse = $derived(
		new Fuse(watchOptions, {
			keys: ['search'],
			threshold: 0.35,
			ignoreLocation: true
		})
	);

	let visibleWatchOptions = $derived.by(() => {
		const needle = watchSearch.trim().toLowerCase();
		return needle
			? watchFuse.search(needle, { limit: 32 }).map((result) => result.item)
			: watchOptions.slice(0, 32);
	});

	function inspectAddress(address: number): void {
		monitor.dispatch({ type: 'select-address', address });
	}

	function removeFromWatchlist(address: number): void {
		monitor.dispatch({
			type: 'set-watchlist',
			addresses: view.watchlist.filter((candidate) => candidate !== address)
		});
	}

	function addToWatchlist(address: number): void {
		monitor.dispatch({
			type: 'set-watchlist',
			addresses: [...view.watchlist, address]
		});
		watchSearch = '';
		watchSelection = null;
		watchSearchOpen = false;
	}

	function handleWatchAction(value: string): void {
		const address = Number(value);
		if (!Number.isInteger(address)) return;
		addToWatchlist(address);
	}
</script>

<Card>
	<CardContent>
		<Tabs bind:value={activeTab}>
			<TabsList variant="line">
				<TabsTrigger value="all">All registers</TabsTrigger>
				<TabsTrigger value="watchlist">
					Watchlist
					<Badge variant="secondary" class="font-mono tabular-nums">{view.watchlist.length}</Badge>
				</TabsTrigger>
				<TabsTrigger value="uart">Raw log</TabsTrigger>
			</TabsList>

			<TabsContent value="all">
				{#if !view.snapshot}
					<div
						class="flex min-h-56 flex-col items-center justify-center rounded-md border border-dashed border-border bg-muted/30 px-6 py-10 text-center"
					>
						<Binoculars class="mb-3 size-7 text-muted-foreground" />
						<p class="font-medium text-foreground">No register snapshot</p>
						<p class="mt-1 max-w-md text-xs text-muted-foreground">
							Connect a serial device or local OGP bridge to request the 256-byte register dump.
						</p>
					</div>
				{:else}
					<div class="overflow-x-auto pb-2" role="region" aria-label="256-byte register grid">
						<div class="grid w-max grid-cols-registers gap-1 font-mono tabular-nums">
							<div aria-hidden="true"></div>
							{#each nibbles as nibble (nibble)}
								<div class="flex h-7 items-center justify-center text-xs text-muted-foreground">
									{nibble}
								</div>
							{/each}
							{#each addresses as address (address)}
								{#if address % 16 === 0}
									<div class="flex h-9 items-center justify-center text-xs text-muted-foreground">
										{formatHexByte(address).slice(0, 1)}x
									</div>
								{/if}
								{@const value = view.snapshot[address]}
								{@const changed =
									view.previousSnapshot !== null && view.previousSnapshot[address] !== value}
								{@const watched = view.watchlist.includes(address)}
								{@const selected = view.selectedAddress === address}
								<button
									type="button"
									class={cn(
										'relative flex h-9 w-10 items-center justify-center rounded-sm border font-mono text-xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
										changed
											? 'border-primary bg-primary/25 font-semibold text-primary'
											: selected
												? 'border-primary bg-primary/20 font-semibold text-primary'
												: value !== 0
													? 'border-border bg-accent text-accent-foreground hover:border-primary/60'
													: 'border-border bg-background text-muted-foreground hover:border-muted-foreground hover:text-foreground'
									)}
									onclick={() => inspectAddress(address)}
									aria-label={`Register 0x${formatHexByte(address)}, value 0x${formatHexByte(value)}${changed ? ', changed' : ''}${watched ? ', watched' : ''}`}
								>
									{formatHexByte(value)}
									{#if watched}
										<span
											class="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
											aria-hidden="true"
										></span>
									{/if}
								</button>
							{/each}
						</div>
					</div>
				{/if}
			</TabsContent>

			<TabsContent value="watchlist" class="space-y-4">
				<Popover bind:open={watchSearchOpen}>
					<PopoverTrigger
						class={cn(
							buttonVariants({ variant: 'outline' }),
							'w-full justify-between font-normal text-muted-foreground'
						)}
						aria-label="Add register to watchlist"
					>
						<span>Find a register, field, or address</span>
						<ChevronsUpDown class="size-4 opacity-60" />
					</PopoverTrigger>
					<PopoverContent class="w-anchor p-0" align="start">
						<Command
							bind:value={watchSelection}
							bind:query={watchSearch}
							filter={false}
							autoHighlight
							onAction={handleWatchAction}
						>
							<CommandInput
								placeholder="Search registers and fields"
								aria-label="Search registers and fields"
							/>
							<CommandList>
								{#each visibleWatchOptions as option (option.address)}
									<CommandItem value={String(option.address)}>
										<span class="w-11 shrink-0 font-mono text-xs text-primary tabular-nums">
											0x{formatHexByte(option.address)}
										</span>
										<span class="min-w-0">
											<span class="block truncate text-sm text-foreground">{option.label}</span>
											{#if option.fields}
												<span class="block truncate text-xs text-muted-foreground">
													{option.fields}
												</span>
											{/if}
										</span>
									</CommandItem>
								{/each}
							</CommandList>
							<CommandEmpty>No matching register.</CommandEmpty>
						</Command>
					</PopoverContent>
				</Popover>

				{#if view.watchlist.length === 0}
					<div
						class="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground"
					>
						No watched addresses. Search above or open a register to pin it here.
					</div>
				{:else}
					<div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
						{#each view.watchlist as address (address)}
							{@const register = view.registerMap?.registers.find(
								(candidate) => candidate.address === address
							)}
							{@const value = view.snapshot ? view.snapshot[address] : null}
							<div class="group relative">
								<button
									type="button"
									class="flex w-full items-center justify-between rounded-md border border-border bg-muted/40 p-3 pr-10 text-left transition-colors hover:border-primary/50 hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
									onclick={() => inspectAddress(address)}
									aria-label={`Inspect register 0x${formatHexByte(address)}`}
								>
									<span class="min-w-0">
										<span class="block font-mono text-xs text-primary tabular-nums">
											0x{formatHexByte(address)}
										</span>
										<span class="block truncate text-xs text-muted-foreground">
											{register?.displayName ?? register?.name ?? 'Unmapped register'}
										</span>
									</span>
									<span
										class={cn(
											'font-mono text-lg font-medium tabular-nums',
											value === null ? 'text-muted-foreground' : 'text-foreground'
										)}
									>
										{value === null ? '--' : formatHexByte(value)}
									</span>
								</button>
								<Button
									class="absolute top-1.5 right-1.5 opacity-70 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
									variant="ghost"
									size="icon-xs"
									onclick={() => removeFromWatchlist(address)}
									aria-label={`Remove register 0x${formatHexByte(address)} from watchlist`}
									title="Remove from watchlist"
								>
									<X />
								</Button>
							</div>
						{/each}
					</div>
				{/if}
			</TabsContent>

			<TabsContent value="uart">
				<RawUartLog />
			</TabsContent>
		</Tabs>
	</CardContent>
</Card>
