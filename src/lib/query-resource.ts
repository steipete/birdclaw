import {
	getConversationThread,
	listDmConversations,
	type DmMessageCursor,
} from "./dm-read-model";
import { listTimelineItems } from "./timeline-read-model";
import type { QueryResponse } from "./api-contracts";
import type { DmQuery, TimelineQuery } from "./types";

export type { QueryResponse } from "./api-contracts";

type DmFilters = DmQuery & {
	conversationId?: string;
	view?: "list" | "conversation";
	messageLimit?: number;
	before?: DmMessageCursor;
};

export function queryResource(
	resource: "home" | "mentions" | "authored" | "search" | "dms",
	filters: TimelineQuery | DmFilters,
): QueryResponse {
	if (resource === "dms") {
		const dmFilters = filters as DmFilters;
		const thread = (id?: string) =>
			id
				? getConversationThread(id, {
						account: dmFilters.account,
						messageLimit: dmFilters.messageLimit,
						before: dmFilters.before,
					})
				: null;
		if (dmFilters.view === "conversation") {
			return {
				resource,
				items: [],
				selectedConversation: thread(dmFilters.conversationId),
			};
		}
		const items = listDmConversations(dmFilters);
		if (dmFilters.view === "list") return { resource, items };
		const requestedConversationId = dmFilters.conversationId;
		const selectedConversationId =
			requestedConversationId &&
			items.some((item) => item.id === requestedConversationId)
				? requestedConversationId
				: items[0]?.id;
		return {
			resource,
			items,
			selectedConversation: thread(selectedConversationId),
		};
	}

	const { resource: _filterResource, ...timelineFilters } =
		filters as TimelineQuery;

	return {
		resource,
		items: listTimelineItems({
			resource,
			...timelineFilters,
		}),
	};
}
