import type {
	MogomogoSessionId,
	MuttererSession,
	Room,
	RoomKey,
	StorageProvider,
	TapperSession,
} from "./storage-provider/interface.ts";
import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "./types.ts";
import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";

import { MogomogoRoomNotFoundError, MogomogoSessionNotFoundError } from "./error.ts";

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
}

/**
 * Server-side core of Mogomogo
 *
 * - A **mutterer** publishes audio (and/or video) tracks.
 * - **Tappers** pull the tracks of a mutterer.
 *
 * A **room** is a place identified by an application-defined key (e.g. a user ID, a channel ID)
 * where at most one mutterer mutters at a time. Rooms are optional:
 * the session-level methods ({@link Mogomogo.startMuttering} etc.) can be used without them.
 *
 * Mogomogo deliberately knows nothing about users:
 * a tapper session is not linked to anyone, so the mutterer can only know how many tappers there are.
 */
export class Mogomogo<TConfig extends MogomogoConfig = MogomogoConfig> {
	readonly #webRtcServerProvider: WebRtcServerProvider;
	readonly #storageProvider: StorageProvider;
	readonly #config: Required<MogomogoConfig>;

	static readonly #MOGOMOGO_DEFAULT_CONFIG = {
		debugMode: false,
		sessionTimeout: 60_000,
		now: () => new Date(),
	} as const satisfies Required<MogomogoConfig>;

	constructor({
		webRtcServerProvider,
		storageProvider,
		config,
	}: {
		webRtcServerProvider: WebRtcServerProvider;
		storageProvider: StorageProvider;
		config?: TConfig;
	}) {
		this.#webRtcServerProvider = webRtcServerProvider;
		this.#storageProvider = storageProvider;
		this.#config = {
			...Mogomogo.#MOGOMOGO_DEFAULT_CONFIG,
			...config,
		};
	}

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
		return this.#startMuttering({ fromBrowser, roomKey: undefined });
	}

	async #startMuttering({
		fromBrowser,
		roomKey,
	}: {
		fromBrowser: {
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly PublishedTrack[];
		};
		roomKey: RoomKey | undefined;
	}) {
		const session = await this.#createSession();

		const track = await this.#webRtcServerProvider.createTrack({
			kind: "send",
			sessionId: session.webRtcServerSessionId,
			sessionDescription: fromBrowser.sessionDescription,
			tracks: fromBrowser.tracks,
		});

		const now = this.#config.now();
		await this.#storageProvider.saveMuttererSession(session.mogomogoSessionId, {
			webRtcServerSessionId: session.webRtcServerSessionId,
			tracks: fromBrowser.tracks,
			roomKey,
			createdAt: now,
			lastActiveAt: now,
		});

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
		await this.#storageProvider.saveTapperSession(tapperSession.mogomogoSessionId, {
			webRtcServerSessionId: tapperSession.webRtcServerSessionId,
			muttererMogomogoSessionId,
			tracks: track.tracks.map(({ mid }) => ({ mid })),
			createdAt: now,
			lastActiveAt: now,
		});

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
	 * @param opts.roomKey When given, the session must be muttering in this room
	 *                     (useful to check that the session belongs to the requesting user)
	 * @returns The number of active tappers
	 * @throws {@link MogomogoSessionNotFoundError} When the session has already timed out or stopped,
	 *                                              or is not muttering in {@link opts.roomKey}
	 */
	async keepMutteringAlive({
		mogomogoSessionId,
		roomKey,
	}: {
		mogomogoSessionId: string;
		roomKey?: RoomKey | undefined;
	}) {
		const session = await this.#loadActiveMuttererSession(mogomogoSessionId);
		if (roomKey !== undefined && session.roomKey !== roomKey)
			throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		const now = this.#config.now();
		await this.#storageProvider.touchMuttererSession(mogomogoSessionId, now);
		if (session.roomKey !== undefined) {
			const room = await this.#storageProvider.loadRoom(session.roomKey);
			// The room has been taken over by another mutterer
			if (room?.muttererMogomogoSessionId !== mogomogoSessionId)
				throw new MogomogoSessionNotFoundError(mogomogoSessionId);
			await this.#storageProvider.saveRoom(session.roomKey, { ...room, lastActiveAt: now });
		}

		return {
			tappersCount: await this.#storageProvider.countTapperSessions(mogomogoSessionId, {
				activeSince: this.#activeSince(),
			}),
		};
	}

	/**
	 * Keep the tapper session alive. Call this more often than `sessionTimeout`.
	 * @returns Whether the mutterer is still active and the number of active tappers (including this one)
	 * @throws {@link MogomogoSessionNotFoundError} When the tapper session has already timed out or stopped
	 */
	async keepTappingAlive({ mogomogoSessionId }: { mogomogoSessionId: string }) {
		const session = await this.#loadActiveTapperSession(mogomogoSessionId);
		await this.#storageProvider.touchTapperSession(mogomogoSessionId, this.#config.now());

		const isMuttererActive = await this.isMutteringActive({
			mogomogoSessionId: session.muttererMogomogoSessionId,
		});
		return {
			isMuttererActive,
			tappersCount: isMuttererActive
				? await this.countTappers({ muttererMogomogoSessionId: session.muttererMogomogoSessionId })
				: 0,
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
		/** The room closed by this, if the session was muttering in a room */
		closedRoomKey: RoomKey | null;
	}> {
		const muttererSession = await this.#storageProvider.loadMuttererSession(mogomogoSessionId);
		if (!muttererSession) throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		try {
			await this.#webRtcServerProvider.closeTrack({
				kind: "send",
				sessionId: muttererSession.webRtcServerSessionId,
				sessionDescription,
				tracks: muttererSession.tracks,
			});
		} finally {
			await this.#storageProvider.deleteMuttererSession(mogomogoSessionId);
		}

		if (muttererSession.roomKey === undefined) return { closedRoomKey: null };
		const room = await this.#storageProvider.loadRoom(muttererSession.roomKey);
		if (room?.muttererMogomogoSessionId !== mogomogoSessionId) return { closedRoomKey: null };
		await this.#storageProvider.deleteRoom(muttererSession.roomKey);
		return { closedRoomKey: muttererSession.roomKey };
	}

	/**
	 * Stop pulling and forget the tapper session
	 * @param opts.sessionDescription The answer of the browser after removing the tracks.
	 *                                Omit it when the browser has already closed the connection.
	 * @returns Which mutterer the tapper was listening to (and its room, if any) and how many tappers it has now,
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
		roomKey: RoomKey | null;
		tappersCount: number;
	}> {
		const tapperSession = await this.#storageProvider.loadTapperSession(mogomogoSessionId);
		if (!tapperSession) throw new MogomogoSessionNotFoundError(mogomogoSessionId);

		try {
			await this.#webRtcServerProvider.closeTrack({
				kind: "receive",
				sessionId: tapperSession.webRtcServerSessionId,
				sessionDescription,
				tracks: tapperSession.tracks,
			});
		} finally {
			await this.#storageProvider.deleteTapperSession(mogomogoSessionId);
		}

		const { muttererMogomogoSessionId } = tapperSession;
		const muttererSession =
			await this.#storageProvider.loadMuttererSession(muttererMogomogoSessionId);
		return {
			muttererMogomogoSessionId,
			roomKey: muttererSession?.roomKey ?? null,
			tappersCount: await this.countTappers({ muttererMogomogoSessionId }),
		};
	}

	// #region Rooms

	/**
	 * Open a room and start publishing tracks of the browser in it.
	 * The mutterer already muttering in the room (e.g. in another tab) is stopped.
	 */
	async openRoom({
		roomKey,
		fromBrowser,
	}: {
		roomKey: RoomKey;
		fromBrowser: {
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly PublishedTrack[];
		};
	}) {
		const previous = await this.#storageProvider.loadRoom(roomKey);
		if (previous) {
			await this.#forceStopMuttering(previous.muttererMogomogoSessionId);
		}

		const result = await this.#startMuttering({ fromBrowser, roomKey });

		const now = this.#config.now();
		await this.#storageProvider.saveRoom(roomKey, {
			muttererMogomogoSessionId: result.session.mogomogoSessionId,
			openedAt: now,
			lastActiveAt: now,
		});

		return result;
	}

	/**
	 * Close the room whoever is muttering in it
	 * @returns Whether the room was open
	 */
	async closeRoom({ roomKey }: { roomKey: RoomKey }): Promise<{ wasOpen: boolean }> {
		const room = await this.#storageProvider.loadRoom(roomKey);
		if (!room) return { wasOpen: false };

		const wasOpen = this.#isActive(room);
		await this.#forceStopMuttering(room.muttererMogomogoSessionId);
		await this.#storageProvider.deleteRoom(roomKey);
		return { wasOpen };
	}

	/** Whether someone is muttering in the room, and the number of its active tappers */
	async getRoom({ roomKey }: { roomKey: RoomKey }): Promise<{
		isOpen: boolean;
		tappersCount: number;
	}> {
		const room = await this.#loadActiveRoom(roomKey);
		if (!room) return { isOpen: false, tappersCount: 0 };
		return {
			isOpen: true,
			tappersCount: await this.countTappers({
				muttererMogomogoSessionId: room.muttererMogomogoSessionId,
			}),
		};
	}

	/** Keys of the open rooms, the most recently active first */
	async listOpenRooms({ limit = 100 }: { limit?: number } = {}): Promise<RoomKey[]> {
		return this.#storageProvider.listActiveRooms({ activeSince: this.#activeSince(), limit });
	}

	/**
	 * Start pulling the tracks of the mutterer muttering in the room
	 *
	 * The tapper session is not linked to anyone. Nobody is notified.
	 * @throws {@link MogomogoRoomNotFoundError} When nobody is muttering in the room
	 */
	async joinRoom({ roomKey }: { roomKey: RoomKey }) {
		const room = await this.#loadActiveRoom(roomKey);
		if (!room) throw new MogomogoRoomNotFoundError(roomKey);
		try {
			return await this.startTapping({ muttererMogomogoSessionId: room.muttererMogomogoSessionId });
		} catch (error) {
			if (error instanceof MogomogoSessionNotFoundError)
				throw new MogomogoRoomNotFoundError(roomKey, { cause: error });
			throw error;
		}
	}

	async #loadActiveRoom(roomKey: RoomKey): Promise<Room | null> {
		const room = await this.#storageProvider.loadRoom(roomKey);
		if (!room || !this.#isActive(room)) return null;
		if (!(await this.isMutteringActive({ mogomogoSessionId: room.muttererMogomogoSessionId })))
			return null;
		return room;
	}

	/** Stop the mutterer session without renegotiation, ignoring a session already gone */
	async #forceStopMuttering(mogomogoSessionId: string) {
		try {
			await this.stopMuttering({ mogomogoSessionId });
		} catch (error) {
			if (!(error instanceof MogomogoSessionNotFoundError)) throw error;
		}
	}

	// #endregion

	/**
	 * Forget sessions and rooms which have timed out. Call this periodically.
	 *
	 * When the storage provider implements `tryLock()`, only one process does it at a time,
	 * and the others return immediately.
	 *
	 * NOTE: This only cleans up the storage.
	 *       The WebRTC server is expected to discard its sessions which have no traffic by itself.
	 * @returns Keys of the rooms closed because their mutterer stopped keeping alive
	 *          (e.g. to tell the users that the room has been closed)
	 */
	async cleanUpOutdatedSessions(): Promise<{ closedRoomKeys: RoomKey[] }> {
		const locked =
			(await this.#storageProvider.tryLock?.(
				"cleanUpOutdatedSessions",
				Math.max(this.#config.sessionTimeout / 2, 1_000),
			)) ?? true;
		if (!locked) return { closedRoomKeys: [] };

		const olderThan = this.#activeSince();
		const closedRoomKeys = await this.#storageProvider.listOutdatedRooms(olderThan);
		await Promise.all(closedRoomKeys.map((roomKey) => this.#storageProvider.deleteRoom(roomKey)));
		await Promise.all([
			this.#storageProvider.deleteOutdatedMuttererSessions(olderThan),
			this.#storageProvider.deleteOutdatedTapperSessions(olderThan),
		]);
		return { closedRoomKeys };
	}
}
