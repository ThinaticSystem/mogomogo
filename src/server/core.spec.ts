import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";

import { suite, test } from "vitest";

import { MogomogoError } from "../error.ts";
import { Mogomogo } from "./core.ts";
import { MogomogoNotFoundError, MogomogoSessionNotFoundError } from "./error.ts";
import { StorageProviderError } from "./storage-provider/interface.ts";
import { MemoryStorageProvider } from "./storage-provider/provider/memory/provider.ts";
import { WebRtcServerProviderError } from "./web-rtc-server-provider/interface.ts";

const createFakeWebRtcServerProvider = () => {
	let sessionCount = 0;
	const closed: { kind: string; sessionId: string; mids: string[]; renegotiate: boolean }[] = [];
	const provider: WebRtcServerProvider = {
		createSession: async () => ({ sessionId: `webrtc-${++sessionCount}` }),
		// @ts-expect-error Overloads are implemented loosely for testing
		createTrack: async (opts: { kind: "send" | "receive"; tracks: readonly unknown[] }) =>
			opts.kind === "send"
				? { sessionDescription: { type: "answer", sdp: "answer-sdp" } }
				: {
						tracks: opts.tracks.map((_, i) => ({ mid: `${i}` })),
						requiresImmediateRenegotiation: true,
						sessionDescription: { type: "offer", sdp: "offer-sdp" },
					},
		renegotiateSession: async () => {},
		closeTrack: async ({ kind, sessionId, tracks, sessionDescription }) => {
			closed.push({
				kind,
				sessionId,
				mids: tracks.map(({ mid }) => mid),
				renegotiate: sessionDescription !== undefined,
			});
		},
	};
	return { provider, closed };
};

const setup = () => {
	let now = new Date("2026-01-01T00:00:00Z");
	const { provider, closed } = createFakeWebRtcServerProvider();
	const storage = new MemoryStorageProvider();
	const reported: MogomogoError[] = [];
	const mogomogo = new Mogomogo({
		webRtcServerProvider: provider,
		storageProvider: storage,
		config: {
			sessionTimeout: 10_000,
			now: () => now,
			reportError: (error) => reported.push(error),
		},
	});
	const advance = (ms: number) => {
		now = new Date(now.getTime() + ms);
	};
	return { mogomogo, closed, advance, provider, storage, reported };
};

const startMuttering = (mogomogo: Mogomogo) =>
	mogomogo.startMuttering({
		fromBrowser: {
			sessionDescription: { sdp: "offer-sdp" },
			tracks: [{ trackName: "audio", mid: "0" }],
		},
	});

suite.concurrent("Mogomogo", () => {
	test("counts active tappers anonymously", async ({ expect }) => {
		const { mogomogo } = setup();
		const mutterer = await startMuttering(mogomogo);
		const id = mutterer.session.mogomogoSessionId;

		expect(await mogomogo.countTappers({ muttererMogomogoSessionId: id })).toBe(0);

		const tapperA = await mogomogo.startTapping({ muttererMogomogoSessionId: id });
		await mogomogo.startTapping({ muttererMogomogoSessionId: id });

		expect(tapperA.toBrowser.requiresImmediateRenegotiation).toBe(true);
		expect((await mogomogo.keepMutteringAlive({ mogomogoSessionId: id })).tappersCount).toBe(2);

		expect(
			await mogomogo.stopTapping({ mogomogoSessionId: tapperA.session.mogomogoSessionId }),
		).toEqual({
			muttererMogomogoSessionId: id,
			mogomogoKey: null,
			tappersCount: 1,
		});
		expect(await mogomogo.countTappers({ muttererMogomogoSessionId: id })).toBe(1);
	});

	test("tells which mogomogo lost a tapper", async ({ expect }) => {
		const { mogomogo } = setup();
		await mogomogo.openMogomogo({
			mogomogoKey: "mogomogo-a",
			fromBrowser: {
				sessionDescription: { sdp: "offer-sdp" },
				tracks: [{ trackName: "audio", mid: "0" }],
			},
		});
		const tapper = await mogomogo.tapMogomogo({ mogomogoKey: "mogomogo-a" });

		expect(
			(await mogomogo.stopTapping({ mogomogoSessionId: tapper.session.mogomogoSessionId }))
				.mogomogoKey,
		).toBe("mogomogo-a");
	});

	test("does not count tappers which have timed out", async ({ expect }) => {
		const { mogomogo, advance } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		const tapperA = await mogomogo.startTapping({ muttererMogomogoSessionId: id });
		await mogomogo.startTapping({ muttererMogomogoSessionId: id });

		advance(6_000);
		await mogomogo.keepMutteringAlive({ mogomogoSessionId: id });
		await mogomogo.keepTappingAlive({ mogomogoSessionId: tapperA.session.mogomogoSessionId });
		advance(6_000);

		expect(await mogomogo.countTappers({ muttererMogomogoSessionId: id })).toBe(1);
	});

	test("rejects tapping a mutterer which has timed out", async ({ expect }) => {
		const { mogomogo, advance } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		advance(11_000);

		expect(await mogomogo.isMutteringActive({ mogomogoSessionId: id })).toBe(false);
		await expect(mogomogo.startTapping({ muttererMogomogoSessionId: id })).rejects.toBeInstanceOf(
			MogomogoSessionNotFoundError,
		);
		await expect(mogomogo.keepMutteringAlive({ mogomogoSessionId: id })).rejects.toBeInstanceOf(
			MogomogoSessionNotFoundError,
		);
	});

	test("tells tappers that the mutterer has stopped", async ({ expect }) => {
		const { mogomogo, closed } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		const tapper = await mogomogo.startTapping({ muttererMogomogoSessionId: id });

		await mogomogo.stopMuttering({ mogomogoSessionId: id });

		expect(closed).toContainEqual({
			kind: "send",
			sessionId: "webrtc-1",
			mids: ["0"],
			renegotiate: false,
		});
		expect(
			await mogomogo.keepTappingAlive({ mogomogoSessionId: tapper.session.mogomogoSessionId }),
		).toEqual({ isMuttererActive: false, tappersCount: 0 });
	});

	test("closes the tracks of the tapper side", async ({ expect }) => {
		const { mogomogo, closed } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		const tapper = await mogomogo.startTapping({ muttererMogomogoSessionId: id });

		await mogomogo.stopTapping({
			mogomogoSessionId: tapper.session.mogomogoSessionId,
			sessionDescription: { sdp: "answer-sdp" },
		});

		expect(closed).toContainEqual({
			kind: "receive",
			sessionId: "webrtc-2",
			mids: ["0"],
			renegotiate: true,
		});
		await expect(
			mogomogo.stopTapping({ mogomogoSessionId: tapper.session.mogomogoSessionId }),
		).rejects.toBeInstanceOf(MogomogoSessionNotFoundError);
	});

	test("cleans up outdated sessions", async ({ expect }) => {
		const { mogomogo, advance } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		advance(11_000);

		await mogomogo.cleanUpOutdatedSessions();

		await expect(mogomogo.stopMuttering({ mogomogoSessionId: id })).rejects.toBeInstanceOf(
			MogomogoSessionNotFoundError,
		);
	});

	test("opens a mogomogo and lets tappers join it by its key", async ({ expect }) => {
		const { mogomogo } = setup();
		const opened = await mogomogo.openMogomogo({
			mogomogoKey: "alice",
			fromBrowser: {
				sessionDescription: { sdp: "offer-sdp" },
				tracks: [{ trackName: "a", mid: "0" }],
			},
		});
		const muttererId = opened.session.mogomogoSessionId;

		const tapper = await mogomogo.tapMogomogo({ mogomogoKey: "alice" });
		expect(tapper.toBrowser.requiresImmediateRenegotiation).toBe(true);
		expect(await mogomogo.getMogomogo({ mogomogoKey: "alice" })).toEqual({
			isOpen: true,
			tappersCount: 1,
		});
		expect(await mogomogo.listOpenMogomogos()).toEqual(["alice"]);
		expect(
			await mogomogo.keepMutteringAlive({ mogomogoSessionId: muttererId, mogomogoKey: "alice" }),
		).toEqual({ tappersCount: 1 });

		await expect(
			mogomogo.keepMutteringAlive({ mogomogoSessionId: muttererId, mogomogoKey: "bob" }),
		).rejects.toBeInstanceOf(MogomogoSessionNotFoundError);
		await expect(mogomogo.tapMogomogo({ mogomogoKey: "bob" })).rejects.toBeInstanceOf(
			MogomogoNotFoundError,
		);

		expect(await mogomogo.stopMuttering({ mogomogoSessionId: muttererId })).toEqual({
			closedMogomogoKey: "alice",
		});
		expect(await mogomogo.getMogomogo({ mogomogoKey: "alice" })).toEqual({
			isOpen: false,
			tappersCount: 0,
		});
		expect(await mogomogo.listOpenMogomogos()).toEqual([]);
	});

	test("replaces the mutterer when the mogomogo is opened again", async ({ expect }) => {
		const { mogomogo, closed } = setup();
		const open = () =>
			mogomogo.openMogomogo({
				mogomogoKey: "alice",
				fromBrowser: {
					sessionDescription: { sdp: "offer-sdp" },
					tracks: [{ trackName: "a", mid: "0" }],
				},
			});
		const first = (await open()).session.mogomogoSessionId;
		const second = (await open()).session.mogomogoSessionId;

		expect(closed).toContainEqual({
			kind: "send",
			sessionId: "webrtc-1",
			mids: ["0"],
			renegotiate: false,
		});
		await expect(mogomogo.keepMutteringAlive({ mogomogoSessionId: first })).rejects.toBeInstanceOf(
			MogomogoSessionNotFoundError,
		);
		expect(await mogomogo.keepMutteringAlive({ mogomogoSessionId: second })).toEqual({
			tappersCount: 0,
		});

		expect(await mogomogo.closeMogomogo({ mogomogoKey: "alice" })).toEqual({ wasOpen: true });
		expect(await mogomogo.closeMogomogo({ mogomogoKey: "alice" })).toEqual({ wasOpen: false });
	});

	test("reports mogomogos closed by timeout on clean-up", async ({ expect }) => {
		const { mogomogo, advance } = setup();
		const fromBrowser = {
			sessionDescription: { sdp: "offer-sdp" },
			tracks: [{ trackName: "a", mid: "0" }],
		};
		await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });
		advance(6_000);
		const bob = await mogomogo.openMogomogo({ mogomogoKey: "bob", fromBrowser });
		advance(6_000);
		await mogomogo.keepMutteringAlive({ mogomogoSessionId: bob.session.mogomogoSessionId });

		expect(await mogomogo.listOpenMogomogos()).toEqual(["bob"]);
		expect(await mogomogo.cleanUpOutdatedSessions()).toEqual({ closedMogomogoKeys: ["alice"] });
		expect(await mogomogo.cleanUpOutdatedSessions()).toEqual({ closedMogomogoKeys: [] });
		await expect(mogomogo.tapMogomogo({ mogomogoKey: "alice" })).rejects.toBeInstanceOf(
			MogomogoNotFoundError,
		);
	});

	test("stops a tapper which may not keep tapping any more", async ({ expect }) => {
		const { mogomogo, closed } = setup();
		const fromBrowser = {
			sessionDescription: { sdp: "offer-sdp" },
			tracks: [{ trackName: "audio", mid: "0" }],
		};
		await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });
		const tapper = await mogomogo.tapMogomogo({ mogomogoKey: "alice" });
		const id = tapper.session.mogomogoSessionId;
		const asked: unknown[] = [];

		expect(
			await mogomogo.keepTappingAlive({
				mogomogoSessionId: id,
				canKeepTapping: (mutterer) => {
					asked.push(mutterer.mogomogoKey);
					return true;
				},
			}),
		).toMatchObject({ isMuttererActive: true, tappersCount: 1 });

		// e.g. alice has blocked the user
		expect(
			await mogomogo.keepTappingAlive({ mogomogoSessionId: id, canKeepTapping: () => false }),
		).toEqual({ isMuttererActive: false, tappersCount: 0 });
		expect(asked).toEqual(["alice"]);
		expect(closed.at(-1)).toMatchObject({ kind: "receive", mids: ["0"] });
		expect((await mogomogo.getMogomogo({ mogomogoKey: "alice" })).tappersCount).toBe(0);
		await expect(mogomogo.keepTappingAlive({ mogomogoSessionId: id })).rejects.toBeInstanceOf(
			MogomogoSessionNotFoundError,
		);
	});

	test("reads the mutterer session once on a keep-alive of a tapper", async ({ expect }) => {
		const { mogomogo, storage } = setup();
		const mutterer = await startMuttering(mogomogo);
		const tapper = await mogomogo.startTapping({
			muttererMogomogoSessionId: mutterer.session.mogomogoSessionId,
		});
		const load = storage.loadMuttererSession.bind(storage);
		let loads = 0;
		storage.loadMuttererSession = async (id) => {
			loads++;
			return load(id);
		};

		await mogomogo.keepTappingAlive({
			mogomogoSessionId: tapper.session.mogomogoSessionId,
			canKeepTapping: () => true,
		});
		expect(loads).toBe(1);
	});

	test("closes the tracks of tappers which stopped keeping alive on clean-up", async ({
		expect,
	}) => {
		const { mogomogo, closed, advance } = setup();
		const mutterer = await startMuttering(mogomogo);
		const id = mutterer.session.mogomogoSessionId;
		await mogomogo.startTapping({ muttererMogomogoSessionId: id });

		advance(5_000);
		await mogomogo.keepMutteringAlive({ mogomogoSessionId: id });
		advance(6_000);
		await mogomogo.keepMutteringAlive({ mogomogoSessionId: id });
		await mogomogo.cleanUpOutdatedSessions();

		expect(closed).toEqual([
			{ kind: "receive", sessionId: "webrtc-2", mids: ["0"], renegotiate: false },
		]);
	});

	suite("errors", () => {
		test("wraps what the WebRTC server provider throws, telling the failed method", async ({
			expect,
		}) => {
			const { mogomogo, provider } = setup();
			const cause = new Error("503 Service Unavailable");
			provider.createSession = async () => {
				throw cause;
			};

			const error = await startMuttering(mogomogo).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(WebRtcServerProviderError);
			expect(error).toBeInstanceOf(MogomogoError);
			expect(error).toMatchObject({
				code: "WEB_RTC_SERVER_PROVIDER_ERROR",
				operation: "createSession",
				cause,
			});
		});

		test("wraps what the storage provider throws, telling the failed method", async ({
			expect,
		}) => {
			const { mogomogo, storage } = setup();
			const cause = new Error("ECONNREFUSED");
			storage.saveMuttererSession = async () => {
				throw cause;
			};

			const error = await startMuttering(mogomogo).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(StorageProviderError);
			expect(error).toMatchObject({
				code: "STORAGE_PROVIDER_ERROR",
				operation: "saveMuttererSession",
				cause,
			});
		});

		test("closes the tracks it made when the session cannot be stored", async ({ expect }) => {
			const { mogomogo, storage, closed } = setup();
			storage.saveMuttererSession = async () => {
				throw new Error("ECONNREFUSED");
			};
			await expect(startMuttering(mogomogo)).rejects.toBeInstanceOf(StorageProviderError);
			expect(closed).toEqual([
				{ kind: "send", sessionId: "webrtc-1", mids: ["0"], renegotiate: false },
			]);
		});

		test("forgets a session even when the WebRTC server fails to close its tracks", async ({
			expect,
		}) => {
			const { mogomogo, provider, reported } = setup();
			const mutterer = await startMuttering(mogomogo);
			const id = mutterer.session.mogomogoSessionId;
			const tapper = await mogomogo.startTapping({ muttererMogomogoSessionId: id });
			provider.closeTrack = async () => {
				throw new Error("timeout");
			};

			await mogomogo.stopTapping({ mogomogoSessionId: tapper.session.mogomogoSessionId });
			await mogomogo.stopMuttering({ mogomogoSessionId: id });

			expect(await mogomogo.isMutteringActive({ mogomogoSessionId: id })).toBe(false);
			expect(reported).toHaveLength(2);
			expect(reported[0]).toMatchObject({ operation: "closeTrack" });
		});

		test("opens a mogomogo again even when closing the previous tracks fails", async ({
			expect,
		}) => {
			const { mogomogo, provider } = setup();
			const fromBrowser = {
				sessionDescription: { sdp: "offer-sdp" },
				tracks: [{ trackName: "audio", mid: "0" }],
			};
			await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });
			provider.closeTrack = async () => {
				throw new Error("timeout");
			};

			const second = await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });
			expect(
				await mogomogo.isMutteringActive({ mogomogoSessionId: second.session.mogomogoSessionId }),
			).toBe(true);
		});

		test("tells that a session has been replaced in its mogomogo", async ({ expect }) => {
			const { mogomogo, advance } = setup();
			const fromBrowser = {
				sessionDescription: { sdp: "offer-sdp" },
				tracks: [{ trackName: "audio", mid: "0" }],
			};
			const first = await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });
			await mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });

			const keepFirstAlive = (mogomogoKey?: string) =>
				mogomogo
					.keepMutteringAlive({ mogomogoSessionId: first.session.mogomogoSessionId, mogomogoKey })
					.catch((error: unknown) => error);
			expect(await keepFirstAlive("alice")).toMatchObject({
				code: "SESSION_NOT_FOUND",
				reason: "replaced",
			});
			// Without the key, it cannot be told
			expect(await keepFirstAlive()).toMatchObject({ reason: "notFound" });

			// Once the new one has gone too, the old one is simply not found
			advance(20_000);
			expect(await keepFirstAlive("alice")).toMatchObject({ reason: "notFound" });
		});
	});
});
