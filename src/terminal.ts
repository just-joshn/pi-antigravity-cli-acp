import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute } from "node:path";

import {
	type CreateTerminalRequest,
	RequestError,
	type TerminalExitStatus,
	type TerminalOutputResponse,
} from "@agentclientprotocol/sdk/unstable";

const OUTPUT_LIMIT = 1024 * 1024;
const KILL_GRACE_MS = 1000;
const TRIM_FACTOR = 2;
const DRAIN_MS = 1000;
/** Process groups let a stop reach what the command started; Windows has none to signal. */
const GROUPS = process.platform !== "win32";

type Report = (sessionId: string, terminalId: string, output: string | undefined) => void;

interface Running {
	readonly sessionId: string;
	readonly child: ChildProcess;
	readonly output: string;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly limit: number;
	readonly reporting: boolean;
	readonly exit: TerminalExitStatus | undefined;
	readonly exited: Promise<TerminalExitStatus>;
}

function keepEnd(text: string, limit: number): string {
	const bytes = Buffer.from(text, "utf8");
	let start = bytes.length - limit;
	while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
	return bytes.subarray(start).toString("utf8");
}

function trimmed(running: Running): Running {
	if (running.bytes <= running.limit) return running;
	const output = keepEnd(running.output, running.limit);
	return { ...running, output, bytes: Buffer.byteLength(output), truncated: true };
}

function signal(child: ChildProcess, name: NodeJS.Signals) {
	if (GROUPS && child.pid !== undefined) {
		try {
			process.kill(-child.pid, name);
			return;
		} catch {}
	}
	child.kill(name);
}

export class Terminals {
	#all = new Map<string, Running>();
	#count = 0;
	#report: Report;

	constructor(report: Report) {
		this.#report = report;
	}

	create(request: CreateTerminalRequest, sessionCwd: string): { terminalId: string } {
		const cwd = request.cwd ?? sessionCwd;
		if (!isAbsolute(cwd)) throw RequestError.invalidParams(undefined, "the working directory must be absolute");
		const env = {
			...process.env,
			...Object.fromEntries((request.env ?? []).map(({ name, value }) => [name, value])),
		};
		const child = spawn(request.command, request.args ?? [], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: GROUPS,
		});
		this.#count += 1;
		const terminalId = `pi-terminal-${this.#count}`;
		this.#all.set(terminalId, {
			sessionId: request.sessionId,
			child,
			output: "",
			bytes: 0,
			truncated: false,
			limit: Math.max(0, Math.min(request.outputByteLimit ?? OUTPUT_LIMIT, OUTPUT_LIMIT)),
			reporting: false,
			exit: undefined,
			exited: this.#exited(terminalId, child),
		});
		const append = (text: string) => this.#append(terminalId, text);
		child.stdout?.setEncoding("utf8").on("data", append);
		child.stderr?.setEncoding("utf8").on("data", append);
		return { terminalId };
	}

	output(sessionId: string, terminalId: string): TerminalOutputResponse {
		const current = this.#get(sessionId, terminalId);
		if (current.reporting) this.#reportOutput(terminalId);
		const latest = this.#get(sessionId, terminalId);
		const kept = trimmed(latest);
		if (kept !== latest) this.#all.set(terminalId, kept);
		const { output, truncated, exit } = kept;
		return { output, truncated, ...(exit ? { exitStatus: exit } : {}) };
	}

	waitForExit(sessionId: string, terminalId: string): Promise<TerminalExitStatus> {
		return this.#get(sessionId, terminalId).exited;
	}

	kill(sessionId: string, terminalId: string): Record<string, never> {
		const { child } = this.#get(sessionId, terminalId);
		signal(child, "SIGTERM");
		setTimeout(() => signal(child, "SIGKILL"), KILL_GRACE_MS).unref();
		return {};
	}

	release(sessionId: string, terminalId: string): Record<string, never> {
		this.kill(sessionId, terminalId);
		if (this.#all.get(terminalId)?.reporting) this.#reportOutput(terminalId);
		this.#all.delete(terminalId);
		this.#report(sessionId, terminalId, undefined);
		return {};
	}

	releaseSession(sessionId: string) {
		for (const [terminalId, running] of [...this.#all])
			if (running.sessionId === sessionId) this.release(sessionId, terminalId);
	}

	releaseAll() {
		for (const [terminalId, running] of [...this.#all]) this.release(running.sessionId, terminalId);
	}

	#get(sessionId: string, terminalId: string): Running {
		const running = this.#all.get(terminalId);
		if (running?.sessionId !== sessionId) throw RequestError.invalidParams(undefined, `no terminal ${terminalId}`);
		return running;
	}

	#exited(terminalId: string, child: ChildProcess) {
		return new Promise<TerminalExitStatus>((resolve) => {
			const end = (exit: TerminalExitStatus) => {
				const running = this.#all.get(terminalId);
				if (running && !running.exit) this.#all.set(terminalId, { ...running, exit });
				resolve(running?.exit ?? exit);
			};
			const closed = new Promise<void>((done) => child.once("close", () => done()));
			child.once("exit", (exitCode, signalName) => {
				const drained = new Promise((done) => setTimeout(done, DRAIN_MS).unref());
				const finish = () => end({ exitCode, signal: signalName });
				void Promise.race([closed, drained]).then(finish, finish);
			});
			child.once("error", (error) => {
				this.#append(terminalId, `${error.message}\n`);
				end({ exitCode: null, signal: null });
			});
		});
	}

	#append(terminalId: string, text: string) {
		const running = this.#all.get(terminalId);
		if (!running) return;
		const grown = {
			...running,
			output: running.output + text,
			bytes: running.bytes + Buffer.byteLength(text),
		};
		const kept = grown.bytes > TRIM_FACTOR * grown.limit ? trimmed(grown) : grown;
		this.#all.set(terminalId, { ...kept, reporting: true });
		if (!running.reporting) setImmediate(() => this.#reportOutput(terminalId));
	}

	#reportOutput(terminalId: string) {
		const running = this.#all.get(terminalId);
		if (!running) return;
		const current = { ...trimmed(running), reporting: false };
		this.#all.set(terminalId, current);
		this.#report(current.sessionId, terminalId, current.output);
	}
}
