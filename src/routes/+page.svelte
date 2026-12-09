<script lang="ts">
	import { onMount, onDestroy, tick } from "svelte";
	import {
		normalizeDisplayName,
		normalizeUsername,
		validatePassword,
		validateUsername,
		type PublicUser
	} from "$lib/auth";
	import Send from "@lucide/svelte/icons/send";
	import CheckCheck from "@lucide/svelte/icons/check-check";
	import Users from "@lucide/svelte/icons/users";
	import Pencil from "@lucide/svelte/icons/pencil";
	import Radio from "@lucide/svelte/icons/radio";
	import X from "@lucide/svelte/icons/x";
	import Check from "@lucide/svelte/icons/check";
	import Trash2 from "@lucide/svelte/icons/trash-2";
	import EllipsisVertical from "@lucide/svelte/icons/ellipsis-vertical";
	import LogOut from "@lucide/svelte/icons/log-out";

	interface Accomplishment {
		id: string;
		author_id?: string;
		author: string;
		department: string;
		summary: string;
		submitted_at: string;
		edited_at?: string | null;
	}

	type SessionUser = PublicUser;

	const WORKER_HTTP = "https://accomplishment-dashboard.xanxus-086.workers.dev";
	const WORKER_WS = "wss://accomplishment-dashboard.xanxus-086.workers.dev";
	const SESSION_KEY = "accomdurable-session";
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

	let sessionToken = $state("");
	let sessionUser = $state<SessionUser | null>(null);
	let username = $state("");
	let password = $state("");
	let confirmPassword = $state("");
	let displayName = $state("");
	let department = $state("");
	let summary = $state("");
	let reports = $state<Accomplishment[]>([]);
	let connected = $state(false);
	let httpReady = $state(false);
	const live = $derived(connected || httpReady);
	let submitting = $state(false);
	let authBusy = $state(false);
	let errorMsg = $state("");
	let authError = $state("");
	let authOpen = $state(false);
	let authMode = $state<"login" | "signup">("login");
	let logoutConfirmOpen = $state(false);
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

	const myName = $derived(sessionUser?.displayName.trim() ?? "");
	const hasIdentity = $derived(!!sessionUser);

	function normalizeName(name: string) {
		return name.trim().replace(/\s+/g, " ").toLowerCase();
	}

	function isMine(item: Accomplishment) {
		if (!sessionUser) return false;
		if (item.author_id) return item.author_id === sessionUser.id;
		return normalizeName(item.author) === normalizeName(sessionUser.displayName);
	}

	function authHeaders(json = false): HeadersInit {
		const headers: Record<string, string> = {};
		if (json) headers["Content-Type"] = "application/json";
		if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
		return headers;
	}

	function persistSession(token: string, user: SessionUser) {
		sessionToken = token;
		sessionUser = user;
		localStorage.setItem(SESSION_KEY, JSON.stringify({ token, user }));
	}

	function clearSession() {
		sessionToken = "";
		sessionUser = null;
		localStorage.removeItem(SESSION_KEY);
	}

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
		if (!isMine(item) || !sessionToken) {
			openAuth("login");
			return;
		}
		closeMessageMenu();
		if (editingId === item.id) cancelEdit();
		const previous = reports;
		removeReport(item.id);

		void fetch(`${WORKER_HTTP}/api/accomplishments/${item.id}`, {
			method: "DELETE",
			headers: authHeaders(),
			signal: AbortSignal.timeout(8000)
		})
			.then(async (res) => {
				if (res.ok) {
					persistDeletedId(item.id);
					removeLocalEdit(item.id);
					return;
				}
				reports = previous;
				const data = await res.json().catch(() => ({}));
				errorMsg = data.error || "Could not delete that message.";
			})
			.catch(() => {
				reports = previous;
				errorMsg = "Could not delete that message.";
			});
	}

	function openAuth(mode: "login" | "signup" = sessionUser ? "login" : "login") {
		authMode = mode;
		authError = "";
		password = "";
		confirmPassword = "";
		if (sessionUser) {
			username = sessionUser.username;
			displayName = sessionUser.displayName;
			department = sessionUser.department;
		}
		authOpen = true;
	}

	function closeAuth() {
		if (!sessionUser) return;
		authOpen = false;
		authError = "";
		password = "";
		confirmPassword = "";
	}

	async function restoreSession() {
		try {
			const saved = localStorage.getItem(SESSION_KEY);
			if (!saved) return false;
			const parsed = JSON.parse(saved) as { token?: string; user?: SessionUser };
			if (!parsed.token) return false;
			sessionToken = parsed.token;
			const res = await fetch(`${WORKER_HTTP}/api/auth/me`, {
				headers: { Authorization: `Bearer ${parsed.token}` },
				signal: AbortSignal.timeout(8000)
			});
			if (!res.ok) {
				clearSession();
				return false;
			}
			const data = (await res.json()) as { user?: SessionUser };
			if (!data.user) {
				clearSession();
				return false;
			}
			persistSession(parsed.token, data.user);
			username = data.user.username;
			displayName = data.user.displayName;
			department = data.user.department;
			return true;
		} catch {
			return false;
		}
	}

	async function submitAuth() {
		if (authBusy) return;
		authError = "";
		const userName = normalizeUsername(username);
		const usernameError = validateUsername(userName);
		if (usernameError) {
			authError = usernameError;
			return;
		}
		const passwordError = validatePassword(password);
		if (passwordError) {
			authError = passwordError;
			return;
		}
		if (authMode === "signup") {
			const name = normalizeDisplayName(displayName || userName);
			if (name.length < 2) {
				authError = "Display name is required.";
				return;
			}
			if (password !== confirmPassword) {
				authError = "Passwords do not match.";
				return;
			}
		}

		authBusy = true;
		try {
			const path = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
			const res = await fetch(`${WORKER_HTTP}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(
					authMode === "signup"
						? {
								username: userName,
								password,
								displayName: normalizeDisplayName(displayName || userName),
								department: department.trim()
							}
						: { username: userName, password }
				)
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				token?: string;
				user?: SessionUser;
			};
			if (!res.ok || !data.token || !data.user) {
				throw new Error(data.error || "Could not sign in.");
			}
			persistSession(data.token, data.user);
			username = data.user.username;
			displayName = data.user.displayName;
			department = data.user.department;
			password = "";
			confirmPassword = "";
			authOpen = false;
		} catch (err) {
			authError = err instanceof Error ? err.message : "Could not sign in.";
		} finally {
			authBusy = false;
		}
	}

	function requestLogout() {
		logoutConfirmOpen = true;
	}

	function cancelLogout() {
		logoutConfirmOpen = false;
	}

	async function logout() {
		logoutConfirmOpen = false;
		const token = sessionToken;
		clearSession();
		closeAuth();
		if (token) {
			void fetch(`${WORKER_HTTP}/api/auth/logout`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` }
			}).catch(() => {});
		}
		authMode = "login";
		authOpen = true;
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
		socketStopped = false;
		reconnectDelay = 500;
		void restoreSession().then((ok) => {
			if (!ok) authOpen = true;
		});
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
		if (!sessionToken) {
			openAuth("login");
			return;
		}

		const id = editingId;
		const nextSummary = summary.trim();
		const current = reports.find((item) => item.id === id);
		if (!current) return;
		if (nextSummary === current.summary) {
			cancelEdit();
			return;
		}

		errorMsg = "";
		const previous = reports;
		const editedAt = new Date().toISOString();
		const updated = { ...current, summary: nextSummary, edited_at: editedAt };
		reports = reports.map((item) => (item.id === id ? updated : item));
		cancelEdit();

		try {
			const res = await fetch(`${WORKER_HTTP}/api/accomplishments/${id}`, {
				method: "PATCH",
				headers: authHeaders(true),
				body: JSON.stringify({
					summary: nextSummary
				}),
				signal: AbortSignal.timeout(8000)
			});
			const data = await res.json().catch(() => null);
			if (!res.ok) {
				reports = previous;
				errorMsg = data?.error || "Could not save that edit.";
				return;
			}
			if (data?.report) applyRemoteUpdate(data.report);
			persistLocalEdit(id, nextSummary, editedAt);
		} catch {
			reports = previous;
			errorMsg = "Could not save that edit.";
		}
	}

	async function submitReport() {
		if (editing) {
			await saveEdit();
			return;
		}
		if (!summary.trim() || submitting) return;
		if (!hasIdentity) {
			openAuth("login");
			return;
		}

		submitting = true;
		errorMsg = "";

		try {
			const res = await fetch(`${WORKER_HTTP}/api/accomplishments`, {
				method: "POST",
				headers: authHeaders(true),
				body: JSON.stringify({
					summary: summary.trim()
				})
			});

			const data = await res.json().catch(() => ({}));
			if (!res.ok) {
				throw new Error(data.error || "Failed to send message");
			}
			if (data.report && !reports.some((item) => item.id === data.report.id)) {
				reports = applyLocalState([...reports, data.report]);
				void scrollToBottom(true);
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

		<div class="flex max-w-[52%] items-center gap-1">
			<button
				type="button"
				class="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/5"
				onclick={() => {
					if (!hasIdentity) openAuth("login");
				}}
			>
				<div
					class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
					style="background: {hasIdentity ? avatarColor(myName) : '#3d4e5c'}"
				>
					{hasIdentity ? initials(myName) : "?"}
				</div>
				<div class="min-w-0 hidden sm:block">
					<p class="truncate text-[13px] font-medium leading-tight">
						{hasIdentity ? myName : "Sign in"}
					</p>
					<p class="truncate text-[11px] text-[#6d7f8f]">
						{hasIdentity
							? sessionUser?.department.trim() || `@${sessionUser?.username}`
							: "Create or use your account"}
					</p>
				</div>
			</button>
			{#if hasIdentity}
				<button
					type="button"
					class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#8ea6b7] transition hover:bg-white/5 hover:text-white"
					onclick={requestLogout}
					aria-label="Sign out"
				>
					<LogOut class="h-3.5 w-3.5" />
				</button>
			{/if}
		</div>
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
						: "Sign in to send a message…"}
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

{#if logoutConfirmOpen}
	<div
		class="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
		onclick={cancelLogout}
		onkeydown={(e) => e.key === "Escape" && cancelLogout()}
		role="presentation"
	>
		<div
			class="w-full max-w-sm rounded-2xl border border-white/10 bg-[#17212b] p-5 text-[#e4ecf2] shadow-2xl"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => e.stopPropagation()}
			role="dialog"
			tabindex="-1"
			aria-modal="true"
			aria-labelledby="logout-title"
		>
			<h2 id="logout-title" class="text-base font-semibold">Sign out?</h2>
			<p class="mt-1.5 text-[13px] leading-relaxed text-[#8ea6b7]">
				You’ll need your username and password to send messages again.
			</p>
			<div class="mt-4 grid grid-cols-2 gap-2">
				<button
					type="button"
					class="rounded-xl bg-[#242f3d] py-2.5 text-sm font-medium text-[#e4ecf2] hover:bg-white/10"
					onclick={cancelLogout}
				>
					Cancel
				</button>
				<button
					type="button"
					class="rounded-xl bg-[#e17076] py-2.5 text-sm font-semibold text-white hover:bg-[#d45d64]"
					onclick={() => void logout()}
				>
					Sign out
				</button>
			</div>
		</div>
	</div>
{/if}

{#if authOpen}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
		onclick={closeAuth}
		onkeydown={(e) => e.key === "Escape" && closeAuth()}
		role="presentation"
	>
		<div
			class="relative w-full max-w-sm rounded-2xl border border-white/10 bg-[#17212b] p-5 text-[#e4ecf2] shadow-2xl"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => e.stopPropagation()}
			role="dialog"
			tabindex="-1"
			aria-modal="true"
			aria-labelledby="auth-title"
		>
			{#if sessionUser}
				<button
					type="button"
					class="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full text-[#8ea6b7] transition hover:bg-white/10 hover:text-white"
					onclick={closeAuth}
					aria-label="Close"
				>
					<X class="h-4 w-4" />
				</button>
			{/if}
			<div class="mb-4 flex items-center gap-3 pr-8">
				<div
					class="flex h-12 w-12 items-center justify-center rounded-full text-sm font-bold text-white"
					style="background: {(displayName || username).trim()
						? avatarColor(displayName || username)
						: '#2aabee'}"
				>
					{(displayName || username).trim() ? initials(displayName || username) : "DA"}
				</div>
				<div>
					<h2 id="auth-title" class="text-base font-semibold text-[#e4ecf2]">
						{authMode === "signup" ? "Create an account" : "Sign in"}
					</h2>
					<p class="text-[13px] text-[#8ea6b7]">
						{authMode === "signup"
							? "Your account name is what the team sees in chat."
							: "Use your account to send and edit your reports."}
					</p>
				</div>
			</div>

			<form
				class="grid gap-2.5"
				onsubmit={(e) => {
					e.preventDefault();
					void submitAuth();
				}}
			>
				<div class="grid grid-cols-2 gap-1 rounded-xl bg-[#242f3d] p-1">
					<button
						type="button"
						class="rounded-lg py-2 text-[13px] font-medium {authMode === 'login'
							? 'bg-[#2aabee] text-white'
							: 'text-[#8ea6b7]'}"
						onclick={() => {
							authMode = "login";
							authError = "";
						}}
					>
						Sign in
					</button>
					<button
						type="button"
						class="rounded-lg py-2 text-[13px] font-medium {authMode === 'signup'
							? 'bg-[#2aabee] text-white'
							: 'text-[#8ea6b7]'}"
						onclick={() => {
							authMode = "signup";
							authError = "";
						}}
					>
						Sign up
					</button>
				</div>
				<input
					type="text"
					bind:value={username}
					autocomplete="username"
					placeholder="Username"
					class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
				/>
				<p class="px-1 text-[11px] text-[#6d7f8f]">
					3–32 characters. Letters, numbers, dots, underscores, or hyphens.
				</p>
				{#if authMode === "signup"}
					<input
						type="text"
						bind:value={displayName}
						autocomplete="name"
						placeholder="Display name"
						class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
					/>
					<input
						type="text"
						bind:value={department}
						autocomplete="organization"
						placeholder="Office / Division (optional)"
						class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
					/>
				{/if}
				<input
					type="password"
					bind:value={password}
					autocomplete={authMode === "signup" ? "new-password" : "current-password"}
					placeholder={authMode === "signup" ? "Password (8+ characters)" : "Password"}
					class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
				/>
				{#if authMode === "signup"}
					<input
						type="password"
						bind:value={confirmPassword}
						autocomplete="new-password"
						placeholder="Confirm password"
						class="rounded-xl border-0 bg-[#242f3d] px-3 py-2.5 text-sm text-[#e4ecf2] outline-none placeholder:text-[#6d7f8f]"
					/>
				{/if}
				{#if authError}
					<p class="text-[12px] leading-relaxed text-[#f28b82]">{authError}</p>
				{/if}
				<button
					type="submit"
					class="mt-1 rounded-xl bg-[#2aabee] py-2.5 text-sm font-semibold text-white hover:bg-[#229ed9] disabled:opacity-40"
					disabled={authBusy}
				>
					{authBusy
						? "Please wait…"
						: authMode === "signup"
							? "Create account"
							: "Sign in"}
				</button>
			</form>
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
