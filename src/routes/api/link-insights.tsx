import { cachedJsonResponse } from "#/lib/cached-json-response";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { linkInsightResponseSchema } from "#/lib/api-contracts";
import { requestBackupAutoUpdate } from "#/lib/backup";
import {
	parseOptionalNumber,
	runRouteEffect,
	sensitiveRequestErrorResponse,
} from "#/lib/http-effect";
import { getLinkInsights } from "#/lib/link-insights";
import type {
	LinkInsightQuery,
	LinkInsightKind,
	LinkInsightRange,
	LinkInsightSort,
	LinkInsightSource,
} from "#/lib/types";

function parseKind(value: string | null): LinkInsightKind {
	return value === "videos" ? "videos" : "links";
}

function parseRange(value: string | null): LinkInsightRange {
	if (
		value === "today" ||
		value === "week" ||
		value === "month" ||
		value === "year" ||
		value === "all"
	) {
		return value;
	}
	return "week";
}

function parseSource(value: string | null): LinkInsightSource {
	if (value === "tweet" || value === "dm") {
		return value;
	}
	return "all";
}

function parseSort(value: string | null): LinkInsightSort {
	if (value === "recent" || value === "comments") {
		return value;
	}
	return "rank";
}

export const Route = createFileRoute("/api/link-insights")({
	server: {
		handlers: {
			GET: ({ request }) =>
				runRouteEffect(
					Effect.sync(() => {
						const denied = sensitiveRequestErrorResponse(request);
						if (denied) return denied;

						requestBackupAutoUpdate();
						const url = new URL(request.url);
						const query = {
							account: url.searchParams.get("account") ?? undefined,
							kind: parseKind(url.searchParams.get("kind")),
							range: parseRange(url.searchParams.get("range")),
							sort: parseSort(url.searchParams.get("sort")),
							source: parseSource(url.searchParams.get("source")),
							since: url.searchParams.get("since") ?? undefined,
							until: url.searchParams.get("until") ?? undefined,
							limit: parseOptionalNumber(url.searchParams.get("limit")),
							commentsLimit: parseOptionalNumber(
								url.searchParams.get("commentsLimit"),
							),
						} satisfies LinkInsightQuery;
						return cachedJsonResponse(
							["link-insights", query],
							() => linkInsightResponseSchema.parse(getLinkInsights(query)),
							query.range === "all" || Boolean(query.since || query.until),
						);
					}),
				),
		},
	},
});
