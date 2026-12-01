// The relay's effect of a `notify` outbox row (database.md "Notifications"; temporal.md "Delivery order"): an emergency action the
// factory took on its own (the critical reaction, the owner's stop-all) writes the order in the same transaction as the action, and
// the relay turns it into the owner's notice here. The order names its notice by `payload.event`, which is the notice type itself,
// and by `payload.dedup_key`, so a row delivered twice raises one open notice (`notifications_open_dedup`).

/** The notice types an outbox `notify` row may raise: each one is an emergency action the owner must see. */
export const NOTIFY_EVENTS = ["critical_reaction", "stop_all", "owner_token_issued"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export interface NotifyOrder {
	readonly eventType: NotifyEvent;
	readonly dedupKey: string;
}

/** Reads a `notify` payload; a string is the reason it cannot be delivered (the row then ends `failed`, loudly). */
export const readNotifyOrder = (payload: unknown): NotifyOrder | string => {
	const body = (payload ?? {}) as Record<string, unknown>;
	const event = body.event;
	if (typeof event !== "string" || !(NOTIFY_EVENTS as readonly string[]).includes(event)) return `notify row with an unknown event: ${String(event)}`;
	const dedupKey = body.dedup_key;
	if (typeof dedupKey !== "string" || dedupKey.trim() === "") return "notify row without dedup_key";
	return { eventType: event as NotifyEvent, dedupKey };
};
