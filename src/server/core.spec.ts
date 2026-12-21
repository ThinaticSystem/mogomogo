import type { WebRtcServerProvider } from "./web-rtc-server-provider/interface.ts";

import { suite, test } from "vitest";

import { Mogomogo } from "./core.ts";
import { MogomogoSessionNotFoundError } from "./error.ts";
import { MemoryStorageProvider } from "./storage-provider/provider/memory/provider.ts";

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
	const mogomogo = new Mogomogo({
		webRtcServerProvider: provider,
		storageProvider: new MemoryStorageProvider(),
		config: { sessionTimeout: 10_000, now: () => now },
	});
	const advance = (ms: number) => {
		now = new Date(now.getTime() + ms);
	};
	return { mogomogo, closed, advance };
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

		await mogomogo.stopTapping({ mogomogoSessionId: tapperA.session.mogomogoSessionId });
		expect(await mogomogo.countTappers({ muttererMogomogoSessionId: id })).toBe(1);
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
});
