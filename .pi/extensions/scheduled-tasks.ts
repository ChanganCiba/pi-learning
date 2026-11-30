/**
 * Scheduled Tasks Extension (in-process)
 *
 * In-session scheduled tasks: one-shot reminders ("in 10m check whether CI
 * passed") and recurring prompts ("every 30m scan the dev server log").
 *
 * Timers live in the pi process, so tasks only fire while this session is
 * open. Tasks persist as session entries and are re-armed on session_start:
 * a one-shot task whose time passed while pi was closed fires immediately
 * with an "overdue" note; recurring tasks skip missed windows.
 *
 * Tools: schedule_task, schedule_list, schedule_cancel. Command: /schedules
 *
 * Design notes are recorded in learning-guide/scheduled-tasks.md.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Schedule =
	| { kind: "once"; runAtMs: number }
	| { kind: "every"; intervalMs: number; nextRunAtMs: number };

interface Task {
	id: string;
	name?: string;
	prompt: string;
	schedule: Schedule;
	createdAtMs: number;
	runCount: number;
}

interface PersistedState {
	nextId: number;
	tasks: Task[];
}

const CUSTOM_TYPE = "scheduled-tasks";
/** setTimeout caps at 2^31-1 ms (~24.8 days); longer delays are chained. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Floor for recurring intervals: prevents runaway token-burning loops. */
const MIN_EVERY_MS = 60_000;

export default function scheduledTasksExtension(pi: ExtensionAPI) {
	const tasks = new Map<string, Task>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let nextId = 1;

	// Full-snapshot persistence: the last entry on the branch wins on restore.
	function persist() {
		pi.appendEntry<PersistedState>(CUSTOM_TYPE, {
			nextId,
			tasks: Array.from(tasks.values()),
		});
	}

	function clearTimers() {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	}

	function nextRunMs(task: Task): number {
		return task.schedule.kind === "once" ? task.schedule.runAtMs : task.schedule.nextRunAtMs;
	}

	function arm(task: Task): void {
		armAt(task.id, nextRunMs(task));
	}

	function armAt(taskId: string, runAtMs: number): void {
		const existing = timers.get(taskId);
		if (existing) clearTimeout(existing);
		const delay = runAtMs - Date.now();
		if (delay > MAX_TIMEOUT_MS) {
			timers.set(
				taskId,
				setTimeout(() => armAt(taskId, runAtMs), MAX_TIMEOUT_MS),
			);
			return;
		}
		timers.set(
			taskId,
			setTimeout(() => fire(taskId), Math.max(0, delay)),
		);
	}

	function fire(taskId: string, note?: string): void {
		timers.delete(taskId);
		const task = tasks.get(taskId);
		if (!task) return;

		const title = task.name ? `${task.name} (${task.id})` : task.id;
		const suffix = note ? `, ${note}` : "";
		// followUp: when idle this starts a turn immediately; when the agent is
		// busy pi queues it until the current turn finishes (no own BusyQueue).
		pi.sendUserMessage(`[scheduled task ${title}${suffix}] ${task.prompt}`, {
			deliverAs: "followUp",
		});

		if (task.schedule.kind === "once") {
			tasks.delete(taskId);
		} else {
			task.runCount += 1;
			// Advance past missed windows so a blocked event loop or a late timer
			// never causes a burst of catch-up runs.
			let next = task.schedule.nextRunAtMs + task.schedule.intervalMs;
			const now = Date.now();
			if (next <= now) next = now + task.schedule.intervalMs;
			task.schedule.nextRunAtMs = next;
			arm(task);
		}
		persist();
	}

	function restore(ctx: ExtensionContext): void {
		clearTimers();
		tasks.clear();

		let state: PersistedState | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
				// Stored session entries are a trust boundary (session file on disk).
				state = entry.data as PersistedState | undefined;
			}
		}
		if (!state) return;

		nextId = state.nextId;
		const now = Date.now();
		for (const stored of state.tasks) {
			const task: Task = { ...stored, schedule: { ...stored.schedule } };
			tasks.set(task.id, task);
			if (task.schedule.kind === "once" && task.schedule.runAtMs <= now) {
				// Unlike a daemon, missing the moment is normal here (pi was closed).
				// A late reminder usually still carries value, so deliver it once.
				fire(task.id, "overdue: scheduled time passed while the session was closed");
				continue;
			}
			if (task.schedule.kind === "every" && task.schedule.nextRunAtMs <= now) {
				const missed = Math.ceil((now - task.schedule.nextRunAtMs) / task.schedule.intervalMs);
				task.schedule.nextRunAtMs += missed * task.schedule.intervalMs;
				if (task.schedule.nextRunAtMs <= now) {
					task.schedule.nextRunAtMs += task.schedule.intervalMs;
				}
			}
			arm(task);
		}
	}

	function describe(task: Task): string {
		const name = task.name ? ` "${task.name}"` : "";
		const when =
			task.schedule.kind === "once"
				? `once at ${formatTime(task.schedule.runAtMs)}`
				: `every ${formatDuration(task.schedule.intervalMs)}, next at ${formatTime(task.schedule.nextRunAtMs)}`;
		const runs = task.runCount > 0 ? `, ran ${task.runCount}x` : "";
		return `${task.id}${name}: ${when}${runs} — ${task.prompt}`;
	}

	pi.registerTool({
		name: "schedule_task",
		label: "Schedule Task",
		description:
			"Schedule a prompt to be sent to this session later: a one-shot follow-up " +
			"(after or at) or a recurring check (every). Tasks only fire while this pi " +
			"session is open; they are not system-level cron jobs. Provide exactly one " +
			"of after, at or every.",
		promptSnippet: "Schedule a one-shot or recurring follow-up prompt in this session",
		promptGuidelines: [
			"Use schedule_task when the user asks to be reminded later or to re-check external work (CI, deploys, long downloads) after a delay.",
			"schedule_task timers only run while this pi session is open; tell the user that when they ask for unattended scheduling.",
		],
		parameters: Type.Object({
			prompt: Type.String({
				minLength: 1,
				description: "Instructions to execute when the task fires. State what to check or do.",
			}),
			name: Type.Optional(Type.String({ minLength: 1, description: "Short task title." })),
			after: Type.Optional(
				Type.String({
					description: "One-shot delay from now, like 45s, 10m or 1h30m.",
				}),
			),
			at: Type.Optional(
				Type.Union([Type.String(), Type.Number()], {
					description: "One-shot absolute time: Unix milliseconds or a parseable date-time string.",
				}),
			),
			every: Type.Optional(
				Type.String({
					description: "Recurring interval like 5m or 1h. Minimum 1m.",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			const chosen = [params.after, params.at, params.every].filter((v) => v !== undefined);
			if (chosen.length !== 1) {
				throw new Error("Provide exactly one of after, at or every.");
			}

			let schedule: Schedule;
			if (params.after !== undefined) {
				const delayMs = parseDuration(params.after);
				if (delayMs === undefined) {
					throw new Error(`Invalid after duration: ${params.after}. Use forms like 45s, 10m, 1h30m.`);
				}
				schedule = { kind: "once", runAtMs: Date.now() + delayMs };
			} else if (params.at !== undefined) {
				const runAtMs = parseAt(params.at);
				if (runAtMs === undefined) {
					throw new Error(`Invalid at time: ${String(params.at)}.`);
				}
				if (runAtMs <= Date.now()) {
					throw new Error("at must be in the future.");
				}
				schedule = { kind: "once", runAtMs };
			} else {
				const intervalMs = parseDuration(params.every as string);
				if (intervalMs === undefined) {
					throw new Error(`Invalid every interval: ${params.every}. Use forms like 5m, 1h.`);
				}
				if (intervalMs < MIN_EVERY_MS) {
					throw new Error("every must be at least 1m.");
				}
				schedule = { kind: "every", intervalMs, nextRunAtMs: Date.now() + intervalMs };
			}

			const task: Task = {
				id: `task-${nextId++}`,
				...(params.name !== undefined ? { name: params.name } : {}),
				prompt: params.prompt,
				schedule,
				createdAtMs: Date.now(),
				runCount: 0,
			};
			tasks.set(task.id, task);
			arm(task);
			persist();

			return {
				content: [{ type: "text", text: `Scheduled ${describe(task)}` }],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "schedule_list",
		label: "List Scheduled Tasks",
		description: "List the scheduled tasks of this session with their next run times.",
		parameters: Type.Object({}),
		async execute() {
			const lines = Array.from(tasks.values()).map(describe);
			return {
				content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No scheduled tasks." }],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "schedule_cancel",
		label: "Cancel Scheduled Task",
		description: "Cancel a scheduled task by its ID (from schedule_task or schedule_list).",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1, description: "Task ID, like task-1." }),
		}),
		async execute(_toolCallId, params) {
			const task = tasks.get(params.task_id);
			if (!task) {
				throw new Error(`No scheduled task with id ${params.task_id}.`);
			}
			const timer = timers.get(task.id);
			if (timer) clearTimeout(timer);
			timers.delete(task.id);
			tasks.delete(task.id);
			persist();
			return {
				content: [{ type: "text", text: `Cancelled ${describe(task)}` }],
				details: undefined,
			};
		},
	});

	pi.registerCommand("schedules", {
		description: "Show scheduled tasks of this session",
		handler: async (_args, ctx) => {
			const lines = Array.from(tasks.values()).map(describe);
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No scheduled tasks.", "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("session_shutdown", async () => {
		clearTimers();
	});
}

/** Parse durations like 45s, 10m, 1h30m into milliseconds. */
function parseDuration(value: string): number | undefined {
	const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value.trim());
	if (!match || (match[1] === undefined && match[2] === undefined && match[3] === undefined)) {
		return undefined;
	}
	const ms =
		(Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
	return ms > 0 ? ms : undefined;
}

/** Parse an absolute time: Unix milliseconds or a Date.parse-able string. */
function parseAt(value: string | number): number | undefined {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	}
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

function formatTime(ms: number): string {
	return new Date(ms).toLocaleString();
}

function formatDuration(ms: number): string {
	const totalMinutes = Math.round(ms / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours > 0 && minutes > 0) return `${hours}h${minutes}m`;
	if (hours > 0) return `${hours}h`;
	return `${minutes}m`;
}
