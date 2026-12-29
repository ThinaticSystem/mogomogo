import type { ErrorDetailsOf } from "./error-details.ts";
import type { MogomogoServerError } from "./error-union.ts";
import type {
	MogomogoSessionId,
	MuttererSession,
	MogomogoRecord,
	MogomogoKey,
	StorageProvider,
	TapperSession,
} from "./storage-provider/interface.ts";
import type { StorageOperation } from "./storage-provider/interface.ts";
import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "./types.ts";
import type {
	WebRtcServerOperation,
	WebRtcServerProvider,
} from "./web-rtc-server-provider/interface.ts";

import { messageOf, wrapAsyncMethods } from "../util/wrap.ts";
import { isMogomogoServerError } from "./error-union.ts";
import {
	isMogomogoSessionNotFoundError,
	MogomogoNotFoundError,
	MogomogoSessionNotFoundError,
} from "./error.ts";
import { isStorageProviderError, StorageProviderError } from "./storage-provider/interface.ts";
import {
	isWebRtcServerProviderError,
	WebRtcServerProviderError,
} from "./web-rtc-server-provider/interface.ts";

const WEB_RTC_SERVER_OPERATIONS = [
	"createSession",
	"createTrack",
	"renegotiateSession",
	"closeTrack",
] as const satisfies readonly WebRtcServerOperation[];

const STORAGE_OPERATIONS = [
	"saveMuttererSession",
	"loadMuttererSession",
	"touchMuttererSession",
	"deleteMuttererSession",
	"deleteOutdatedMuttererSessions",
	"saveTapperSession",
	"loadTapperSession",
	"touchTapperSession",
	"deleteTapperSession",
	"countTapperSessions",
	"deleteOutdatedTapperSessions",
	"saveMogomogo",
	"loadMogomogo",
	"touchMogomogo",
	"deleteMogomogo",
	"deleteMogomogoOfMutterer",
	"listActiveMogomogos",
	"listOutdatedMogomogos",
	"tryLock",
] as const satisfies readonly StorageOperation[];

export interface MogomogoConfig {
	debugMode?: boolean;
	/**
	 * Milliseconds without keep-alive after which a session is regarded as gone
	 * @default 60_000
	 */
	sessionTimeout?: number;
	/**
	 * Clock (for testing)
	 * @default () => new Date()
	 */
	now?: () => Date;
	/**
	 * Called with an error which Mogomogo got over by itself, e.g. the WebRTC server failed to close tracks
	 * after the session had already been forgotten. Log it.
	 * @default () => {}
	 */
	reportError?: (error: MogomogoServerError) => void;
}

/**
 * Server-side core of Mogomogo
 *
 * - A **mutterer** publishes audio (and/or video) tracks.
 * - **Tappers** pull the tracks of a mutterer.
 *
 * A **mogomogo** is a place identified by an application-defined key (e.g. a user ID, a channel ID)
 * where at most one mutterer mutters at a time. Mogomogos are optional:
 * the session-level methods ({@link Mogomogo.startMuttering} etc.) can be used without them.
 *
 * Mogomogo deliberately knows nothing about users:
 * a tapper session is not linked to anyone, so the mutterer can only know how many tappers there are.
 *
 * Besides the errors written on each method, every method may throw
 * {@link WebRtcServerProviderError} (the WebRTC server failed) and {@link StorageProviderError} (the storage failed),
 * both of which tell the failed method of the adapter in `operation` and keep the original error in `cause`.
 * When a method fails halfway, it undoes what it has done as far as it can, so that the caller can simply try again.
 */
export class Mogomogo<
	TConfig extends MogomogoConfig = MogomogoConfig,
	TWebRtcServerProvider extends WebRtcServerProvider = WebRtcServerProvider,
	TStorageProvider extends StorageProvider = StorageProvider,
> {
	readonly #webRtcServerProvider: WebRtcServerProvider;
	readonly #storageProvider: StorageProvider;
	readonly #config: Required<MogomogoConfig>;

	static readonly #MOGOMOGO_DEFAULT_CONFIG = {
		debugMode: false,
		sessionTimeout: 60_000,
		now: () => new Date(),
		reportError: () => {},
	} as const satisfies Required<MogomogoConfig>;

	constructor({
		webRtcServerProvider,
		storageProvider,
		config,
	}: {
		webRtcServerProvider: TWebRtcServerProvider;
		storageProvider: TStorageProvider;
		config?: TConfig;
	}) {
		// Whatever the adapters throw becomes an error of Mogomogo telling which method failed
		this.#webRtcServerProvider = wrapAsyncMethods(
			webRtcServerProvider,
			WEB_RTC_SERVER_OPERATIONS,
			(operation, thrown) =>
				isWebRtcServerProviderError(thrown)
					? thrown
					: new WebRtcServerProviderError(
							`WebRTC server failed in ${operation}: ${messageOf(thrown)}`,
							{ operation, cause: thrown },
						),
		);
		this.#storageProvider = wrapAsyncMethods(
			storageProvider,
			STORAGE_OPERATIONS,
			(operation, thrown) =>
				isStorageProviderError(thrown)
					? thrown
					: new StorageProviderError(`Storage failed in ${operation}: ${messageOf(thrown)}`, {
							operation,
							cause: thrown,
						}),
		);
		this.#config = {
			...Mogomogo.#MOGOMOGO_DEFAULT_CONFIG,
			...config,
		};
	}

	// #region Telling the errors apart, typed by the providers given

	/**
	 * Whether {@link thrown} is a {@link WebRtcServerProviderError},
	 * with `details` typed by the WebRTC server provider given to this (e.g. `status` of Cloudflare Realtime)
	 */
	isWebRtcServerProviderError(
		thrown: unknown,
	): thrown is WebRtcServerProviderError<ErrorDetailsOf<TWebRtcServerProvider>> {
		return isWebRtcServerProviderError(thrown);
	}

	/** Whether {@link thrown} is a {@link StorageProviderError}, with `details` typed by the storage provider given to this */
	isStorageProviderError(
		thrown: unknown,
	): thrown is StorageProviderError<ErrorDetailsOf<TStorageProvider>> {
		return isStorageProviderError(thrown);
	}

	/** Whether {@link thrown} is any error of this, with `details` typed by the providers given to this */
	isMogomogoServerError(thrown: unknown): thrown is MogomogoServerErrorOf<this> {
		return isMogomogoServerError(thrown);
	}

	// #endregion

	/**
	 * @returns The given data when `debugMode` is `true`, otherwise an empty object
	 */
	#withDebugInfo<TData>(data: TData): TConfig["debugMode"] extends true ? TData : {} {
		return this.#config.debugMode
			? // @ts-expect-error
				data
			: // @ts-expect-error
				{};
	}

	#activeSince(): Date {
		return new Date(this.#config.now().getTime() - this.#config.sessionTimeout);
	}

	#isActive(session: { lastActiveAt: Date }): boolean {
		return session.lastActiveAt.getTime() >= this.#activeSince().getTime();
	}

	async #loadActiveMuttererSession(mogomogoSessionId: string): Promise<MuttererSession> {
		const session = await this.#storageProvider.loadMuttererSession(mogomogoSessionId);
		if (!session || !this.#isActive(session))
			throw new MogomogoSessionNotFoundError(mogomogoSessionId);
		return session;
	}

	/** Whether another mutterer session is muttering in the mogomogo now */
	async #isTakenOver(mogomogoKey: MogomogoKey, mogomogoSessionId: string): Promise<boolean> {
		const record = await this.#loadActiveMogomogo(mogomogoKey);
		return record !== null && record.muttererMogomogoSessionId !== mogomogoSessionId;
	}

	/**
	 * Close tracks on the WebRTC server without renegotiation, when the session is being given up.
	 * The WebRTC server discards a session without traffic by itself, so a failure here is only reported.
	 */
	async #closeTracksQuietly(
		opts: Parameters<WebRtcServerProvider["closeTrack"]>[0],
	): Promise<void> {
		try {
			await this.#webRtcServerProvider.closeTrack(opts);
		} catch (error) {
			if (!isWebRtcServerProviderError(error)) throw error;
			this.#config.reportError(error);
		}
	}

	async #loadActiveTapperSession(mogomogoSessionId: string): Promise<TapperSession> {
		const session = await this.#storageProvider.loadTapperSession(mogomogoSessionId);
		if (!session || !this.#isActive(session))
			throw new MogomogoSessionNotFoundError(mogomogoSessionId);
		return session;
	}

	async #createSession() {
		const mogomogoSessionId = crypto.randomUUID();
		const { sessionId: webRtcServerSessionId } = await this.#webRtcServerProvider.createSession();

		return {
			mogomogoSessionId,
			webRtcServerSessionId,
		};
	}

	/** Start publishing tracks of the browser */
	async startMuttering({
		fromBrowser,
	}: {
		fromBrowser: {
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly PublishedTrack[];
		};
	}) {
		return this.#startMuttering({ fromBrowser, mogomogoKey: undefined });
	}

	async #startMuttering({
		fromBrowser,
		mogomogoKey,
	}: {
		fromBrowser: {
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly PublishedTrack[];
		};
		mogomogoKey: MogomogoKey | undefined;
	}) {
		const session = await this.#createSession();

		const track = await this.#webRtcServerProvider.createTrack({
			kind: "send",
			sessionId: session.webRtcServerSessionId,
			sessionDescription: fromBrowser.sessionDescription,
			tracks: fromBrowser.tracks,
		});

		const now = this.#config.now();
		try {
			await this.#storageProvider.saveMuttererSession(session.mogomogoSessionId, {
				webRtcServerSessionId: session.webRtcServerSessionId,
				tracks: fromBrowser.tracks,
				mogomogoKey,
				createdAt: now,
				lastActiveAt: now,
			});
		} catch (error) {
			// Nobody can stop the tracks without the session stored
			await this.#closeTracksQuietly({
				kind: "send",
				sessionId: session.webRtcServerSessionId,
				tracks: fromBrowser.tracks,
			});
			throw error;
		}

		return {
			session: {
				mogomogoSessionId: session.mogomogoSessionId,
				...this.#withDebugInfo({
					webRtcServerSessionId: session.webRtcServerSessionId,
				}),
			},
			toBrowser: track satisfies { sessionDescription: SessionDescription },
		};
	}

	/**
	 * Start pulling the tracks of a mutterer
	 * @throws {@link MogomogoSessionNotFoundError} When the mutterer session is not active
	 */
	async startTapping({ muttererMogomogoSessionId }: { muttererMogomogoSessionId: string }) {
		const muttererSession = await this.#loadActiveMuttererSession(muttererMogomogoSessionId);

		const tapperSession = await this.#createSession();

		const track = await this.#webRtcServerProvider.createTrack({
			kind: "receive",
			sessionId: tapperSession.webRtcServerSessionId,
			tracks: muttererSession.tracks.map(({ trackName }) => ({
				sessionId: muttererSession.webRtcServerSessionId,
				trackName,
			})),
		});

		const now = this.#config.now();
		const tracks = track.tracks.map(({ mid }) => ({ mid }));
		try {
			await this.#storageProvider.saveTapperSession(tapperSession.mogomogoSessionId, {
				webRtcServerSessionId: tapperSession.webRtcServerSessionId,
				muttererMogomogoSessionId,
				tracks,
				createdAt: now,
				lastActiveAt: now,
			});
		} catch (error) {
			await this.#closeTracksQuietly({
				kind: "receive",
				sessionId: tapperSession.webRtcServerSessionId,
				tracks,
			});
			throw error;
		}

		return {
			session: {
				mogomogoSessionId: tapperSession.mogomogoSessionId,
				...this.#withDebugInfo({
					webRtcServerSessionId: tapperSession.webRtcServerSessionId,
				}),
			},
			toBrowser: track,
		};
	}

	/**
	 * Send the answer of the browser for the offer returned from {@link startTapping}
	 * @throws {@link MogomogoSessionNotFoundError}
	 */
	async renegotiateTapperSession({
		mogomogoSessionId,
		sessionDescription,
	}: {
		mogomogoSessionId: string;
		sessionDescription: SessionDescriptionSdp;
	}) {
		const session = await this.#loadActiveTapperSession(mogomogoSessionId);

		await this.#webRtcServerProvider.renegotiateSession({
			sessionId: session.webRtcServerSessionId,
			sessionDescription,
		});
	}

	/**
	 * Keep the mutterer session alive. Call this more often than `sessionTimeout`.
	 * @param opts.mogomogoKey When given, the session must be muttering in this mogomogo
	 *                     (useful to check that the session belongs to the requesting user)
	 * @returns The number of active tappers
	 * @throws {@link MogomogoSessionNotFoundError} When the session has already timed out or stopped,
	 *                                              or is not muttering in {@link opts.mogomogoKey}.
	 *                                              Its `reason` is `replaced` when another mutterer has taken over
	 *                                              the mogomogo (known only when {@link opts.mogomogoKey} is given).
	 */
	async keepMutteringAlive({
		mogomogoSessionId,
		mogomogoKey,
	}: {
		mogomogoSessionId: string;
		mogomogoKey?: MogomogoKey | undefined;
	}) {
		let session: MuttererSession;
		try {
			session = await this.#loadActiveMuttererSession(mogomogoSessionId);
		} catch (error) {
			if (
				isMogomogoSessionNotFoundError(error) &&
				mogomogoKey !== undefined &&
				(await this.#isTakenOver(mogomogoKey, mogomogoSessionId))
			)
				throw new MogomogoSessionNotFoundError(mogomogoSessionId, {
					reason: "replaced",
					cause: error,
				});
			throw error;
		}
		if (mogomogoKey !== undefined && session.mogomogoKey !== mogomogoKey)
			throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		const now = this.#config.now();
		await this.#storageProvider.touchMuttererSession(mogomogoSessionId, now);
		if (session.mogomogoKey !== undefined)
			await this.#keepMogomogoAlive(session.mogomogoKey, mogomogoSessionId, now);

		return {
			tappersCount: await this.#storageProvider.countTapperSessions(mogomogoSessionId, {
				activeSince: this.#activeSince(),
			}),
		};
	}

	/**
	 * Keep the tapper session alive. Call this more often than `sessionTimeout`.
	 * @param opts.canKeepTapping Whether the tapper may still tap the mutterer, asked on every keep-alive
	 *                            (e.g. `false` once the user of the mogomogo has blocked the requesting user).
	 *                            When `false`, the tapper session is stopped (its tracks are closed),
	 *                            and it is told as if the mutterer had stopped.
	 * @returns Whether the mutterer is still active and the number of active tappers (including this one)
	 * @throws {@link MogomogoSessionNotFoundError} When the tapper session has already timed out or stopped
	 */
	async keepTappingAlive({
		mogomogoSessionId,
		canKeepTapping,
	}: {
		mogomogoSessionId: string;
		canKeepTapping?:
			| ((mutterer: {
					muttererMogomogoSessionId: MogomogoSessionId;
					/** The mogomogo the mutterer mutters in, if any */
					mogomogoKey: MogomogoKey | null;
			  }) => boolean | Promise<boolean>)
			| undefined;
	}): Promise<{ isMuttererActive: boolean; tappersCount: number }> {
		const session = await this.#loadActiveTapperSession(mogomogoSessionId);
		const { muttererMogomogoSessionId } = session;
		// Read once, for both asking the application and telling whether the mutterer is active
		const mutterer = await this.#storageProvider.loadMuttererSession(muttererMogomogoSessionId);

		if (canKeepTapping) {
			const allowed = await canKeepTapping({
				muttererMogomogoSessionId,
				mogomogoKey: mutterer?.mogomogoKey ?? null,
			});
			if (!allowed) {
				await this.stopTapping({ mogomogoSessionId });
				return { isMuttererActive: false, tappersCount: 0 };
			}
		}

		await this.#storageProvider.touchTapperSession(mogomogoSessionId, this.#config.now());
		const isMuttererActive = mutterer !== null && this.#isActive(mutterer);
		return {
			isMuttererActive,
			tappersCount: isMuttererActive ? await this.countTappers({ muttererMogomogoSessionId }) : 0,
		};
	}

	/** Whether the mutterer session exists and has not timed out */
	async isMutteringActive({ mogomogoSessionId }: { mogomogoSessionId: string }): Promise<boolean> {
		const session = await this.#storageProvider.loadMuttererSession(mogomogoSessionId);
		return session !== null && this.#isActive(session);
	}

	/** The number of active tappers of the mutterer session */
	async countTappers({
		muttererMogomogoSessionId,
	}: {
		muttererMogomogoSessionId: string;
	}): Promise<number> {
		return this.#storageProvider.countTapperSessions(muttererMogomogoSessionId, {
			activeSince: this.#activeSince(),
		});
	}

	/**
	 * Stop publishing and forget the mutterer session
	 *
	 * Tappers notice it through {@link keepTappingAlive}.
	 * When the WebRTC server fails to close the tracks, it is passed to `reportError` instead of being thrown:
	 * the session has been forgotten anyway, and the WebRTC server discards the tracks without traffic by itself.
	 * @param opts.sessionDescription The offer of the browser after removing the tracks.
	 *                                Omit it when the browser has already closed the connection.
	 * @throws {@link MogomogoSessionNotFoundError}
	 */
	async stopMuttering({
		mogomogoSessionId,
		sessionDescription,
	}: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<{
		/** The mogomogo closed by this, if the session was muttering in a mogomogo */
		closedMogomogoKey: MogomogoKey | null;
	}> {
		const session = await this.#forgetMutterer(mogomogoSessionId, sessionDescription);
		if (!session) throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		const { mogomogoKey } = session;
		if (mogomogoKey === undefined) return { closedMogomogoKey: null };
		const closed = await this.#deleteMogomogoOfMutterer(mogomogoKey, mogomogoSessionId);
		return { closedMogomogoKey: closed ? mogomogoKey : null };
	}

	/**
	 * Stop pulling and forget the tapper session
	 *
	 * As with {@link stopMuttering}, a failure of the WebRTC server to close the tracks goes to `reportError`.
	 * @param opts.sessionDescription The answer of the browser after removing the tracks.
	 *                                Omit it when the browser has already closed the connection.
	 * @returns Which mutterer the tapper was listening to (and its mogomogo, if any) and how many tappers it has now,
	 *          e.g. to tell the mutterer at once instead of at its next keep-alive
	 * @throws {@link MogomogoSessionNotFoundError}
	 */
	async stopTapping({
		mogomogoSessionId,
		sessionDescription,
	}: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<{
		muttererMogomogoSessionId: MogomogoSessionId;
		mogomogoKey: MogomogoKey | null;
		tappersCount: number;
	}> {
		const tapperSession = await this.#storageProvider.loadTapperSession(mogomogoSessionId);
		if (!tapperSession) throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		await this.#storageProvider.deleteTapperSession(mogomogoSessionId);
		await this.#closeTracksQuietly({
			kind: "receive",
			sessionId: tapperSession.webRtcServerSessionId,
			sessionDescription,
			tracks: tapperSession.tracks,
		});

		const { muttererMogomogoSessionId } = tapperSession;
		const muttererSession =
			await this.#storageProvider.loadMuttererSession(muttererMogomogoSessionId);
		return {
			muttererMogomogoSessionId,
			mogomogoKey: muttererSession?.mogomogoKey ?? null,
			tappersCount: await this.countTappers({ muttererMogomogoSessionId }),
		};
	}

	// #region Mogomogos

	/**
	 * Open a mogomogo and start publishing tracks of the browser in it.
	 * The mutterer already muttering in the mogomogo (e.g. in another tab) is stopped once the new one has started,
	 * so it goes on muttering when this fails to start.
	 */
	async openMogomogo({
		mogomogoKey,
		fromBrowser,
	}: {
		mogomogoKey: MogomogoKey;
		fromBrowser: {
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly PublishedTrack[];
		};
	}) {
		const result = await this.#startMuttering({ fromBrowser, mogomogoKey });
		const { mogomogoSessionId } = result.session;

		try {
			const previous = await this.#storageProvider.loadMogomogo(mogomogoKey);
			// Its record stays until it is overwritten: should that fail, the clean-up still finds it and tells
			if (previous) await this.#forgetMutterer(previous.muttererMogomogoSessionId);

			const now = this.#config.now();
			await this.#storageProvider.saveMogomogo(mogomogoKey, {
				muttererMogomogoSessionId: mogomogoSessionId,
				openedAt: now,
				lastActiveAt: now,
			});
		} catch (error) {
			await this.#forgetMuttererQuietly(mogomogoSessionId);
			throw error;
		}

		return result;
	}

	/**
	 * Close the mogomogo whoever is muttering in it.
	 * One opened again while this is closing the previous one stays open.
	 * @returns Whether the mogomogo was open
	 */
	async closeMogomogo({
		mogomogoKey,
	}: {
		mogomogoKey: MogomogoKey;
	}): Promise<{ wasOpen: boolean }> {
		const record = await this.#storageProvider.loadMogomogo(mogomogoKey);
		if (!record) return { wasOpen: false };

		const wasOpen = this.#isActive(record);
		await this.#forgetMutterer(record.muttererMogomogoSessionId);
		await this.#deleteMogomogoOfMutterer(mogomogoKey, record.muttererMogomogoSessionId);
		return { wasOpen };
	}

	/** Whether someone is muttering in the mogomogo, and the number of its active tappers */
	async getMogomogo({ mogomogoKey }: { mogomogoKey: MogomogoKey }): Promise<{
		isOpen: boolean;
		tappersCount: number;
	}> {
		const record = await this.#loadActiveMogomogo(mogomogoKey);
		if (!record) return { isOpen: false, tappersCount: 0 };
		return {
			isOpen: true,
			tappersCount: await this.countTappers({
				muttererMogomogoSessionId: record.muttererMogomogoSessionId,
			}),
		};
	}

	/** Keys of the open mogomogos, the most recently active first */
	async listOpenMogomogos({ limit = 100 }: { limit?: number } = {}): Promise<MogomogoKey[]> {
		return this.#storageProvider.listActiveMogomogos({ activeSince: this.#activeSince(), limit });
	}

	/**
	 * Start pulling the tracks of the mutterer muttering in the mogomogo
	 *
	 * The tapper session is not linked to anyone. Nobody is notified.
	 * @throws {@link MogomogoNotFoundError} When nobody is muttering in the mogomogo
	 */
	async tapMogomogo({ mogomogoKey }: { mogomogoKey: MogomogoKey }) {
		const record = await this.#loadActiveMogomogo(mogomogoKey);
		if (!record) throw new MogomogoNotFoundError(mogomogoKey);
		try {
			return await this.startTapping({
				muttererMogomogoSessionId: record.muttererMogomogoSessionId,
			});
		} catch (error) {
			if (isMogomogoSessionNotFoundError(error))
				throw new MogomogoNotFoundError(mogomogoKey, { cause: error });
			throw error;
		}
	}

	async #loadActiveMogomogo(mogomogoKey: MogomogoKey): Promise<MogomogoRecord | null> {
		const record = await this.#storageProvider.loadMogomogo(mogomogoKey);
		if (!record || !this.#isActive(record)) return null;
		if (!(await this.isMutteringActive({ mogomogoSessionId: record.muttererMogomogoSessionId })))
			return null;
		return record;
	}

	/**
	 * Forget the mutterer session and close its tracks. Its mogomogo is left to the caller.
	 * @returns The forgotten session, or `null` when it was gone already
	 */
	async #forgetMutterer(
		mogomogoSessionId: string,
		sessionDescription?: SessionDescriptionSdp,
	): Promise<MuttererSession | null> {
		const session = await this.#storageProvider.loadMuttererSession(mogomogoSessionId);
		if (!session) return null;

		// Forget the session first: once forgotten, nobody taps it even if closing the tracks fails
		await this.#storageProvider.deleteMuttererSession(mogomogoSessionId);
		await this.#closeTracksQuietly({
			kind: "send",
			sessionId: session.webRtcServerSessionId,
			sessionDescription,
			tracks: session.tracks,
		});
		return session;
	}

	/** {@link Mogomogo.#forgetMutterer} while giving up on an error, which a further failure must not hide */
	async #forgetMuttererQuietly(mogomogoSessionId: string): Promise<void> {
		try {
			await this.#forgetMutterer(mogomogoSessionId);
		} catch (error) {
			if (!isStorageProviderError(error)) throw error;
			this.#config.reportError(error);
		}
	}

	/** Refresh the record of the mogomogo, without bringing back one which has been deleted meanwhile */
	async #keepMogomogoAlive(
		mogomogoKey: MogomogoKey,
		mogomogoSessionId: string,
		now: Date,
	): Promise<void> {
		const takenOver = (record: MogomogoRecord | null) =>
			new MogomogoSessionNotFoundError(mogomogoSessionId, {
				reason: record ? "replaced" : "notFound",
			});

		if (this.#storageProvider.touchMogomogo) {
			if (await this.#storageProvider.touchMogomogo(mogomogoKey, mogomogoSessionId, now)) return;
			throw takenOver(await this.#storageProvider.loadMogomogo(mogomogoKey));
		}

		const record = await this.#storageProvider.loadMogomogo(mogomogoKey);
		if (record?.muttererMogomogoSessionId !== mogomogoSessionId) throw takenOver(record);
		await this.#storageProvider.saveMogomogo(mogomogoKey, { ...record, lastActiveAt: now });
		// Stopped while being saved: take the record back, so that it does not come back to life
		if (!(await this.#storageProvider.loadMuttererSession(mogomogoSessionId))) {
			await this.#deleteMogomogoOfMutterer(mogomogoKey, mogomogoSessionId);
			throw takenOver(null);
		}
	}

	/** @returns Whether the mogomogo was of the mutterer and has been deleted */
	async #deleteMogomogoOfMutterer(
		mogomogoKey: MogomogoKey,
		mogomogoSessionId: string,
	): Promise<boolean> {
		if (this.#storageProvider.deleteMogomogoOfMutterer)
			return this.#storageProvider.deleteMogomogoOfMutterer(mogomogoKey, mogomogoSessionId);

		// NOTE: a mogomogo opened between these two calls is deleted too, which only the optional method prevents
		const record = await this.#storageProvider.loadMogomogo(mogomogoKey);
		if (record?.muttererMogomogoSessionId !== mogomogoSessionId) return false;
		await this.#storageProvider.deleteMogomogo(mogomogoKey);
		return true;
	}

	// #endregion

	/**
	 * Forget sessions and mogomogos which have timed out. Call this periodically.
	 *
	 * When the storage provider implements `tryLock()`, only one process does it at a time,
	 * and the others return immediately.
	 *
	 * The tracks of the tapper sessions forgotten here are closed on the WebRTC server, as their tappers may still
	 * be pulling them without keeping alive. The WebRTC server is expected to discard the other sessions without
	 * traffic by itself.
	 * @returns Keys of the mogomogos closed because their mutterer stopped keeping alive
	 *          (e.g. to tell the users that the mogomogo has been closed)
	 */
	async cleanUpOutdatedSessions({
		limit,
	}: {
		/**
		 * The most tapper sessions forgotten (and their tracks closed) by this call, the longest outdated first.
		 * The rest is left to the next calls.
		 * @default all of them
		 */
		limit?: number | undefined;
	} = {}): Promise<{ closedMogomogoKeys: MogomogoKey[] }> {
		const locked =
			(await this.#storageProvider.tryLock?.(
				"cleanUpOutdatedSessions",
				Math.max(this.#config.sessionTimeout / 2, 1_000),
			)) ?? true;
		if (!locked) return { closedMogomogoKeys: [] };

		const olderThan = this.#activeSince();
		const closedMogomogoKeys = await this.#storageProvider.listOutdatedMogomogos(olderThan);
		await Promise.all(
			closedMogomogoKeys.map((mogomogoKey) => this.#storageProvider.deleteMogomogo(mogomogoKey)),
		);
		const [, outdatedTappers] = await Promise.all([
			this.#storageProvider.deleteOutdatedMuttererSessions(olderThan),
			this.#storageProvider.deleteOutdatedTapperSessions(olderThan, { limit }),
		]);
		// A tapper which stopped keeping alive (e.g. one which is not allowed any more, or a broken client)
		// may still be pulling the tracks: close them, so that only the tappers keeping alive can listen
		await Promise.all(
			outdatedTappers.map(({ session }) =>
				this.#closeTracksQuietly({
					kind: "receive",
					sessionId: session.webRtcServerSessionId,
					tracks: session.tracks,
				}),
			),
		);
		return { closedMogomogoKeys };
	}
}

/**
 * Any error the given {@link Mogomogo} throws, with `details` typed by its providers
 * @example
 * type Error = MogomogoServerErrorOf<typeof mogomogo>;
 */
export type MogomogoServerErrorOf<TMogomogo> =
	TMogomogo extends Mogomogo<MogomogoConfig, infer TWebRtcServerProvider, infer TStorageProvider>
		? MogomogoServerError<ErrorDetailsOf<TWebRtcServerProvider>, ErrorDetailsOf<TStorageProvider>>
		: MogomogoServerError;
