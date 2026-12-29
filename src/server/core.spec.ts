import type { StorageProvider } from "./storage-provider/interface.ts";
import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";
import type { TestContext } from "vitest";

import { suite, test } from "vitest";

import { MogomogoError } from "../error.ts";
import { createFakeRedis } from "../util/test/fake-redis.ts";
import { createInterleaved } from "../util/test/interleave.ts";
import { Mogomogo } from "./core.ts";
import { MogomogoNotFoundError, MogomogoSessionNotFoundError } from "./error.ts";
import { StorageProviderError } from "./storage-provider/interface.ts";
import { MemoryStorageProvider } from "./storage-provider/provider/memory/provider.ts";
import { RedisStorageProvider } from "./storage-provider/provider/redis/provider.ts";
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

const setup = (storage: StorageProvider = new MemoryStorageProvider()) => {
	let now = new Date("2026-01-01T00:00:00Z");
	const { provider, closed } = createFakeWebRtcServerProvider();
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

const fromBrowser = {
	sessionDescription: { sdp: "offer-sdp" },
	tracks: [{ trackName: "audio", mid: "0" }],
};

const open = (mogomogo: Mogomogo) => mogomogo.openMogomogo({ mogomogoKey: "alice", fromBrowser });

const interleavedMemory = (omit: readonly (keyof StorageProvider)[] = []) => {
	const { proxy, ...interleaving } = createInterleaved<StorageProvider>(
		new MemoryStorageProvider(),
		{ omit },
	);
	return { storage: proxy, ...interleaving };
};

const interleavedRedis = () => {
	const { proxy, ...interleaving } = createInterleaved(createFakeRedis());
	return { storage: new RedisStorageProvider({ redis: proxy }), ...interleaving };
};

/** A storage written before the optional methods which write only the record of one mutterer */
const withoutConditionalWrites = () =>
	interleavedMemory(["touchMogomogo", "deleteMogomogoOfMutterer"]);

/**
 * Do {@link victim} once for every point between two of its calls to the storage at which {@link intruder} can
 * come in, from the one after {@link from} calls, and {@link check} what is left each time
 */
const atEveryPoint = async (
	create: () => ReturnType<typeof interleavedMemory>,
	from: number,
	scenario: (context: ReturnType<typeof setup>) => Promise<{
		victim: () => Promise<unknown>;
		intruder: () => Promise<unknown>;
		check: (point: number) => Promise<void>;
	}>,
) => {
	let point = from;
	for (; ; point++) {
		const { storage, arm, disarm } = create();
		const { victim, intruder, check } = await scenario(setup(storage));
		arm(point, intruder);
		// Being told that the session has gone is a fine answer to the one intruded upon
		await victim().catch((error: unknown) => {
			if (!(error instanceof MogomogoSessionNotFoundError)) throw error;
		});
		if (disarm()) break;
		await check(point);
	}
	return point - from;
};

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

	test("closes the tracks of no more tappers than the limit on one clean-up", async ({
		expect,
	}) => {
		const { mogomogo, closed, advance } = setup();
		const id = (await startMuttering(mogomogo)).session.mogomogoSessionId;
		for (let i = 0; i < 3; i++) await mogomogo.startTapping({ muttererMogomogoSessionId: id });
		advance(11_000);

		await mogomogo.cleanUpOutdatedSessions({ limit: 2 });
		expect(closed).toHaveLength(2);
		await mogomogo.cleanUpOutdatedSessions({ limit: 2 });
		expect(closed).toHaveLength(3);
	});

	test("works with a storage without the optional methods", async ({ expect }) => {
		const { mogomogo } = setup(withoutConditionalWrites().storage);
		const first = (await open(mogomogo)).session.mogomogoSessionId;
		const second = (await open(mogomogo)).session.mogomogoSessionId;
		const keepAlive = (mogomogoSessionId: string) =>
			mogomogo.keepMutteringAlive({ mogomogoSessionId, mogomogoKey: "alice" });

		await expect(keepAlive(first)).rejects.toMatchObject({ reason: "replaced" });
		expect(await keepAlive(second)).toEqual({ tappersCount: 0 });
		expect(await mogomogo.closeMogomogo({ mogomogoKey: "alice" })).toEqual({ wasOpen: true });
		expect(await mogomogo.listOpenMogomogos()).toEqual([]);
	});

	suite("opening a mogomogo which someone mutters in", () => {
		test("leaves the previous mutterer muttering when the new one fails to start", async ({
			expect,
		}) => {
			const { mogomogo, provider, closed } = setup();
			const first = (await open(mogomogo)).session.mogomogoSessionId;
			provider.createTrack = async () => {
				throw new Error("503 Service Unavailable");
			};

			await expect(open(mogomogo)).rejects.toBeInstanceOf(WebRtcServerProviderError);
			expect(closed).toEqual([]);
			expect(
				await mogomogo.keepMutteringAlive({
					mogomogoSessionId: first,
					mogomogoKey: "alice",
				}),
			).toEqual({ tappersCount: 0 });
		});

		test("undoes the new mutterer when the previous one cannot be read", async ({ expect }) => {
			const { mogomogo, storage, closed } = setup();
			const first = (await open(mogomogo)).session.mogomogoSessionId;
			const load = storage.loadMogomogo;
			storage.loadMogomogo = async () => {
				throw new Error("ECONNREFUSED");
			};

			await expect(open(mogomogo)).rejects.toBeInstanceOf(StorageProviderError);
			storage.loadMogomogo = load;
			expect(closed).toEqual([
				{ kind: "send", sessionId: "webrtc-2", mids: ["0"], renegotiate: false },
			]);
			expect(await mogomogo.isMutteringActive({ mogomogoSessionId: first })).toBe(true);
		});

		test("leaves the previous record to the clean-up when the new one cannot be stored", async ({
			expect,
		}) => {
			const { mogomogo, storage, closed, advance } = setup();
			await open(mogomogo);
			storage.saveMogomogo = async () => {
				throw new Error("ECONNREFUSED");
			};

			await expect(open(mogomogo)).rejects.toBeInstanceOf(StorageProviderError);
			expect(closed.map(({ sessionId }) => sessionId)).toEqual(["webrtc-1", "webrtc-2"]);
			advance(11_000);
			// So that the application is told that it has ended
			expect(await mogomogo.cleanUpOutdatedSessions()).toEqual({
				closedMogomogoKeys: ["alice"],
			});
		});
	});

	suite("another process coming in between two calls to the storage", () => {
		const storages = [
			["MemoryStorageProvider", () => interleavedMemory()],
			["RedisStorageProvider", interleavedRedis],
		] as const;

		test.for([
			...storages,
			["a storage without the optional methods", withoutConditionalWrites],
		] as const)(
			"%s: a keep-alive does not bring back what has just been stopped",
			async ([, create], { expect }) => {
				const points = await atEveryPoint(create, 0, async ({ mogomogo, storage }) => {
					const id = (await open(mogomogo)).session.mogomogoSessionId;
					return {
						victim: () =>
							mogomogo.keepMutteringAlive({
								mogomogoSessionId: id,
								mogomogoKey: "alice",
							}),
						intruder: () => mogomogo.stopMuttering({ mogomogoSessionId: id }),
						check: async (point) => {
							expect(await storage.loadMogomogo("alice"), `${point}`).toBeNull();
							expect(await storage.loadMuttererSession(id), `${point}`).toBeNull();
							expect(await mogomogo.listOpenMogomogos(), `${point}`).toEqual([]);
						},
					};
				});
				expect(points).toBeGreaterThan(2);
			},
		);

		/** The mogomogo opened by the intruder stays open whatever the victim does to the previous one */
		const keepsTheNewOne = async (
			create: () => ReturnType<typeof interleavedMemory>,
			from: number,
			victimOf: (mogomogo: Mogomogo, previousId: string) => () => Promise<unknown>,
			{ expect }: Pick<TestContext, "expect">,
		) => {
			const points = await atEveryPoint(create, from, async ({ mogomogo, storage }) => {
				const previous = (await open(mogomogo)).session.mogomogoSessionId;
				let next = "";
				return {
					victim: victimOf(mogomogo, previous),
					intruder: async () => {
						next = (await open(mogomogo)).session.mogomogoSessionId;
					},
					check: async (point) => {
						expect(
							(await storage.loadMogomogo("alice"))?.muttererMogomogoSessionId,
							`${point}`,
						).toBe(next);
						expect(await mogomogo.listOpenMogomogos(), `${point}`).toEqual(["alice"]);
					},
				};
			});
			expect(points).toBeGreaterThan(1);
		};

		test.for(storages)(
			"%s: a keep-alive of the previous mutterer does not overwrite the new one",
			async ([, create], context) => {
				await keepsTheNewOne(
					create,
					0,
					(mogomogo, mogomogoSessionId) => () =>
						mogomogo.keepMutteringAlive({ mogomogoSessionId, mogomogoKey: "alice" }),
					context,
				);
			},
		);

		test.for(storages)(
			"%s: stopping the previous mutterer does not delete the new one",
			async ([, create], context) => {
				await keepsTheNewOne(
					create,
					0,
					(mogomogo, mogomogoSessionId) => () => mogomogo.stopMuttering({ mogomogoSessionId }),
					context,
				);
			},
		);

		test.for(storages)(
			"%s: closing the mogomogo does not delete one opened after it was read",
			async ([, create], context) => {
				// From 1: one opened before the mogomogo is read is closed, being the one in it
				await keepsTheNewOne(
					create,
					1,
					(mogomogo) => () => mogomogo.closeMogomogo({ mogomogoKey: "alice" }),
					context,
				);
			},
		);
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
