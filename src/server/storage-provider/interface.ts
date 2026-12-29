import type { ReadonlyRecursive } from "../../util/type.ts";
import type { PublishedTrack } from "../types.ts";

import { hasMogomogoErrorCode, MogomogoError } from "../../error.ts";
import { ERROR_DETAILS } from "../error-details.ts";

// #region Schema
export type MogomogoSessionId = string;
export type WebRtcServerSessionId = string;
/** Application-defined key of a mogomogo (e.g. the ID of the user who owns the mogomogo) */
export type MogomogoKey = string;
export interface MuttererSession {
	webRtcServerSessionId: WebRtcServerSessionId;
	tracks: PublishedTrack[];
	/** The mogomogo this mutterer mutters in, if it was started by `Mogomogo#openMogomogo()` */
	mogomogoKey?: MogomogoKey | undefined;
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
/**
 * A mogomogo: a place identified by an application-defined key where at most one mutterer mutters at a time
 */
export interface MogomogoRecord {
	/** The mutterer session muttering in the mogomogo */
	muttererMogomogoSessionId: MogomogoSessionId;
	openedAt: Date;
	/** Updated together with the mutterer session by keep-alive */
	lastActiveAt: Date;
}
// #endregion

/**
 * Persistence of Mogomogo sessions
 *
 * Implement this interface with the storage of your application (RDB, Redis, memory, ...).
 * Mogomogo never stores who the users are: binding sessions to users (if needed) is up to the application.
 */
export interface StorageProvider<TErrorDetails = unknown> {
	/**
	 * Type only, never set: the type of {@link StorageProviderError.details} this provider throws.
	 * See {@link ERROR_DETAILS}.
	 */
	readonly [ERROR_DETAILS]?: TErrorDetails | undefined;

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
	/**
	 * Delete tapper sessions whose {@link TapperSession.lastActiveAt} is older than {@link olderThan}
	 * @param opts.limit Delete no more than this, the longest outdated first. All of them when omitted.
	 *                   A provider which ignores it deletes all of them.
	 * @returns The deleted sessions, whose tracks Mogomogo closes on the WebRTC server
	 *          (a tapper which stopped keeping alive may still be pulling them)
	 */
	deleteOutdatedTapperSessions(
		olderThan: Date,
		opts?: { limit?: number | undefined },
	): Promise<{ mogomogoSessionId: MogomogoSessionId; session: TapperSession }[]>;

	saveMogomogo(mogomogoKey: MogomogoKey, record: ReadonlyRecursive<MogomogoRecord>): Promise<void>;
	loadMogomogo(mogomogoKey: MogomogoKey): Promise<null | MogomogoRecord>;
	/**
	 * Optional. Update {@link MogomogoRecord.lastActiveAt} only while the record is of the given mutterer,
	 * without writing back one deleted or replaced by another process meanwhile.
	 *
	 * Without it, Mogomogo loads and saves the record, which can overwrite a mogomogo opened again meanwhile.
	 * @returns Whether the record is of the mutterer
	 */
	touchMogomogo?(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<boolean>;
	deleteMogomogo(mogomogoKey: MogomogoKey): Promise<void>;
	/**
	 * Optional. Delete the record only while it is of the given mutterer,
	 * never one saved by another process meanwhile.
	 *
	 * Without it, Mogomogo loads and deletes the record, which can delete a mogomogo opened again meanwhile.
	 * @returns Whether this call deleted it
	 */
	deleteMogomogoOfMutterer?(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
	): Promise<boolean>;
	/**
	 * Keys of mogomogos whose {@link MogomogoRecord.lastActiveAt} is not older than {@link opts.activeSince},
	 * the most recently active first
	 */
	listActiveMogomogos(opts: { activeSince: Date; limit: number }): Promise<MogomogoKey[]>;
	/** Keys of mogomogos whose {@link MogomogoRecord.lastActiveAt} is older than {@link olderThan} */
	listOutdatedMogomogos(olderThan: Date): Promise<MogomogoKey[]>;

	/**
	 * Optional. Take a lock shared by every process using the same storage.
	 * When implemented, periodic jobs such as `Mogomogo#cleanUpOutdatedSessions()` run in only one process at a time.
	 * @param ttl Milliseconds after which the lock is released by itself
	 * @returns Whether the lock was taken
	 */
	tryLock?(name: string, ttl: number): Promise<boolean>;
}

/** A method of {@link StorageProvider} */
export type StorageOperation = Exclude<keyof StorageProvider, symbol>;

/**
 * The storage failed (e.g. Redis is down)
 *
 * Mogomogo wraps whatever a {@link StorageProvider} throws in this, with the original error as `cause`.
 */
export class StorageProviderError<TDetails = unknown> extends MogomogoError {
	readonly code = "STORAGE_PROVIDER_ERROR";
	/** The method of the storage provider which failed, when known */
	readonly operation: StorageOperation | undefined;
	/**
	 * What the provider tells about the failure, typed by the provider.
	 * `undefined` when the provider threw something else, which is then in `cause`.
	 */
	readonly details: TDetails | undefined;

	constructor(
		message?: string,
		{
			operation,
			details,
			...options
		}: ErrorOptions & {
			operation?: StorageOperation | undefined;
			details?: TDetails | undefined;
		} = {},
	) {
		super(message, options);
		this.name = "StorageProviderError";
		this.operation = operation;
		this.details = details;
	}
}

/** Whether {@link thrown} is a {@link StorageProviderError} */
export const isStorageProviderError = (thrown: unknown): thrown is StorageProviderError =>
	hasMogomogoErrorCode(thrown, "STORAGE_PROVIDER_ERROR");
