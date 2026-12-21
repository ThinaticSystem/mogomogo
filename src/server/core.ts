import type {
	MuttererSession,
	StorageProvider,
	TapperSession,
} from "./storage-provider/interface.ts";
import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "./types.ts";
import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";

import { MogomogoSessionNotFoundError } from "./error.ts";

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
	 * @returns The number of active tappers
	 * @throws {@link MogomogoSessionNotFoundError} When the session has already timed out or stopped
	 */
	async keepMutteringAlive({ mogomogoSessionId }: { mogomogoSessionId: string }) {
		await this.#loadActiveMuttererSession(mogomogoSessionId);
		await this.#storageProvider.touchMuttererSession(mogomogoSessionId, this.#config.now());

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
	}) {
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
	}

	/**
	 * Stop pulling and forget the tapper session
	 * @param opts.sessionDescription The answer of the browser after removing the tracks.
	 *                                Omit it when the browser has already closed the connection.
	 * @throws {@link MogomogoSessionNotFoundError}
	 */
	async stopTapping({
		mogomogoSessionId,
		sessionDescription,
	}: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}) {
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
	}

	/**
	 * Forget sessions which have timed out. Call this periodically.
	 *
	 * NOTE: This only cleans up the storage.
	 *       The WebRTC server is expected to discard its sessions which have no traffic by itself.
	 */
	async cleanUpOutdatedSessions() {
		const olderThan = this.#activeSince();
		await Promise.all([
			this.#storageProvider.deleteOutdatedMuttererSessions(olderThan),
			this.#storageProvider.deleteOutdatedTapperSessions(olderThan),
		]);
	}
}
