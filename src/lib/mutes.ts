import {
	createModerationActions,
	type ModerationListOptions,
	listModerationState,
	type ModerationItem,
} from "./moderation-state";

export const {
	add: addMute,
	addEffect: addMuteEffect,
	record: recordMute,
	remove: removeMute,
	removeEffect: removeMuteEffect,
} = createModerationActions("mute");

export type MuteItem = ModerationItem<"mute">;

export function listMutes(options?: ModerationListOptions): MuteItem[] {
	return listModerationState("mute", options);
}
