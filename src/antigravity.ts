import { type ExtensionAPI, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";

import { launch, type RunningAgent, resolveAgent } from "./agent.ts";
import { type Catalog, learn, PROVIDER, piModels, readCatalog, writeCatalog } from "./catalog.ts";
import { AcpClient, SignInRequired, type Workspace } from "./client.ts";
import { Conversation, parseAnchor } from "./conversation.ts";
import { answerElicitation } from "./elicit.ts";
import { readFlags } from "./flags.ts";
import { pick } from "./pick.ts";
import type { AcpSession, SessionHooks } from "./session.ts";
import { signIn } from "./sign-in.ts";
import { createStream, lastAnchor } from "./stream.ts";
import { choiceLabels, TOOL_NAME, toolArguments } from "./tool.ts";
import { workspaceFor } from "./workspace.ts";

const STARTUP_TIMEOUT_MS = 30_000;
const STATUS = "antigravity";
const PLAN = "antigravity-plan";
export const selected = (ctx: ExtensionContext | undefined) => ctx?.model?.provider === PROVIDER;

export function noSuchMode(wanted: string, session: AcpSession): string {
	const offered = session.choices("mode").map((mode) => mode.value);
	const available = offered.length ? ` Available: ${offered.join(", ")}.` : "";
	return `Antigravity has no "${wanted}" mode.${available}`;
}

type Host = Pick<ExtensionAPI, "getFlag" | "getActiveTools" | "setActiveTools" | "registerProvider">;

type ConnectionState =
	| { kind: "idle" }
	| { kind: "connecting"; agent: RunningAgent; ready: Promise<AcpClient> }
	| { kind: "connected"; agent: RunningAgent; client: AcpClient };

type ConversationState =
	| { kind: "none" }
	| { kind: "opening"; abort: AbortController; ready: Promise<Conversation> }
	| { kind: "live"; conversation: Conversation };

function sameLines(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((line, index) => line === b[index]);
}

export class Antigravity {
	#pi: Host;
	#catalogFile: string;
	#catalog: Catalog;
	#savedCatalog: string;
	#published = "";
	#pane: ExtensionContext | undefined;
	#running = false;
	#wantedMode: string | undefined;
	#connection: ConnectionState = { kind: "idle" };
	#conversation: ConversationState = { kind: "none" };
	#shownPlan: readonly string[] | undefined;
	#asking: Promise<unknown> = Promise.resolve();
	#stream = createStream({
		conversing: (piSessionId) =>
			this.#running && piSessionId !== undefined && piSessionId === this.#pane?.sessionManager.getSessionId(),
		open: (anchor, signal) => this.open(anchor, signal),
		restart: async (anchor, signal) => {
			const replaced = this.live?.session.id;
			this.#detachConversation("Antigravity session was replaced.");
			const reopen = anchor !== undefined && parseAnchor(anchor)?.sessionId === replaced ? undefined : anchor;
			const [conversation] = await Promise.all([
				this.open(reopen, signal),
				replaced === undefined ? undefined : this.#close(replaced),
			]);
			return conversation;
		},
		abandon: () => this.#lose(),
		noteTool: (tool) => {
			const { kind, title } = toolArguments(tool);
			this.#pane?.ui.notify(`Antigravity ${kind}: ${title}`, "info");
		},
	});

	constructor(pi: Host, catalogFile: string) {
		this.#pi = pi;
		this.#catalogFile = catalogFile;
		this.#catalog = readCatalog(catalogFile);
		this.#savedCatalog = JSON.stringify(this.#catalog);
	}

	get live(): Conversation | undefined {
		return this.#conversation.kind === "live" ? this.#conversation.conversation : undefined;
	}

	get modes() {
		return this.#catalog.modes;
	}

	get commands() {
		return this.live?.session.commands ?? this.#catalog.commands;
	}

	get selected() {
		return selected(this.#pane);
	}

	agentInfo() {
		return this.#connection.kind === "connected" ? this.#connection.client.agent : undefined;
	}

	publish() {
		const models = piModels(this.#catalog);
		const key = JSON.stringify(models);
		if (key === this.#published) return;
		this.#published = key;
		this.#pi.registerProvider({
			id: PROVIDER,
			name: "Antigravity (ACP)",
			auth: {
				apiKey: {
					name: "Signed in through the Antigravity agent",
					resolve: () => Promise.resolve({ auth: {}, source: "Antigravity agent" }),
				},
			},
			getModels: () => models,
			stream: this.#stream,
			streamSimple: this.#stream,
		});
	}

	sessionStarted(ctx: ExtensionContext) {
		this.#pane = ctx;
		const { mode } = readFlags(this.#pi);
		if (mode !== undefined) this.#wantedMode = mode;
		this.#syncTool();
		this.#showStatus();
	}

	modelSelected(ctx: ExtensionContext) {
		this.#pane = ctx;
		this.#syncTool();
		this.#showStatus();
	}

	runStarted(ctx: ExtensionContext) {
		this.#pane = ctx;
		this.#running = true;
	}

	async runEnded(ctx: ExtensionContext) {
		this.#pane = ctx;
		this.#running = false;
		if (this.live?.session.turn && !(await this.live.session.halt())) this.#lose();
		this.publish();
	}

	commandStarted(ctx: ExtensionContext) {
		this.#pane = ctx;
	}

	shutdown() {
		this.#forget();
	}

	modeChosen(id: string) {
		this.#wantedMode = id;
		this.#showStatus();
	}

	openFor(ctx: ExtensionContext): Promise<Conversation> {
		const messages = ctx.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
		return this.open(lastAnchor(messages).anchor);
	}

	open(anchor?: string, signal?: AbortSignal): Promise<Conversation> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.#conversation.kind === "live") return Promise.resolve(this.#conversation.conversation);
		if (this.#conversation.kind === "opening") return this.#wait(this.#conversation.ready, signal);
		const abort = new AbortController();
		const cancel = () => abort.abort(signal?.reason);
		signal?.addEventListener("abort", cancel, { once: true });
		const timeOut = () => abort.abort(new Error("Antigravity startup timed out."));
		const started = performance.now();
		let timer = setTimeout(timeOut, STARTUP_TIMEOUT_MS);
		const authenticate = async (work: () => ReturnType<typeof signIn>) => {
			clearTimeout(timer);
			const remaining = Math.max(0, STARTUP_TIMEOUT_MS - (performance.now() - started));
			try {
				return await work();
			} finally {
				if (!abort.signal.aborted) timer = setTimeout(timeOut, remaining);
			}
		};
		const ready = this.#wait(this.#start(anchor, abort.signal, authenticate), abort.signal)
			.then((conversation) => {
				if (this.#conversation.kind === "opening" && this.#conversation.abort === abort) {
					this.#conversation = { kind: "live", conversation };
					this.#absorb(conversation);
					this.#showStatus();
				}
				return conversation;
			})
			.catch((error: unknown) => {
				if (this.#conversation.kind === "opening" && this.#conversation.abort === abort) this.#lose();
				throw error;
			})
			.finally(() => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
			});
		this.#conversation = { kind: "opening", abort, ready };
		return ready;
	}

	#wait<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		if (!signal) return work;
		if (signal.aborted) return Promise.reject(signal.reason);
		let abort: () => void;
		return new Promise<T>((resolve, reject) => {
			abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			void work.then(resolve, reject);
		}).finally(() => signal.removeEventListener("abort", abort));
	}

	#showStatus() {
		const pane = this.#pane;
		if (!pane?.hasUI) return;
		const mode = this.live?.session.current("mode") ?? this.#wantedMode;
		pane.ui.setStatus(STATUS, selected(pane) && mode ? `agy mode: ${mode}` : undefined);
		this.#showPlan(pane);
	}

	#showPlan(pane: ExtensionContext) {
		const lines = selected(pane) ? this.live?.session.plan?.lines : undefined;
		if (sameLines(lines, this.#shownPlan)) return;
		this.#shownPlan = lines;
		pane.ui.setWidget(PLAN, lines ? [...lines] : undefined);
	}

	#syncTool() {
		const active = this.#pi.getActiveTools();
		const declared = active.includes(TOOL_NAME);
		const wanted = selected(this.#pane);
		if (wanted && !declared) this.#pi.setActiveTools([...active, TOOL_NAME]);
		else if (!wanted && declared) this.#pi.setActiveTools(active.filter((name) => name !== TOOL_NAME));
	}

	#absorb(conversation: Conversation) {
		const next = learn(this.#catalog, conversation.session);
		const serialized = JSON.stringify(next);
		if (serialized === this.#savedCatalog) return;
		this.#catalog = next;
		try {
			writeCatalog(this.#catalogFile, next);
			this.#savedCatalog = serialized;
		} catch {}
		if (!this.#running) this.publish();
	}

	#dialog<T>(show: () => Promise<T>): Promise<T> {
		const shown = this.#asking.then(show);
		this.#asking = shown.catch(() => {});
		return shown;
	}

	#hooks: SessionHooks = {
		askPermission: (tool, options, signal) =>
			this.#dialog(async () => {
				const pane = this.#pane;
				if (signal.aborted || !pane?.hasUI) return undefined;
				const { kind, title } = toolArguments(tool);
				const question = `Antigravity asks permission · ${kind}: ${title}`;
				return pick(pane.ui, question, options, choiceLabels(options), signal);
			}),
		elicit: (request, signal) =>
			this.#dialog(async () => {
				const pane = this.#pane;
				if (!pane?.hasUI) return { action: "cancel" };
				return answerElicitation(request, pane.ui, signal);
			}),
		changed: (kind) => {
			if (kind === "catalog" && this.live) this.#absorb(this.live);
			if (kind === "plan") {
				if (this.#pane?.hasUI) this.#showPlan(this.#pane);
			} else this.#showStatus();
		},
	};

	#detachConversation(reason: string) {
		if (this.#conversation.kind === "opening") this.#conversation.abort.abort(new Error(reason));
		else if (this.#conversation.kind === "live") this.#conversation.conversation.session.dispose();
		this.#conversation = { kind: "none" };
	}

	#forget() {
		this.#detachConversation("Antigravity connection closed.");
		const connection = this.#connection;
		this.#connection = { kind: "idle" };
		if (connection.kind === "idle") return;
		connection.agent.stop();
		if (connection.kind === "connected") connection.client.close();
	}

	#lose() {
		this.#forget();
		this.#showStatus();
	}

	async #connect(started: RunningAgent): Promise<AcpClient> {
		const identity = { name: "pi", title: "Pi", version: VERSION };
		const connected = await AcpClient.connect(started.stream, identity, this.#hooks);
		if (this.#connection.kind !== "connecting" || this.#connection.agent !== started) {
			connected.close();
			throw new Error("Antigravity connection was replaced.");
		}
		this.#connection = { kind: "connected", agent: started, client: connected };
		const ended = () => {
			if (this.#connection.kind !== "idle" && this.#connection.agent === started) this.#lose();
		};
		void connected.closed.then(ended, ended);
		return connected;
	}

	async #close(sessionId: string) {
		if (this.#connection.kind !== "connected") return;
		await this.#connection.client.closeSession(sessionId).catch(() => {});
	}

	async #reopen(connected: AcpClient, anchor: string, where: Workspace) {
		const at = parseAnchor(anchor);
		const session = at && (await connected.loadSession(at.sessionId, where));
		if (!session) return undefined;
		if (session.turns === at.turns) return new Conversation(session, connected.accepts, anchor);
		await connected.closeSession(session.id).catch(() => {});
		return undefined;
	}

	connected(signal?: AbortSignal): Promise<AcpClient> {
		if (this.#connection.kind === "connected") return Promise.resolve(this.#connection.client);
		if (this.#connection.kind === "connecting") return this.#wait(this.#connection.ready, signal);
		const cwd = this.#pane?.cwd ?? process.cwd();
		const started = launch(resolveAgent(readFlags(this.#pi).agent), cwd);
		const deadline = signal ? undefined : new AbortController();
		const timer = deadline
			? setTimeout(() => deadline.abort(new Error("Antigravity startup timed out.")), STARTUP_TIMEOUT_MS)
			: undefined;
		const ready = this.#wait(this.#connect(started), signal ?? deadline?.signal)
			.catch((error: unknown) => {
				if (this.#connection.kind === "connecting" && this.#connection.agent === started) this.#forget();
				throw error;
			})
			.finally(() => {
				if (timer !== undefined) clearTimeout(timer);
			});
		this.#connection = { kind: "connecting", agent: started, ready };
		return ready;
	}

	disconnect() {
		this.#lose();
	}

	async #begin(connected: AcpClient, anchor: string | undefined, where: Workspace) {
		return (
			(anchor && (await this.#reopen(connected, anchor, where))) ||
			new Conversation(await connected.newSession(where), connected.accepts)
		);
	}

	async #start(
		anchor: string | undefined,
		signal: AbortSignal,
		authenticate: (work: () => ReturnType<typeof signIn>) => ReturnType<typeof signIn>,
	): Promise<Conversation> {
		const connected = await this.connected(signal);
		signal.throwIfAborted();
		const pane = this.#pane;
		const trusted = pane?.isProjectTrusted() ?? false;
		const { where, notes } = workspaceFor(this.#pi, pane?.cwd ?? process.cwd(), trusted);
		for (const note of notes) this.#pane?.ui.notify(note, "warning");
		for (const server of where.mcpServers ?? [])
			if (!connected.takes(server))
				this.#pane?.ui.notify(
					`MCP server ${server.name}: this agent takes no HTTP servers; it does not get it.`,
					"warning",
				);
		const conversation = await this.#begin(connected, anchor, where).catch(async (error: unknown) => {
			signal.throwIfAborted();
			const title = "Antigravity needs you to sign in";
			if (
				!(error instanceof SignInRequired) ||
				!(await authenticate(() => signIn(connected, this.#pane, title, signal)))
			)
				throw error;
			signal.throwIfAborted();
			return this.#begin(connected, anchor, where);
		});
		const { session } = conversation;
		try {
			signal.throwIfAborted();
			const wanted = this.#wantedMode;
			const mode = wanted === undefined ? undefined : await session.select("mode", wanted);
			signal.throwIfAborted();
			if (wanted !== undefined && mode === "unavailable") {
				this.#pane?.ui.notify(noSuchMode(wanted, session), "warning");
				this.#wantedMode = undefined;
			}
		} catch (error) {
			session.dispose();
			void connected.closeSession(session.id).catch(() => {});
			throw error;
		}
		return conversation;
	}
}
