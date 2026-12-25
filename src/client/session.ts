import type { MogomogoError } from "../error.ts";
import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "../server/types.ts";
import type { AudioProfile } from "./audio.ts";
import type { ChannelMode, ChannelRouting } from "./channel.ts";
import type { OpusParameters } from "./sdp.ts";
import type { TapperOptions } from "./tapper.ts";

import { isMogomogoError } from "../error.ts";
import {
	AUDIO_PROFILES,
	getAudioStream,
	isDeviceUnavailableError,
	withMaxBitrate,
} from "./audio.ts";
import { routeChannels } from "./channel.ts";
import { Emitter } from "./emitter.ts";
import { TransportError, WebRtcError } from "./error.ts";
import { Mutterer } from "./mutterer.ts";
import { DEFAULT_RTC_CONFIGURATION } from "./peer.ts";
import { Tapper } from "./tapper.ts";

const DEFAULT_KEEP_ALIVE_INTERVAL = 20_000;

const abortError = () => new DOMException("The operation was aborted", "AbortError");

/**
 * How a muttering session talks to your backend
 *
 * Forward each request to your backend, which calls the method of `Mogomogo` written in the comment
 * after checking who the user is.
 */
export interface MutteringTransport {
	/** `Mogomogo#openMogomogo()` (or `startMuttering()`) */
	start(request: { sessionDescription: SessionDescription; tracks: PublishedTrack[] }): Promise<{
		mogomogoSessionId: string;
		sessionDescription: SessionDescription;
	}>;
	/**
	 * `Mogomogo#keepMutteringAlive()`
	 *
	 * Resolve `{ isActive: false }` when the backend says the session is gone (`MogomogoSessionNotFoundError`),
	 * with `reason: "replaced"` when its `reason` is `replaced`,
	 * and `{ isActive: false, reason: "rejected" }` when the backend refuses to keep it (e.g. the user is no longer allowed).
	 * Reject on other errors such as network errors: they are retried.
	 */
	keepAlive(request: { mogomogoSessionId: string }): Promise<KeepAliveResult>;
	/** `Mogomogo#stopMuttering()` */
	stop(request: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<void>;
}

/**
 * How a tapping session talks to your backend
 *
 * Forward each request to your backend, which calls the method of `Mogomogo` written in the comment.
 */
export interface TappingTransport {
	/** `Mogomogo#tapMogomogo()` (or `startTapping()`) */
	start(): Promise<
		{
			mogomogoSessionId: string;
			tracks: { mid: string }[];
		} & (
			| { requiresImmediateRenegotiation: false }
			| { requiresImmediateRenegotiation: true; sessionDescription: SessionDescription }
		)
	>;
	/** `Mogomogo#renegotiateTapperSession()` */
	renegotiate(request: {
		mogomogoSessionId: string;
		sessionDescription: SessionDescription;
	}): Promise<void>;
	/**
	 * `Mogomogo#keepTappingAlive()`
	 *
	 * Resolve `{ isActive: false }` when the tapper session is gone (`MogomogoSessionNotFoundError`)
	 * or the mutterer is no longer active (`isMuttererActive: false`),
	 * and `{ isActive: false, reason: "rejected" }` when the backend refuses to keep it (e.g. the user is no longer allowed).
	 * Reject on other errors such as network errors: they are retried.
	 */
	keepAlive(request: { mogomogoSessionId: string }): Promise<KeepAliveResult>;
	/** `Mogomogo#stopTapping()` */
	stop(request: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<void>;
}

/**
 * Why a session ended
 *
 * - `stopped`: `stop()` was called
 * - `sessionLost`: the backend says the session is gone (timed out, stopped elsewhere, the mutterer stopped, ...)
 * - `replaced`: the backend says another session has taken over (e.g. the user started muttering again in another tab)
 * - `rejected`: the backend refuses to keep the session (e.g. the user is no longer allowed to use it)
 * - `backendUnreachable`: keep-alives kept failing for `backendUnreachableTimeout` (e.g. the network is down),
 *   after which the backend must have timed the session out
 * - `connectionFailed`: the WebRTC connection failed
 */
export type SessionEndReason =
	| "stopped"
	| "sessionLost"
	| "replaced"
	| "rejected"
	| "backendUnreachable"
	| "connectionFailed";

/** Why the backend says a session is gone */
type BackendGoneReason = "sessionLost" | "replaced" | "rejected";

/** What the transport resolves for a keep-alive */
export type KeepAliveResult =
	| { isActive: true; tappersCount: number }
	| {
			isActive: false;
			/**
			 * `replaced` when another session has taken over, `rejected` when the backend refuses to keep the session.
			 * Omit it when the session is just gone.
			 */
			reason?: "replaced" | "rejected" | undefined;
	  };

interface SessionEvents {
	/** The number of active tappers changed */
	tappersCount: [count: number];
	/**
	 * Whether the backend answers keep-alives: `false` when one fails, `true` when one succeeds again.
	 * The session ends with `backendUnreachable` when it stays `false` for `backendUnreachableTimeout`.
	 * @param error The failure of the keep-alive, when `false`
	 */
	backendReachable: [reachable: boolean, error: TransportError | undefined];
	/** The connection was lost, and a new one is being made (the tappers do not hear the mutterer meanwhile) */
	reconnecting: [];
	/** A new connection has been made. {@link Session.mogomogoSessionId} has changed. */
	reconnected: [];
	/**
	 * The session ended. Emitted once, after everything of the session has been released.
	 * The listeners are removed after this: start a new session to go on.
	 * @param error What made it end, for `backendUnreachable` and `connectionFailed`
	 */
	end: [reason: SessionEndReason, error: MogomogoError | undefined];
	[event: string]: unknown[];
}

interface SessionOptions {
	/**
	 * Milliseconds between keep-alives. Keep it well below `sessionTimeout` of the backend.
	 * @default 20_000
	 */
	keepAliveInterval?: number | undefined;
	/**
	 * Milliseconds of failing keep-alives after which the session ends with `backendUnreachable`.
	 * Match it with `sessionTimeout` of the backend.
	 * @default 3 * keepAliveInterval
	 */
	backendUnreachableTimeout?: number | undefined;
	/**
	 * Make a new connection by itself when the connection is lost (e.g. the network changed from Wi-Fi to mobile data).
	 * When `false`, the session ends with `connectionFailed` instead.
	 * @default true
	 */
	reconnect?: boolean | undefined;
	/**
	 * Milliseconds the connection may stay `disconnected` before making a new one.
	 * A short loss can recover by itself within this.
	 * @default 3_000
	 */
	reconnectDelay?: number | undefined;
	/**
	 * Milliseconds to keep trying to make a new connection, after which the session ends with `connectionFailed`
	 * @default 30_000
	 */
	reconnectTimeout?: number | undefined;
}

const DEFAULT_RECONNECT_DELAY = 3_000;
const DEFAULT_RECONNECT_TIMEOUT = 30_000;
/** Milliseconds to wait before each retry of reconnecting (the last one repeats) */
const RECONNECT_BACKOFF = [1_000, 2_000, 4_000, 8_000];

/**
 * A session is used once: it starts with `start()` and ends with `stop()` or by itself (see {@link SessionEndReason}).
 * When it ends, it releases everything it holds (the connection, timers, the input device, ...),
 * so start a new session to go on: nothing of the old one is carried over.
 *
 * While it lasts, it gets over a lost connection by making a new one (see {@link SessionOptions.reconnect}).
 * The session on the backend is then replaced with a new one: {@link mogomogoSessionId} changes.
 */
abstract class Session<TEvents extends SessionEvents> extends Emitter<TEvents> {
	readonly #keepAlive: (request: { mogomogoSessionId: string }) => Promise<KeepAliveResult>;
	readonly #stopOnBackend: (request: { mogomogoSessionId: string }) => Promise<void>;
	readonly #backendUnreachableTimeout: number;
	readonly #reconnect: boolean;
	readonly #reconnectDelay: number;
	readonly #reconnectTimeout: number;
	#mogomogoSessionId: string;
	#timer: ReturnType<typeof setInterval> | null = null;
	#tappersCount = 0;
	#ended = false;
	#backendReachable = true;
	/** `Date.now()` when the backend last answered a keep-alive */
	#lastReachedAt = Date.now();
	#reconnecting = false;
	#disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
	#unwatchConnection: () => void = () => {};
	/** Wakes up a reconnection waiting for its next try */
	#wake: () => void = () => {};

	constructor({
		mogomogoSessionId,
		keepAlive,
		stop,
		keepAliveInterval = DEFAULT_KEEP_ALIVE_INTERVAL,
		backendUnreachableTimeout = keepAliveInterval * 3,
		reconnect = true,
		reconnectDelay = DEFAULT_RECONNECT_DELAY,
		reconnectTimeout = DEFAULT_RECONNECT_TIMEOUT,
	}: {
		mogomogoSessionId: string;
		keepAlive: (request: { mogomogoSessionId: string }) => Promise<KeepAliveResult>;
		stop: (request: { mogomogoSessionId: string }) => Promise<void>;
	} & SessionOptions) {
		super();
		this.#mogomogoSessionId = mogomogoSessionId;
		this.#keepAlive = keepAlive;
		this.#stopOnBackend = stop;
		this.#backendUnreachableTimeout = backendUnreachableTimeout;
		this.#reconnect = reconnect;
		this.#reconnectDelay = reconnectDelay;
		this.#reconnectTimeout = reconnectTimeout;
		this.#timer = setInterval(() => void this.refresh(), keepAliveInterval);
	}

	/** The ID of the session on the backend. It changes when a new connection is made. */
	get mogomogoSessionId(): string {
		return this.#mogomogoSessionId;
	}

	/** The number of active tappers (including yourself when tapping) */
	get tappersCount(): number {
		return this.#tappersCount;
	}

	/** Whether the session has ended */
	get ended(): boolean {
		return this.#ended;
	}

	/** Whether the backend answered the last keep-alive */
	get backendReachable(): boolean {
		return this.#backendReachable;
	}

	/** Whether it is making a new connection now */
	get reconnecting(): boolean {
		return this.#reconnecting;
	}

	/**
	 * Keep the session alive now and update {@link tappersCount}. Called periodically by itself.
	 * Never rejects: a failure is retried on the next tick, and ends the session when it goes on too long.
	 */
	async refresh(): Promise<void> {
		if (this.#ended) return;
		const mogomogoSessionId = this.#mogomogoSessionId;
		let result: KeepAliveResult;
		try {
			result = await TransportError.call("keepAlive", () => this.#keepAlive({ mogomogoSessionId }));
		} catch (error) {
			if (this.#ended || mogomogoSessionId !== this.#mogomogoSessionId) return;
			this.#setBackendReachable(false, error as TransportError);
			if (Date.now() - this.#lastReachedAt >= this.#backendUnreachableTimeout)
				await this.endQuietly("backendUnreachable", error as TransportError);
			return;
		}
		this.#lastReachedAt = Date.now();
		this.#setBackendReachable(true);
		// The answer about a session already replaced by a new connection
		if (this.#ended || mogomogoSessionId !== this.#mogomogoSessionId) return;
		if (!result.isActive) {
			await this.backendSaysGone(result.reason ?? "sessionLost");
			return;
		}
		this.backendSaysActive();
		if (result.tappersCount !== this.#tappersCount) {
			this.#tappersCount = result.tappersCount;
			this.emit("tappersCount", result.tappersCount);
		}
	}

	#setBackendReachable(reachable: boolean, error?: TransportError): void {
		if (reachable === this.#backendReachable) return;
		this.#backendReachable = reachable;
		this.emit("backendReachable", reachable, error);
	}

	/**
	 * Use the session made on the backend for a new connection, and stop the previous one there (best effort).
	 * @throws `AbortError` When the session has ended meanwhile (the new one is stopped)
	 */
	protected adoptSession(mogomogoSessionId: string): void {
		const previous = this.#mogomogoSessionId;
		if (this.#ended) {
			void this.#stopOnBackend({ mogomogoSessionId }).catch(() => {});
			throw abortError();
		}
		if (previous === mogomogoSessionId) return;
		this.#mogomogoSessionId = mogomogoSessionId;
		void this.#stopOnBackend({ mogomogoSessionId: previous }).catch(() => {});
	}

	/** Follow the state of the (new) connection, to make a new one when it is lost */
	protected watchConnection(peerConnection: RTCPeerConnection): void {
		this.#unwatchConnection();
		const clearDisconnectedTimer = () => {
			if (this.#disconnectedTimer !== null) clearTimeout(this.#disconnectedTimer);
			this.#disconnectedTimer = null;
		};
		const lost = new WebRtcError("Peer connection lost", { reason: "connectionFailed" });
		const onChange = () => {
			if (this.#ended || this.#reconnecting) return;
			switch (peerConnection.connectionState) {
				case "connected":
					clearDisconnectedTimer();
					break;
				case "disconnected":
					this.#disconnectedTimer ??= setTimeout(() => {
						this.#disconnectedTimer = null;
						void this.reconnectOrEnd(lost);
					}, this.#reconnectDelay);
					break;
				case "failed":
					clearDisconnectedTimer();
					void this.reconnectOrEnd(
						new WebRtcError("Peer connection failed", { reason: "connectionFailed" }),
					);
					break;
			}
		};
		peerConnection.addEventListener("connectionstatechange", onChange);
		this.#unwatchConnection = () => {
			peerConnection.removeEventListener("connectionstatechange", onChange);
			clearDisconnectedTimer();
		};
	}

	/** A keep-alive says the session is active */
	protected backendSaysActive(): void {}

	/** The backend says the session is gone (by a keep-alive). It ends by default. */
	protected async backendSaysGone(reason: BackendGoneReason): Promise<void> {
		await this.endQuietly(reason);
	}

	/** Whether it makes a new connection by itself ({@link SessionOptions.reconnect}) */
	protected get reconnectEnabled(): boolean {
		return this.#reconnect;
	}

	/**
	 * Make a new connection, retrying until {@link SessionOptions.reconnectTimeout}.
	 * Ends the session when the backend says there is nothing to connect to any more, or when it times out.
	 */
	protected async reconnectOrEnd(cause: MogomogoError): Promise<void> {
		if (this.#ended || this.#reconnecting) return;
		if (!this.#reconnect) {
			await this.endQuietly("connectionFailed", cause);
			return;
		}
		this.#reconnecting = true;
		this.emit("reconnecting");
		const deadline = Date.now() + this.#reconnectTimeout;
		let lastError: MogomogoError = cause;
		for (let attempt = 0; ; attempt++) {
			if (attempt > 0)
				await this.#waitForRetry(
					RECONNECT_BACKOFF[Math.min(attempt, RECONNECT_BACKOFF.length) - 1]!,
				);
			if (this.#ended) return;
			try {
				await this.replaceConnection();
			} catch (error) {
				if (this.#ended) return;
				if (!isMogomogoError(error)) {
					// A bug: give up rather than retrying it
					this.#reconnecting = false;
					await this.endQuietly("connectionFailed", lastError);
					throw error;
				}
				lastError = error;
				const gone = await this.#whyGone();
				if (this.#ended) return;
				if (gone !== null || Date.now() >= deadline) {
					this.#reconnecting = false;
					if (gone !== null) await this.endQuietly(gone);
					else await this.endQuietly("connectionFailed", lastError);
					return;
				}
				continue;
			}
			this.#reconnecting = false;
			if (this.#ended) return;
			this.emit("reconnected");
			void this.refresh();
			return;
		}
	}

	/** Whether the backend says the session is gone (`null`: it is not, or the backend cannot be asked now) */
	async #whyGone(): Promise<BackendGoneReason | null> {
		const mogomogoSessionId = this.#mogomogoSessionId;
		try {
			const result = await this.#keepAlive({ mogomogoSessionId });
			if (result.isActive) return null;
			return result.reason ?? "sessionLost";
		} catch {
			return null;
		}
	}

	/** Wait for the next try, or less when the browser gets back online or the session ends */
	#waitForRetry(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				globalThis.removeEventListener?.("online", done);
				this.#wake = () => {};
				resolve();
			};
			const timer = setTimeout(done, ms);
			globalThis.addEventListener?.("online", done);
			this.#wake = done;
		});
	}

	/**
	 * Make a new connection and switch to it. Call {@link adoptSession} with the ID of the new session on the backend
	 * as soon as it is known, and {@link watchConnection} with the new connection.
	 * Close what was made when it fails.
	 */
	protected abstract replaceConnection(): Promise<void>;

	/**
	 * Stop the session
	 *
	 * Everything in the browser is released even when it rejects.
	 * @throws {@link TransportError} When telling the backend fails (the backend times the session out then)
	 */
	async stop(): Promise<void> {
		await this.end("stopped");
	}

	protected async end(reason: SessionEndReason, error?: MogomogoError): Promise<void> {
		if (this.#ended) return;
		this.#ended = true;
		if (this.#timer !== null) clearInterval(this.#timer);
		this.#timer = null;
		this.#unwatchConnection();
		this.#wake();
		try {
			try {
				// What is in the browser first, so that nothing is left even when the backend cannot be reached
				this.close(reason);
			} finally {
				const mogomogoSessionId = this.#mogomogoSessionId;
				await TransportError.call("stop", () => this.#stopOnBackend({ mogomogoSessionId }));
			}
		} finally {
			this.emit("end", reason, error);
			this.removeAllListeners();
		}
	}

	/**
	 * End the session by itself. Telling the backend may fail here (e.g. offline),
	 * which is fine: the session has been released, and the backend times it out.
	 */
	protected async endQuietly(reason: SessionEndReason, error?: MogomogoError): Promise<void> {
		await this.end(reason, error).catch(() => {});
	}

	/** Release everything of the session in the browser. The session on the backend is stopped after this. */
	protected abstract close(reason: SessionEndReason): void;
}

export interface MutteringSessionOptions extends SessionOptions {
	transport: MutteringTransport;
	/**
	 * How the audio is captured and encoded
	 * @default AUDIO_PROFILES.music
	 */
	profile?: AudioProfile | undefined;
	/** Overrides the bitrate of {@link profile} (bits per second) */
	maxBitrate?: number | undefined;
	/** `MediaDeviceInfo.deviceId` of the input device. Ignored when {@link stream} is given. */
	deviceId?: string | undefined;
	/**
	 * Capture the default device when {@link deviceId} is not available (unplugged, ...).
	 * {@link MutteringSession.unavailableDeviceId} tells it happened.
	 * @default false
	 */
	fallbackToDefaultDevice?: boolean | undefined;
	/**
	 * Emit `reminder` every this milliseconds while muttering, e.g. to remind the user that they are still on air.
	 * `undefined` or `0` turns it off. See {@link MutteringSession.setReminderInterval}.
	 */
	reminderInterval?: number | undefined;
	/** Publish this stream instead of capturing one with {@link profile} */
	stream?: MediaStream | undefined;
	/**
	 * Which channels of the input are sent. See {@link ChannelMode}.
	 * @default "stereo"
	 */
	channelMode?: ChannelMode | undefined;
	/** Creates the `AudioContext` used for the channel modes other than `stereo` */
	createAudioContext?: (() => AudioContext) | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	connectionTimeout?: number | undefined;
	signal?: AbortSignal | undefined;
	mediaDevices?: MediaDevices | undefined;
}

/**
 * Muttering with everything around it: capturing the input device, keep-alive and the number of tappers
 *
 * @example
 * const session = await MutteringSession.start({ transport });
 * session.on("tappersCount", (count) => render(count));
 * session.on("end", (reason) => render(reason));
 */
export interface MutteringSessionEvents extends SessionEvents {
	/** Emitted every `reminderInterval` while muttering, with the milliseconds since the start */
	reminder: [elapsed: number];
	/**
	 * The input device stopped giving audio (unplugged, the permission revoked, ...).
	 * The session goes on sending silence: switch the device with {@link MutteringSession.switchInputDevice},
	 * or stop the session.
	 * @param deviceId The device which ended (`undefined`: the default device or the given stream)
	 */
	inputEnded: [deviceId: string | undefined];
}

export class MutteringSession extends Session<MutteringSessionEvents> {
	#mutterer: Mutterer;
	readonly #transport: MutteringTransport;
	readonly #profile: AudioProfile;
	readonly #mediaDevices: MediaDevices | undefined;
	readonly #ownsStream: boolean;
	readonly #createAudioContext: (() => AudioContext) | undefined;
	readonly #rtcConfiguration: RTCConfiguration;
	readonly #connectionTimeout: number | undefined;
	/** `Date.now()` when muttering started */
	readonly startedAt: number = Date.now();
	/** The requested input device which was not available, when it fell back to the default device */
	readonly unavailableDeviceId: string | undefined;
	#deviceId: string | undefined;
	#reminderInterval: number | undefined;
	#reminderTimer: ReturnType<typeof setTimeout> | null = null;
	/** The stream from the input device (or the given one), before {@link ChannelMode} is applied */
	#input: MediaStream;
	#routing: ChannelRouting;
	/** Serializes the changes of the input and the channel mode */
	#change: Promise<unknown> = Promise.resolve();
	#unwatchInput: () => void = () => {};

	private constructor(
		opts: {
			mutterer: Mutterer;
			transport: MutteringTransport;
			profile: AudioProfile;
			mediaDevices: MediaDevices | undefined;
			ownsStream: boolean;
			mogomogoSessionId: string;
			deviceId: string | undefined;
			input: MediaStream;
			routing: ChannelRouting;
			createAudioContext: (() => AudioContext) | undefined;
			unavailableDeviceId: string | undefined;
			reminderInterval: number | undefined;
			rtcConfiguration: RTCConfiguration;
			connectionTimeout: number | undefined;
		} & SessionOptions,
	) {
		super({
			...opts,
			keepAlive: (request) => opts.transport.keepAlive(request),
			stop: (request) => opts.transport.stop(request),
		});
		this.#mutterer = opts.mutterer;
		this.#transport = opts.transport;
		this.#profile = opts.profile;
		this.#mediaDevices = opts.mediaDevices;
		this.#ownsStream = opts.ownsStream;
		this.#rtcConfiguration = opts.rtcConfiguration;
		this.#connectionTimeout = opts.connectionTimeout;
		this.#deviceId = opts.deviceId;
		this.#input = opts.input;
		this.#routing = opts.routing;
		this.#createAudioContext = opts.createAudioContext;
		this.unavailableDeviceId = opts.unavailableDeviceId;
		this.setReminderInterval(opts.reminderInterval);
		this.#watchInput(opts.input);
		this.watchConnection(this.#mutterer.peerConnection);
	}

	/** Emit `inputEnded` when a track of the input ends by itself (`stop()` does not fire `ended`) */
	#watchInput(input: MediaStream): void {
		this.#unwatchInput();
		const tracks = input.getAudioTracks();
		const onEnded = () => {
			if (!this.ended) this.emit("inputEnded", this.#deviceId);
		};
		for (const track of tracks) track.addEventListener("ended", onEnded);
		this.#unwatchInput = () => {
			for (const track of tracks) track.removeEventListener("ended", onEnded);
		};
	}

	/**
	 * Start muttering
	 *
	 * Nothing is left behind when it fails: the captured input is released and the backend is told to stop.
	 * @throws {@link MediaInputError} When the input device cannot be used
	 * @throws {@link WebRtcError} When the connection cannot be established
	 * @throws {@link TransportError} When the transport fails
	 * @throws `AbortError` When {@link MutteringSessionOptions.signal} is aborted while starting
	 */
	static async start({
		transport,
		profile: baseProfile = AUDIO_PROFILES.music,
		maxBitrate,
		deviceId: requestedDeviceId,
		fallbackToDefaultDevice = false,
		reminderInterval,
		stream: givenStream,
		channelMode = "stereo",
		createAudioContext,
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		connectionTimeout,
		keepAliveInterval,
		backendUnreachableTimeout,
		reconnect,
		reconnectDelay,
		reconnectTimeout,
		signal,
		mediaDevices,
	}: MutteringSessionOptions): Promise<MutteringSession> {
		signal?.throwIfAborted();
		const profile =
			maxBitrate === undefined ? baseProfile : withMaxBitrate(baseProfile, maxBitrate);
		let deviceId = requestedDeviceId;
		let unavailableDeviceId: string | undefined;
		const capture = () =>
			getAudioStream({ profile, deviceId, ...(mediaDevices ? { mediaDevices } : {}) });
		let input = givenStream;
		if (!input) {
			try {
				input = await capture();
			} catch (error) {
				if (!fallbackToDefaultDevice || deviceId === undefined || !isDeviceUnavailableError(error))
					throw error;
				unavailableDeviceId = deviceId;
				deviceId = undefined;
				input = await capture();
			}
		}

		let mogomogoSessionId: string | undefined;
		let routing: ChannelRouting | undefined;
		let mutterer: Mutterer;
		try {
			routing = await routeChannels(input, channelMode, { createAudioContext });
			mutterer = await Mutterer.start({
				stream: routing.stream,
				profile,
				rtcConfiguration,
				connectionTimeout,
				signaling: {
					startMuttering: async (request) => {
						const response = await transport.start(request);
						mogomogoSessionId = response.mogomogoSessionId;
						return { sessionDescription: response.sessionDescription };
					},
					// The session stops it on the backend by itself
					stopMuttering: async () => {},
				},
			});
		} catch (error) {
			await routing?.close();
			if (!givenStream) for (const track of input.getTracks()) track.stop();
			// Best effort: otherwise the backend times it out
			if (mogomogoSessionId !== undefined)
				await transport.stop({ mogomogoSessionId }).catch(() => {});
			throw error;
		}

		const session = new MutteringSession({
			mutterer,
			transport,
			profile,
			mediaDevices,
			ownsStream: !givenStream,
			mogomogoSessionId: mogomogoSessionId!,
			deviceId: givenStream ? undefined : deviceId,
			keepAliveInterval,
			backendUnreachableTimeout,
			reconnect,
			reconnectDelay,
			reconnectTimeout,
			input,
			routing,
			createAudioContext,
			unavailableDeviceId,
			reminderInterval,
			rtcConfiguration,
			connectionTimeout,
		});
		if (signal?.aborted) {
			await session.stop().catch(() => {});
			throw signal.reason ?? abortError();
		}
		void session.refresh();
		return session;
	}

	/** The published stream */
	get stream(): MediaStream {
		return this.#mutterer.stream;
	}

	/** Milliseconds between `reminder`s (`undefined`: off) */
	get reminderInterval(): number | undefined {
		return this.#reminderInterval;
	}

	/**
	 * Change the interval of `reminder` (`undefined` or `0`: off).
	 * The reminders keep counting from {@link startedAt}: with 15 minutes, they come at 15, 30, 45, ... minutes.
	 */
	setReminderInterval(interval: number | undefined): void {
		if (this.#reminderTimer !== null) clearTimeout(this.#reminderTimer);
		this.#reminderTimer = null;
		this.#reminderInterval = interval !== undefined && interval > 0 ? interval : undefined;
		if (this.#reminderInterval !== undefined && !this.ended) this.#scheduleReminder();
	}

	#scheduleReminder(): void {
		const interval = this.#reminderInterval!;
		const elapsed = Date.now() - this.startedAt;
		const next = (Math.floor(elapsed / interval) + 1) * interval;
		this.#reminderTimer = setTimeout(() => {
			this.#reminderTimer = null;
			if (this.ended) return;
			// Timers of background tabs can be late. Tell the actual time and keep the schedule.
			this.emit("reminder", Date.now() - this.startedAt);
			this.#scheduleReminder();
		}, next - elapsed);
	}

	/** Which channels of the input are sent */
	get channelMode(): ChannelMode {
		return this.#routing.mode;
	}

	/**
	 * The number of channels of the input.
	 * When it is 1 (a mono microphone), every {@link ChannelMode} sends the same sound.
	 */
	get inputChannelCount(): number {
		return this.#routing.inputChannelCount;
	}

	/** `MediaDeviceInfo.deviceId` of the input device (`undefined`: the default device) */
	get deviceId(): string | undefined {
		return this.#deviceId;
	}

	get peerConnection(): RTCPeerConnection {
		return this.#mutterer.peerConnection;
	}

	/**
	 * Switch the input device without interrupting the tappers
	 * @throws {@link MediaInputError} When the device cannot be used (the current one stays)
	 * @throws `AbortError` When the session ends while switching
	 */
	async switchInputDevice(deviceId: string | undefined): Promise<void> {
		await this.#serialize(async () => {
			if (!this.#ownsStream)
				throw new TypeError("The input device cannot be switched for a given stream");
			const input = await getAudioStream({
				profile: this.#profile,
				deviceId,
				...(this.#mediaDevices ? { mediaDevices: this.#mediaDevices } : {}),
			});
			try {
				await this.#replace(input, this.#routing.mode, deviceId);
			} catch (error) {
				for (const track of input.getTracks()) track.stop();
				throw error;
			}
		});
	}

	/**
	 * Change which channels of the input are sent, without interrupting the tappers.
	 * The sound is crossfaded in a few milliseconds, so that it does not click.
	 * @throws `AbortError` When the session ends while changing
	 */
	async setChannelMode(mode: ChannelMode): Promise<void> {
		await this.#serialize(async () => {
			if (mode === this.#routing.mode) return;
			this.#throwIfEnded();
			// The same stream keeps being sent, crossfaded to the new mode
			this.#routing.setMode(mode);
		});
	}

	/**
	 * Send {@link input} in {@link mode} instead.
	 * Either everything is replaced, or nothing is (and what was made for the new one is released).
	 */
	async #replace(
		input: MediaStream,
		mode: ChannelMode,
		deviceId: string | undefined,
	): Promise<void> {
		this.#throwIfEnded();
		const routing = await routeChannels(input, mode, {
			createAudioContext: this.#createAudioContext,
		});
		try {
			this.#throwIfEnded();
			await WebRtcError.negotiate("Replacing the tracks", () =>
				this.#mutterer.replaceStream(routing.stream),
			);
			this.#throwIfEnded();
		} catch (error) {
			await routing.close();
			throw error;
		}
		const previousInput = this.#input;
		const previousRouting = this.#routing;
		this.#input = input;
		this.#routing = routing;
		this.#deviceId = deviceId;
		if (previousInput !== input) this.#watchInput(input);
		await previousRouting.close();
		if (this.#ownsStream && previousInput !== input)
			for (const track of previousInput.getTracks()) track.stop();
	}

	/** A change still running when the session ends gives up, so that it does not keep a device open */
	#throwIfEnded(): void {
		if (this.ended) throw abortError();
	}

	#serialize<T>(change: () => Promise<T>): Promise<T> {
		const result = this.#change.then(change);
		this.#change = result.catch(() => {});
		return result;
	}

	protected close(): void {
		this.setReminderInterval(undefined);
		this.#unwatchInput();
		this.#mutterer.close({ stopTracks: false });
		// Not waiting for a change in progress (it may wait for a permission prompt): it gives up by itself
		void this.#routing.close();
		if (this.#ownsStream) for (const track of this.#input.getTracks()) track.stop();
	}

	/** Publish the same stream on a new connection, replacing the session on the backend */
	protected async replaceConnection(): Promise<void> {
		await this.#serialize(async () => {
			this.#throwIfEnded();
			const mutterer = await Mutterer.start({
				stream: this.#routing.stream,
				profile: this.#profile,
				rtcConfiguration: this.#rtcConfiguration,
				connectionTimeout: this.#connectionTimeout,
				signaling: {
					startMuttering: async (request) => {
						const response = await this.#transport.start(request);
						// Adopted at once, so that keep-alives go to the new one even if connecting fails
						this.adoptSession(response.mogomogoSessionId);
						return { sessionDescription: response.sessionDescription };
					},
					stopMuttering: async () => {},
				},
			});
			if (this.ended) {
				mutterer.close({ stopTracks: false });
				throw abortError();
			}
			const previous = this.#mutterer;
			this.#mutterer = mutterer;
			previous.close({ stopTracks: false });
			this.watchConnection(mutterer.peerConnection);
		});
	}
}

interface TappingSessionEvents extends SessionEvents {
	/**
	 * Whether the browser blocked the playback (autoplay policy).
	 * Call `resume()` from a user gesture (e.g. a click) when it is `true`.
	 */
	playbackBlocked: [blocked: boolean];
}

export interface TappingSessionOptions extends SessionOptions {
	transport: TappingTransport;
	/**
	 * Opus parameters put in our answer
	 * @default { stereo: true }
	 */
	opus?: OpusParameters | undefined;
	/** @default 1 */
	volume?: number | undefined;
	/**
	 * Creates the element which plays the stream
	 * @default () => new Audio()
	 */
	createMediaElement?: (() => HTMLMediaElement) | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	jitterBufferTarget?: number | undefined;
	connectionTimeout?: number | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * Tapping with everything around it: playback, volume, autoplay policy, keep-alive and the number of tappers
 *
 * @example
 * const session = await TappingSession.start({ transport });
 * session.on("playbackBlocked", (blocked) => showPlayButton(blocked));
 * session.volume = 0.5;
 */
/** Pull the tracks on a new connection, telling the ID of the session on the backend as soon as it is known */
const startTapper = (
	transport: TappingTransport,
	opts: Pick<
		TapperOptions,
		"opus" | "rtcConfiguration" | "jitterBufferTarget" | "connectionTimeout"
	>,
	onSession: (mogomogoSessionId: string) => void,
): Promise<Tapper> => {
	let mogomogoSessionId: string | undefined;
	return Tapper.start({
		...opts,
		signaling: {
			startTapping: async () => {
				const { mogomogoSessionId: id, ...response } = await transport.start();
				mogomogoSessionId = id;
				onSession(id);
				return response;
			},
			renegotiate: async ({ sessionDescription }) => {
				await transport.renegotiate({ mogomogoSessionId: mogomogoSessionId!, sessionDescription });
			},
			// The session stops it on the backend by itself
			stopTapping: async () => {},
		},
	});
};

export class TappingSession extends Session<TappingSessionEvents> {
	#tapper: Tapper;
	readonly #mediaElement: HTMLMediaElement;
	readonly #transport: TappingTransport;
	readonly #tapperOptions: Parameters<typeof startTapper>[1];
	#playbackBlocked = false;
	/** Tapped again because the mutterer had gone, and no keep-alive has said it is active since */
	#tappedAgain = false;

	private constructor(
		opts: {
			tapper: Tapper;
			mediaElement: HTMLMediaElement;
			mogomogoSessionId: string;
			transport: TappingTransport;
			tapperOptions: Parameters<typeof startTapper>[1];
		} & SessionOptions,
	) {
		super({
			...opts,
			keepAlive: (request) => opts.transport.keepAlive(request),
			stop: (request) => opts.transport.stop(request),
		});
		this.#tapper = opts.tapper;
		this.#mediaElement = opts.mediaElement;
		this.#transport = opts.transport;
		this.#tapperOptions = opts.tapperOptions;
		this.watchConnection(this.#tapper.peerConnection);
	}

	/**
	 * Start tapping and playing
	 *
	 * Nothing is left behind when it fails: the connection is closed and the backend is told to stop.
	 * @throws {@link WebRtcError} When the connection cannot be established
	 * @throws {@link TransportError} When the transport fails
	 * @throws `AbortError` When {@link TappingSessionOptions.signal} is aborted while starting
	 */
	static async start({
		transport,
		opus = { stereo: true },
		volume = 1,
		createMediaElement = () => new Audio(),
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		jitterBufferTarget,
		connectionTimeout,
		keepAliveInterval,
		backendUnreachableTimeout,
		reconnect,
		reconnectDelay,
		reconnectTimeout,
		signal,
	}: TappingSessionOptions): Promise<TappingSession> {
		signal?.throwIfAborted();
		const tapperOptions = { opus, rtcConfiguration, jitterBufferTarget, connectionTimeout };
		let mogomogoSessionId: string | undefined;
		let tapper: Tapper;
		try {
			tapper = await startTapper(transport, tapperOptions, (id) => {
				mogomogoSessionId = id;
			});
		} catch (error) {
			// Best effort: otherwise the backend times it out
			if (mogomogoSessionId !== undefined)
				await transport.stop({ mogomogoSessionId }).catch(() => {});
			throw error;
		}

		const mediaElement = createMediaElement();
		mediaElement.srcObject = tapper.stream;
		mediaElement.volume = volume;

		const session = new TappingSession({
			tapper,
			mediaElement,
			mogomogoSessionId: mogomogoSessionId!,
			transport,
			tapperOptions,
			keepAliveInterval,
			backendUnreachableTimeout,
			reconnect,
			reconnectDelay,
			reconnectTimeout,
		});
		if (signal?.aborted) {
			await session.stop().catch(() => {});
			throw signal.reason ?? abortError();
		}
		await session.resume();
		void session.refresh();
		return session;
	}

	/** The stream of the mutterer */
	get stream(): MediaStream {
		return this.#tapper.stream;
	}

	get peerConnection(): RTCPeerConnection {
		return this.#tapper.peerConnection;
	}

	/** The element playing the stream */
	get mediaElement(): HTMLMediaElement {
		return this.#mediaElement;
	}

	/**
	 * The volume of the playback, 0 to 1.
	 * Some browsers ignore it and leave the volume to the device (iOS): see {@link isVolumeAdjustable}.
	 */
	get volume(): number {
		return this.#mediaElement.volume;
	}

	set volume(volume: number) {
		this.#mediaElement.volume = Math.min(Math.max(volume, 0), 1);
	}

	/** Whether the browser blocked the playback (autoplay policy). See {@link resume}. */
	get playbackBlocked(): boolean {
		return this.#playbackBlocked;
	}

	/**
	 * (Re)start the playback. Call this from a user gesture when {@link playbackBlocked} is `true`.
	 * @returns Whether it is playing
	 */
	async resume(): Promise<boolean> {
		if (this.ended) return false;
		let blocked = false;
		try {
			await this.#mediaElement.play();
		} catch {
			blocked = true;
		}
		if (blocked !== this.#playbackBlocked) {
			this.#playbackBlocked = blocked;
			this.emit("playbackBlocked", blocked);
		}
		return !blocked;
	}

	/**
	 * The mutterer has gone. It may have started again (e.g. in another tab): try tapping once more,
	 * which taps the new one when the transport taps a mogomogo by its key, and ends when there is nothing to tap.
	 */
	protected async backendSaysGone(reason: BackendGoneReason): Promise<void> {
		// Once only: the new one being gone too means that it has really gone. A rejected tapper must not tap again
		if (!this.reconnectEnabled || this.#tappedAgain || reason === "rejected") {
			await this.endQuietly(reason);
			return;
		}
		this.#tappedAgain = true;
		await this.reconnectOrEnd(
			new WebRtcError("The mutterer has gone", { reason: "connectionFailed" }),
		);
	}

	protected backendSaysActive(): void {
		this.#tappedAgain = false;
	}

	protected close(): void {
		this.#mediaElement.pause();
		this.#mediaElement.srcObject = null;
		this.#tapper.close();
	}

	/** Pull the tracks again on a new connection, replacing the session on the backend */
	protected async replaceConnection(): Promise<void> {
		const tapper = await startTapper(this.#transport, this.#tapperOptions, (id) =>
			this.adoptSession(id),
		);
		if (this.ended) {
			tapper.close();
			throw abortError();
		}
		const previous = this.#tapper;
		this.#tapper = tapper;
		this.#mediaElement.srcObject = tapper.stream;
		previous.close();
		this.watchConnection(tapper.peerConnection);
		await this.resume();
	}
}

let volumeAdjustable: boolean | undefined;

/**
 * Whether the browser lets a page change the volume of a media element ({@link TappingSession.volume}).
 * iOS does not: the volume is always that of the device, and `volume` always reads 1.
 */
export const isVolumeAdjustable = (): boolean => {
	if (volumeAdjustable === undefined) {
		const probe = document.createElement("audio");
		probe.volume = 0.5;
		volumeAdjustable = probe.volume !== 1;
	}
	return volumeAdjustable;
};
