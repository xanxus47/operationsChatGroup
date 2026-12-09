<script lang="ts">
	import { onMount, onDestroy, tick } from "svelte";
	import Send from "@lucide/svelte/icons/send";
	import CheckCheck from "@lucide/svelte/icons/check-check";
	import Users from "@lucide/svelte/icons/users";
	import Pencil from "@lucide/svelte/icons/pencil";
	import Radio from "@lucide/svelte/icons/radio";
	import X from "@lucide/svelte/icons/x";
	import Check from "@lucide/svelte/icons/check";
	import Trash2 from "@lucide/svelte/icons/trash-2";
	import EllipsisVertical from "@lucide/svelte/icons/ellipsis-vertical";

	interface Accomplishment {
		id: string;
		author: string;
		department: string;
		summary: string;
		submitted_at: string;
		edited_at?: string;
	}

	const WORKER_HTTP = "https://accomplishment-dashboard.xanxus-086.workers.dev";
	const WORKER_WS = "wss://accomplishment-dashboard.xanxus-086.workers.dev";
	const IDENTITY_KEY = "accomdurable-identity";
	const EDITS_KEY = "accomdurable-edits";
	const DELETES_KEY = "accomdurable-deletes";

	const AVATAR_COLORS = [
		"#e17076",
		"#faa774",
		"#a695e7",
		"#7bc862",
		"#6ec9cb",
		"#65aadd",
		"#ee7aae",
		"#eeaf54"
	];

	let author = $state("");
	let department = $state("");
	let claimedName = $state("");
	let claimedDepartment = $state("");
	let summary = $state("");
	let reports = $state<Accomplishment[]>([]);
	let connected = $state(false);
	let httpReady = $state(false);
	const live = $derived(connected || httpReady);
	let submitting = $state(false);
	let errorMsg = $state("");
	let identityOpen = $state(false);
	let threadEl = $state<HTMLDivElement | null>(null);
	let composerEl = $state<HTMLTextAreaElement | null>(null);
	let editingId = $state<string | null>(null);
	let editing = $derived(editingId !== null);
	let menuOpenId = $state<string | null>(null);

	let ws: WebSocket | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let reconnectDelay = 500;
	let socketStopped = false;
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	function closeMessageMenu() {
		menuOpenId = null;
	}

	function toggleMessageMenu(id: string, event: MouseEvent) {
		event.stopPropagation();
		menuOpenId = menuOpenId === id ? null : id;
	}

	const chronological = $derived(
		[...reports].sort(
			(a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime()
		)
	);

	const myName = $derived(claimedName.trim());
	const hasIdentity = $derived(myName.length > 0);

	function normalizeName(name: string) {
		return name.trim().replace(/\s+/g, " ").toLowerCase();
	}

	function isMine(item: Accomplishment) {
		return hasIdentity && normalizeName(item.author) === normalizeName(myName);
	}

	function isNameTaken(name: string) {
		const key = normalizeName(name);
		if (!key) return false;
		if (key === normalizeName(claimedName)) return false;
		return reports.some((item) => normalizeName(item.author) === key);
	}

	function suggestUniqueName(name: string) {
		const base = name.trim().replace(/\s+/g, " ");
		if (!base) return "";
		if (!isNameTaken(base)) return base;
		let n = 2;
		while (isNameTaken(`${base} ${n}`)) n += 1;
		return `${base} ${n}`;
	}

	const nameConflict = $derived(isNameTaken(author));
	const uniqueSuggestion = $derived(nameConflict ? suggestUniqueName(author) : "");

	function initials(name: string) {
		const parts = name.trim().split(/\s+/).filter(Boolean);
		if (parts.length === 0) return "?";
		if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
		return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
	}

	function avatarColor(name: string) {
		let hash = 0;
		for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
		return AVATAR_COLORS[hash % AVATAR_COLORS.length];
	}

	function formatTime(iso: string) {
		return new Date(iso).toLocaleTimeString("en-PH", {
			hour: "2-digit",
			minute: "2-digit"
		});
	}

	function formatDateLabel(iso: string) {
		const date = new Date(iso);
		const today = new Date();
		const yesterday = new Date();
		yesterday.setDate(today.getDate() - 1);

		if (date.toDateString() === today.toDateString()) return "Today";
		if (date.toDateString() === yesterday.toDateString()) return "Yesterday";

		return date.toLocaleDateString("en-PH", {
			weekday: "short",
			month: "short",
			day: "numeric"
		});
	}

	function sameDay(a: string, b: string) {
		return new Date(a).toDateString() === new Date(b).toDateString();
	}

	function showDateChip(index: number) {
		if (index === 0) return true;
		return !sameDay(chronological[index].submitted_at, chronological[index - 1].submitted_at);
	}

	function showAuthorMeta(index: number) {
		const item = chronological[index];
		if (isMine(item)) return false;
		if (index === 0) return true;
		const prev = chronological[index - 1];
		return prev.author !== item.author || showDateChip(index);
	}

	function showAvatar(index: number) {
		const item = chronological[index];
		if (isMine(item)) return false;
		const next = chronological[index + 1];
		if (!next) return true;
		return next.author !== item.author || !sameDay(item.submitted_at, next.submitted_at);
	}

	function clusteredTail(index: number) {
		const next = chronological[index + 1];
		if (!next) return true;
		const item = chronological[index];
		return next.author !== item.author || !sameDay(item.submitted_at, next.submitted_at);
	}

	async function scrollToBottom(smooth = false) {
		await tick();
		if (!threadEl) return;
		threadEl.scrollTo({
			top: threadEl.scrollHeight,
			behavior: smooth ? "smooth" : "auto"
		});
	}

	function persistIdentity() {
		localStorage.setItem(
			IDENTITY_KEY,
			JSON.stringify({ author: claimedName.trim(), department: claimedDepartment.trim() })
		);
	}

	function loadLocalEdits() {
		try {
			const raw = localStorage.getItem(EDITS_KEY);
			if (!raw) return {} as Record<string, { summary: string; edited_at: string }>;
			return JSON.parse(raw) as Record<string, { summary: string; edited_at: string }>;
		} catch {
			return {} as Record<string, { summary: string; edited_at: string }>;
		}
	}

	function persistLocalEdit(id: string, nextSummary: string, editedAt: string) {
		const edits = loadLocalEdits();
		edits[id] = { summary: nextSummary, edited_at: editedAt };
		localStorage.setItem(EDITS_KEY, JSON.stringify(edits));
	}

	function applyLocalEdits(items: Accomplishment[]) {
		const edits = loadLocalEdits();
		return items.map((item) => {
			const overlay = edits[item.id];
			if (!overlay) return item;
			return { ...item, summary: overlay.summary, edited_at: overlay.edited_at };
		});
	}

	function loadDeletedIds() {
		try {
			const raw = localStorage.getItem(DELETES_KEY);
			if (!raw) return [] as string[];
			const parsed = JSON.parse(raw) as unknown;
			return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
		} catch {
			return [] as string[];
		}
	}

	function persistDeletedId(id: string) {
		const ids = new Set(loadDeletedIds());
		ids.add(id);
		localStorage.setItem(DELETES_KEY, JSON.stringify([...ids]));
	}

	function removeLocalEdit(id: string) {
		const edits = loadLocalEdits();
		if (!(id in edits)) return;
		delete edits[id];
		localStorage.setItem(EDITS_KEY, JSON.stringify(edits));
	}

	function applyLocalState(items: Accomplishment[]) {
		const deleted = new Set(loadDeletedIds());
		return applyLocalEdits(items.filter((item) => !deleted.has(item.id)));
	}

	function applyRemoteUpdate(report: Accomplishment) {
		if (loadDeletedIds().includes(report.id)) return;
		reports = reports.map((item) => (item.id === report.id ? { ...item, ...report } : item));
	}

	function removeReport(id: string) {
		reports = reports.filter((item) => item.id !== id);
	}

	function deleteMessage(item: Accomplishment) {
		if (!isMine(item)) return;
		closeMessageMenu();
		if (editingId === item.id) cancelEdit();
		removeReport(item.id);
		persistDeletedId(item.id);
		removeLocalEdit(item.id);

		void fetch(`${WORKER_HTTP}/api/accomplishments/${item.id}`, {
			method: "DELETE",
			signal: AbortSignal.timeout(4000)
		}).catch(() => {
			/* keep the local delete if the worker has no delete route yet */
		});
	}

	function openIdentity() {
		author = claimedName;
		department = claimedDepartment;
		identityOpen = true;
	}

	function saveIdentity() {
		if (!author.trim() || nameConflict) return;
		claimedName = author.trim().replace(/\s+/g, " ");
		claimedDepartment = department.trim();
		author = claimedName;
		department = claimedDepartment;
		persistIdentity();
		identityOpen = false;
	}

	function closeIdentity() {
		author = claimedName;
		department = claimedDepartment;
		identityOpen = false;
	}

	function useSuggestedName() {
		if (!uniqueSuggestion) return;
		author = uniqueSuggestion;
	}

	function resizeComposer() {
		if (!composerEl) return;
		composerEl.style.height = "auto";
		composerEl.style.height = `${Math.min(composerEl.scrollHeight, 140)}px`;
	}

	async function loadReportsHttp() {
		try {
			const res = await fetch(`${WORKER_HTTP}/api/accomplishments`, {
				signal: AbortSignal.timeout(8000)
			});
			if (!res.ok) return;
			const data = (await res.json()) as { items?: Accomplishment[] };
			if (!Array.isArray(data.items)) return;
			httpReady = true;
			reports = applyLocalState(data.items);
			void scrollToBottom(false);
		} catch {
			/* websocket is the live source; this is only a fallback */
		}
	}

	function clearReconnectTimer() {
		if (!reconnectTimer) return;
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}

	function detachSocket() {
		if (!ws) return;
		ws.onopen = null;
		ws.onmessage = null;
		ws.onerror = null;
		ws.onclose = null;
		if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
			ws.close();
		}
		ws = null;
	}

	function scheduleReconnect() {
		if (socketStopped) return;
		clearReconnectTimer();
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connectWebSocket();
		}, reconnectDelay);
		reconnectDelay = Math.min(Math.round(reconnectDelay * 1.6), 4000);
	}

	function connectWebSocket() {
		if (socketStopped) return;
		clearReconnectTimer();
		detachSocket();

		const socket = new WebSocket(`${WORKER_WS}/ws`);
		ws = socket;

		socket.onopen = () => {
			if (socketStopped || ws !== socket) return;
			connected = true;
			httpReady = true;
			reconnectDelay = 500;
			stopHttpPoll();
		};

		socket.onmessage = (event) => {
			if (ws !== socket) return;
			let msg: {
				type?: string;
				items?: Accomplishment[];
				report?: Accomplishment;
				item?: Accomplishment;
				id?: string;
			};
			try {
				msg = JSON.parse(event.data);
			} catch {
				return;
			}
			if (msg.type === "init") {
				reports = applyLocalState(msg.items ?? []);
				void scrollToBottom(false);
			} else if (msg.type === "new_report" && msg.report) {
				if (!reports.some((r) => r.id === msg.report!.id)) {
					reports = applyLocalState([...reports, msg.report]);
					void scrollToBottom(true);
				}
			} else if (
				(msg.type === "edit_report" ||
					msg.type === "updated_report" ||
					msg.type === "report_updated") &&
				(msg.report || msg.item)
			) {
				applyRemoteUpdate(msg.report ?? msg.item!);
			} else if (
				(msg.type === "delete_report" || msg.type === "deleted_report") &&
				(msg.id || msg.report?.id)
			) {
				const id = String(msg.id ?? msg.report?.id);
				persistDeletedId(id);
				removeReport(id);
			}
		};

		socket.onclose = () => {
			if (socketStopped || ws !== socket) return;
			connected = false;
			ws = null;
			startHttpPoll();
			scheduleReconnect();
		};
	}

	function startHttpPoll() {
		if (pollTimer || socketStopped) return;
		pollTimer = setInterval(() => {
			if (!connected) void loadReportsHttp();
		}, 4000);
	}

	function stopHttpPoll() {
		if (!pollTimer) return;
		clearInterval(pollTimer);
		pollTimer = null;
	}

	function stopWebSocket() {
		socketStopped = true;
		connected = false;
		clearReconnectTimer();
		stopHttpPoll();
		detachSocket();
	}

	onMount(() => {
		try {
			const saved = localStorage.getItem(IDENTITY_KEY);
			if (saved) {
				const parsed = JSON.parse(saved) as { author?: string; department?: string };
				author = parsed.author ?? "";
				department = parsed.department ?? "";
				claimedName = author;
				claimedDepartment = department;
			}
		} catch {
			/* ignore */
		}

		if (!claimedName.trim()) identityOpen = true;
		socketStopped = false;
		reconnectDelay = 500;
		void loadReportsHttp();
		startHttpPoll();
		connectWebSocket();
		window.addEventListener("pointerdown", closeMessageMenu);
		window.addEventListener("keydown", onMenuKeydown);
		return () => {
			stopWebSocket();
			window.removeEventListener("pointerdown", closeMessageMenu);
			window.removeEventListener("keydown", onMenuKeydown);
		};
	});

	function onMenuKeydown(event: KeyboardEvent) {
		if (event.key === "Escape") closeMessageMenu();
	}

	onDestroy(() => {
		if (typeof window === "undefined") return;
		stopWebSocket();
	});

	async function startEdit(item: Accomplishment) {
		if (!isMine(item) || submitting) return;
		closeMessageMenu();
		editingId = item.id;
		summary = item.summary;
		errorMsg = "";
		await tick();
		resizeComposer();
		composerEl?.focus();
		composerEl?.setSelectionRange(summary.length, summary.length);
	}

	function cancelEdit() {
		editingId = null;
		summary = "";
		errorMsg = "";
		void tick().then(() => {
			resizeComposer();
			composerEl?.focus();
		});
	}

	async function saveEdit() {
		if (!editingId || !summary.trim() || submitting) return;

		const id = editingId;
		const nextSummary = summary.trim();
		const current = reports.find((item) => item.id === id);
		if (!current) return;
		if (nextSummary === current.summary) {
			cancelEdit();
			return;
		}

		errorMsg = "";
		const editedAt = new Date().toISOString();
		const updated = { ...current, summary: nextSummary, edited_at: editedAt };
		reports = reports.map((item) => (item.id === id ? updated : item));
		persistLocalEdit(id, nextSummary, editedAt);
		cancelEdit();

		void fetch(`${WORKER_HTTP}/api/accomplishments/${id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					summary: nextSummary,
					author: claimedName
				}),
			signal: AbortSignal.timeout(4000)
		})
			.then(async (res) => {
				if (!res.ok) return;
				const data = await res.json().catch(() => null);
				if (data?.report) applyRemoteUpdate(data.report);
			})
			.catch(() => {
				/* keep the local edit if the worker has no update route yet */
			});
	}

	async function submitReport() {
		if (editing) {
			await saveEdit();
			return;
		}
		if (!summary.trim() || submitting) return;
		if (!hasIdentity) {
			openIdentity();
			return;
		}

		submitting = true;
		errorMsg = "";
		persistIdentity();

		try {
			const res = await fetch(`${WORKER_HTTP}/api/accomplishments`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					author: claimedName || "Anonymous",
					department: claimedDepartment,
					summary: summary.trim()
				})
			});

			if (!res.ok) {
				const data = await res.json().catch(() => ({}));
				throw new Error(data.error || "Failed to submit report");
			}

			summary = "";
			await tick();
			resizeComposer();
			composerEl?.focus();
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : "Submission failed";
		} finally {
			submitting = false;
		}
	}

	function onComposerKeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && editing) {
			e.preventDefault();
			cancelEdit();
			return;
		}
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			void submitReport();
		}
	}
</script>

<div class="tg fixed inset-0 flex min-h-0 flex-col overflow-hidden bg-[#0e1621] text-[#e4ecf2]">
	<header class="flex shrink-0 items-center gap-3 border-b border-white/5 bg-[#17212b] px-4 py-2.5">
		<div
			class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white"
			style="background: linear-gradient(145deg, #2aabee, #229ed9)"
		>
			DA
		</div>
		<div class="min-w-0 flex-1">
			<h1 class="truncate text-[15px] font-semibold leading-tight">Operations Chat Box</h1>
			<p class="flex items-center gap-1.5 truncate text-[13px] text-[#6d7f8f]">
				<Users class="h-3.5 w-3.5" />
				{reports.length} {reports.length === 1 ? "report" : "reports"} today
				<span class="text-[#3d4e5c]">·</span>
				<span class={live ? "text-[#42d17a]" : "text-[#f28b82]"}>
					{live ? "online" : "reconnecting…"}
				</span>
			</p>
		</div>

		<button
			type="button"
			class="flex max-w-[46%] items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/5"
			onclick={openIdentity}
		>
			<div
				class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
				style="background: {hasIdentity ? avatarColor(myName) : '#3d4e5c'}"
			>
				{hasIdentity ? initials(myName) : "?"}
			</div>
			<div class="min-w-0 hidden sm:block">
				<p class="truncate text-[13px] font-medium leading-tight">
					{hasIdentity ? myName : "Set your name"}
				</p>
				<p class="truncate text-[11px] text-[#6d7f8f]">
					{department.trim() || "Tap to edit identity"}
				</p>
			</div>
			<Pencil class="h-3.5 w-3.5 shrink-0 text-[#6d7f8f]" />
		</button>
	</header>

	<div bind:this={threadEl} class="tg-wallpaper min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-6">
		{#if chronological.length === 0}
			<div class="flex h-full min-h-[16rem] items-center justify-center">
				<div class="max-w-sm rounded-2xl bg-[#1d2c3a]/90 px-5 py-4 text-center shadow-lg backdrop-blur">
					<div class="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[#2aabee]/20">
						<Radio class="h-5 w-5 text-[#6ab2f2]" />
					</div>
					<p class="text-sm font-medium">No reports yet today</p>
					<p class="mt-1 text-[13px] leading-relaxed text-[#8ea6b7]">
						This is a live group feed. Send what you accomplished and it appears here for everyone.
					</p>
				</div>
			</div>
		{:else}
			<div class="mx-auto flex max-w-3xl flex-col gap-1 pb-2">
				{#each chronological as item, index (item.id)}
					{#if showDateChip(index)}
						<div class="my-2 flex justify-center">
							<span class="rounded-full bg-[#182533]/90 px-3 py-1 text-[12px] font-medium text-[#8ea6b7] shadow">
								{formatDateLabel(item.submitted_at)}
							</span>
						</div>
					{/if}

					<div class="group flex items-end gap-1.5 {isMine(item) ? 'justify-end' : 'justify-start'}">
						{#if !isMine(item)}
							<div class="mb-0.5 h-8 w-8 shrink-0">
								{#if showAvatar(index)}
									<div
										class="flex h-8 w-8 items-center justify-center rounded-full text-[11px] font-bold text-white"
										style="background: {avatarColor(item.author)}"
									>
										{initials(item.author)}
									</div>
								{/if}
							</div>
						{/if}

						{#if isMine(item)}
							<div
								class="relative mb-1 shrink-0"
								role="group"
								onpointerdown={(event) => event.stopPropagation()}
							>
								<button
									type="button"
									class="flex h-7 w-7 items-center justify-center rounded-full text-[#8ea6b7] transition hover:bg-white/10 hover:text-white {menuOpenId === item.id || editingId === item.id
										? 'text-[#6ab2f2]'
										: ''}"
									onclick={(event) => toggleMessageMenu(item.id, event)}
									aria-label="Message actions"
									aria-expanded={menuOpenId === item.id}
								>
									<EllipsisVertical class="h-4 w-4" />
								</button>
								{#if menuOpenId === item.id}
									<div
										class="absolute bottom-full right-0 z-30 mb-1 w-36 overflow-hidden rounded-xl border border-white/10 bg-[#17212b] py-1 shadow-xl"
										role="menu"
									>
										<button
											type="button"
											class="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-[#e4ecf2] hover:bg-white/5"
											onclick={() => startEdit(item)}
											role="menuitem"
										>
											<Pencil class="h-3.5 w-3.5 text-[#6ab2f2]" />
											Edit
										</button>
										<button
											type="button"
											class="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-[#f28b82] hover:bg-[#f28b82]/10"
											onclick={() => deleteMessage(item)}
											role="menuitem"
										>
											<Trash2 class="h-3.5 w-3.5" />
											Delete
										</button>
									</div>
								{/if}
							</div>
						{/if}

						<div
							class="tg-bubble max-w-[min(78%,32rem)] px-2.5 pb-1.5 pt-1 shadow-sm
							{isMine(item)
								? 'bg-[#2b5278] text-white'
								: 'bg-[#182533] text-[#e4ecf2]'}
							{editingId === item.id ? 'ring-1 ring-[#6ab2f2]/70' : ''}
							{isMine(item)
								? clusteredTail(index)
									? 'rounded-[16px] rounded-br-[4px]'
									: 'rounded-[16px]'
								: clusteredTail(index)
									? 'rounded-[16px] rounded-bl-[4px]'
									: 'rounded-[16px]'}"
						>
							{#if showAuthorMeta(index)}
								<p class="mb-0.5 text-[13px] font-semibold" style="color: {avatarColor(item.author)}">
									{item.author}
									{#if item.department}
										<span class="font-normal text-[#8ea6b7]"> · {item.department}</span>
									{/if}
								</p>
							{/if}

							<p class="whitespace-pre-wrap break-words text-[15px] leading-[1.35]">{item.summary}</p>
							<div
								class="mt-0.5 flex items-center justify-end gap-1 text-[11px]
								{isMine(item) ? 'text-white/70' : 'text-[#6d7f8f]'}"
							>
								{#if item.edited_at}
									<span>edited</span>
								{/if}
								<span>{formatTime(item.submitted_at)}</span>
								{#if isMine(item)}
									<CheckCheck class="h-3.5 w-3.5 text-[#6ab2f2]" />
								{/if}
							</div>
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>

	{#if errorMsg}
		<p class="shrink-0 bg-[#17212b] px-4 pb-1 text-center text-[12px] text-[#f28b82]">{errorMsg}</p>
	{/if}

	<form
		class="shrink-0 border-t border-white/5 bg-[#17212b] px-3 py-2.5"
		onsubmit={(e) => {
			e.preventDefault();
			void submitReport();
		}}
	>
		{#if editing}
			<div class="mx-auto mb-2 flex max-w-3xl items-center gap-2 rounded-xl bg-[#242f3d] px-3 py-2">
				<Pencil class="h-4 w-4 shrink-0 text-[#6ab2f2]" />
				<div class="min-w-0 flex-1">
					<p class="text-[12px] font-medium text-[#6ab2f2]">Editing message</p>
					<p class="truncate text-[12px] text-[#8ea6b7]">
						{reports.find((item) => item.id === editingId)?.summary}
					</p>
				</div>
				<button
					type="button"
					class="flex h-7 w-7 items-center justify-center rounded-full text-[#8ea6b7] hover:bg-white/10 hover:text-white"
					onclick={cancelEdit}
					aria-label="Cancel edit"
				>
					<X class="h-4 w-4" />
				</button>
			</div>
		{/if}
		<div class="mx-auto flex max-w-3xl items-end gap-2">
			<textarea
				bind:this={composerEl}
				bind:value={summary}
				rows="1"
				placeholder={editing
					? "Edit your message…"
					: hasIdentity
						? "Send a message now"
						: "Set your name first…"}
				disabled={!hasIdentity || submitting}
				onkeydown={onComposerKeydown}
				oninput={resizeComposer}
				class="max-h-[140px] min-h-[44px] flex-1 resize-none rounded-[22px] border-0 bg-[#242f3d] px-4 py-2.5 text-[15px] text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f] disabled:opacity-60"
			></textarea>
			<button
				type="submit"
				disabled={submitting || !summary.trim() || !hasIdentity}
				class="mb-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#2aabee] text-white transition hover:bg-[#229ed9] disabled:cursor-not-allowed disabled:opacity-40"
				aria-label={editing ? "Save edit" : "Send"}
			>
				{#if editing}
					<Check class="h-[18px] w-[18px]" />
				{:else}
					<Send class="h-[18px] w-[18px] translate-x-px" />
				{/if}
			</button>
		</div>
		<p class="mx-auto mt-1.5 max-w-3xl px-1 text-[11px] text-[#6d7f8f]">
			{editing
				? "Enter to save · Esc to cancel"
				: "Enter to send · Shift+Enter for a new line"}
		</p>
	</form>
</div>

{#if identityOpen}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
		onclick={closeIdentity}
		onkeydown={(e) => e.key === "Escape" && closeIdentity()}
		role="presentation"
	>
		<div
			class="relative w-full max-w-sm rounded-2xl border border-white/10 bg-[#17212b] p-5 text-[#e4ecf2] shadow-2xl"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => e.stopPropagation()}
			role="dialog"
			tabindex="-1"
			aria-modal="true"
			aria-labelledby="identity-title"
		>
			<button
				type="button"
				class="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full text-[#8ea6b7] transition hover:bg-white/10 hover:text-white"
				onclick={closeIdentity}
				aria-label="Close"
			>
				<X class="h-4 w-4" />
			</button>
			<div class="mb-4 flex items-center gap-3 pr-8">
				<div
					class="flex h-12 w-12 items-center justify-center rounded-full text-sm font-bold text-white"
					style="background: {author.trim() ? avatarColor(author) : '#2aabee'}"
				>
					{author.trim() ? initials(author) : "DA"}
				</div>
				<div>
					<h2 id="identity-title" class="text-base font-semibold text-[#e4ecf2]">Who is posting?</h2>
					<p class="text-[13px] text-[#8ea6b7]">Your name shows on every report you send.</p>
				</div>
			</div>

			<div class="grid gap-2.5">
				<input
					type="text"
					bind:value={author}
					placeholder="Full name"
					class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f] {nameConflict
						? 'ring-1 ring-[#f28b82]'
						: ''}"
				/>
				<input
					type="text"
					bind:value={department}
					placeholder="Office / Division (optional)"
					class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
				/>
				{#if nameConflict}
					<p class="text-[12px] leading-relaxed text-[#f28b82]">
						That name is already in the chat. Try
						<button
							type="button"
							class="font-semibold text-[#6ab2f2] underline-offset-2 hover:underline"
							onclick={useSuggestedName}
						>
							{uniqueSuggestion}
						</button>
						instead.
					</p>
				{/if}
				<button
					type="button"
					class="mt-1 rounded-xl bg-[#2aabee] py-2.5 text-sm font-semibold text-white hover:bg-[#229ed9] disabled:opacity-40"
					disabled={!author.trim() || nameConflict}
					onclick={saveIdentity}
				>
					Join the feed
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.tg-wallpaper {
		background-color: #0e1621;
		background-image:
			radial-gradient(circle at 18% 12%, rgba(42, 171, 238, 0.08), transparent 28%),
			radial-gradient(circle at 82% 88%, rgba(42, 171, 238, 0.06), transparent 32%),
			url("data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='%232aabee' fill-opacity='0.045'%3E%3Cpath d='M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z'/%3E%3C/g%3E%3C/svg%3E");
	}

	.tg :global(textarea) {
		field-sizing: content;
	}
</style>
