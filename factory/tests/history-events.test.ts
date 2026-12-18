// The event count of a bounded history does not grow with the load of the machine: a workflow task that timed out (or failed) and was
// retried adds Scheduled, Started, TimedOut events and a rescheduled task, none of which the workflow's own work produced.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventsWithoutWastedTasks, type HistoryEvent } from "./temporal/history-events.ts";

type Ev = HistoryEvent & Record<string, unknown>;
const ev = (eventId: number, extra: Record<string, unknown> = {}): Ev => ({ eventId, ...extra });

/** One round of the workflow: a task (scheduled, started, completed), a timer started and fired: 5 events plus the marker. */
const round = (first: number): Ev[] => [
	ev(first, { workflowTaskScheduledEventAttributes: {} }),
	ev(first + 1, { workflowTaskStartedEventAttributes: { scheduledEventId: first } as never }),
	ev(first + 2, { workflowTaskCompletedEventAttributes: { scheduledEventId: first, startedEventId: first + 1 } as never }),
	ev(first + 3, { markerRecordedEventAttributes: {} }),
	ev(first + 4, { timerStartedEventAttributes: {} }),
	ev(first + 5, { timerFiredEventAttributes: {} }),
];

describe("eventsWithoutWastedTasks", () => {
	test("a history without retried workflow tasks is counted whole", () => {
		const events = [...round(1), ...round(7)];
		assert.equal(eventsWithoutWastedTasks(events), 12);
	});

	test("a workflow task that timed out under load adds nothing: the Scheduled, Started and TimedOut events of it are not counted", () => {
		const quiet = [...round(1), ...round(7)];
		const loaded = [
			...round(1),
			ev(7, { workflowTaskScheduledEventAttributes: {} }),
			ev(8, { workflowTaskStartedEventAttributes: { scheduledEventId: 7 } as never }),
			ev(9, { workflowTaskTimedOutEventAttributes: { scheduledEventId: 7, startedEventId: 8 } as never }),
			...round(10),
		];
		assert.equal(loaded.length, quiet.length + 3);
		assert.equal(eventsWithoutWastedTasks(loaded), eventsWithoutWastedTasks(quiet));
	});

	test("a failed workflow task is wasted the same way", () => {
		const loaded = [
			...round(1),
			ev(7, { workflowTaskScheduledEventAttributes: {} }),
			ev(8, { workflowTaskStartedEventAttributes: { scheduledEventId: 7 } as never }),
			ev(9, { workflowTaskFailedEventAttributes: { scheduledEventId: 7, startedEventId: 8 } as never }),
		];
		assert.equal(eventsWithoutWastedTasks(loaded), 6);
	});
});
