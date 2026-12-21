import type { ReadonlyRecursive } from "../../util/type.ts";
import type { PublishedTrack } from "../types.ts";

// #region Schema
export type MogomogoSessionId = string;
export type WebRtcServerSessionId = string;
export interface MuttererSession {
	webRtcServerSessionId: WebRtcServerSessionId;
	tracks: PublishedTrack[];
	createdAt: Date;
	/** Updated by keep-alive. A session not updated for a while is regarded as gone. */
	lastActiveAt: Date;
}
export interface TapperSession {
	webRtcServerSessionId: WebRtcServerSessionId;
	/** The mutterer session this tapper is listening to */
	muttererMogomogoSessionId: MogomogoSessionId;
	/** Tracks pulled into the tapper session (`mid`s are of the tapper side) */
	tracks: {
		mid: string;
	}[];
	createdAt: Date;
	/** Updated by keep-alive. A session not updated for a while is regarded as gone. */
	lastActiveAt: Date;
}
// #endregion

/**
 * Persistence of Mogomogo sessions
 *
 * Implement this interface with the storage of your application (RDB, Redis, memory, ...).
 * Mogomogo never stores who the users are: binding sessions to users (if needed) is up to the application.
 */
export interface StorageProvider {
	saveMuttererSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<MuttererSession>,
	): Promise<void>;
	loadMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<null | MuttererSession>;
	/** Update {@link MuttererSession.lastActiveAt}. Does nothing if the session does not exist. */
	touchMuttererSession(mogomogoSessionId: MogomogoSessionId, lastActiveAt: Date): Promise<void>;
	deleteMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<void>;
	/** Delete mutterer sessions whose {@link MuttererSession.lastActiveAt} is older than {@link olderThan} */
	deleteOutdatedMuttererSessions(olderThan: Date): Promise<void>;

	saveTapperSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<TapperSession>,
	): Promise<void>;
	loadTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<null | TapperSession>;
	/** Update {@link TapperSession.lastActiveAt}. Does nothing if the session does not exist. */
	touchTapperSession(mogomogoSessionId: MogomogoSessionId, lastActiveAt: Date): Promise<void>;
	deleteTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<void>;
	/**
	 * Count tapper sessions listening to the given mutterer session
	 * whose {@link TapperSession.lastActiveAt} is not older than {@link opts.activeSince}
	 */
	countTapperSessions(
		muttererMogomogoSessionId: MogomogoSessionId,
		opts: { activeSince: Date },
	): Promise<number>;
	/** Delete tapper sessions whose {@link TapperSession.lastActiveAt} is older than {@link olderThan} */
	deleteOutdatedTapperSessions(olderThan: Date): Promise<void>;
}

export class StorageProviderError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "StorageProviderError";
	}
}
