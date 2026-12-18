// Counting the history events of a workflow run for a size bound (temporal.md "History size").
//
// The history a workflow produces is a function of its inputs, except for workflow tasks the server had to retry: a workflow task that
// is not answered within its timeout (a loaded machine replaying a long history) is recorded as WorkflowTaskScheduled, WorkflowTaskStarted
// and WorkflowTaskTimedOut (or WorkflowTaskFailed), and the server schedules the next one. That is a cost of the load of the moment, not of
// the work the workflow does: the steady cost of a round is the same with or without it, so a bound on events per round counts events
// without those wasted tasks.
// (@temporalio/proto is not a direct dependency: the shape of an event is typed here for the fields read.)
type Id = number | { toNumber(): number } | null | undefined;
interface TaskEnd { scheduledEventId?: Id; startedEventId?: Id }
export interface HistoryEvent {
	eventId?: Id;
	workflowTaskTimedOutEventAttributes?: TaskEnd | null;
	workflowTaskFailedEventAttributes?: TaskEnd | null;
}

/** The event ids of the Scheduled and Started events of every workflow task that ended as timed out or failed instead of completing. */
const wastedTaskEventIds = (events: readonly HistoryEvent[]): Set<number> => {
	const wasted = new Set<number>();
	for (const event of events) {
		const failedScheduled = event.workflowTaskTimedOutEventAttributes?.scheduledEventId ?? event.workflowTaskFailedEventAttributes?.scheduledEventId;
		if (failedScheduled === undefined || failedScheduled === null) continue;
		wasted.add(Number(failedScheduled));
		const started = event.workflowTaskTimedOutEventAttributes?.startedEventId ?? event.workflowTaskFailedEventAttributes?.startedEventId;
		if (started !== undefined && started !== null) wasted.add(Number(started));
		wasted.add(Number(event.eventId));
	}
	return wasted;
};

/** The number of events of a history without the workflow tasks that timed out or failed (and their Scheduled, Started and TimedOut/Failed events). */
export const eventsWithoutWastedTasks = (events: readonly HistoryEvent[]): number => {
	const wasted = wastedTaskEventIds(events);
	return events.filter((event) => !wasted.has(Number(event.eventId))).length;
};
