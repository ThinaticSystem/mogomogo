import type { StorageProvider } from "../interface.ts";

import { suite, test } from "vitest";

import { createFakeRedis } from "../../../util/test/fake-redis.ts";
import { MemoryStorageProvider } from "./memory/provider.ts";
import { RedisStorageProvider } from "./redis/provider.ts";

const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

const providers: [string, () => StorageProvider][] = [
	["MemoryStorageProvider", () => new MemoryStorageProvider()],
	["RedisStorageProvider", () => new RedisStorageProvider({ redis: createFakeRedis() })],
];

for (const [name, create] of providers) {
	suite.concurrent(name, () => {
		test("saves, touches and deletes a mutterer session", async ({ expect }) => {
			const storage = create();
			await storage.saveMuttererSession("m1", {
				webRtcServerSessionId: "w1",
				tracks: [{ trackName: "audio", mid: "0" }],
				mogomogoKey: "mogomogo1",
				createdAt: t(0),
				lastActiveAt: t(0),
			});
			await storage.touchMuttererSession("m1", t(5));
			expect(await storage.loadMuttererSession("m1")).toEqual({
				webRtcServerSessionId: "w1",
				tracks: [{ trackName: "audio", mid: "0" }],
				mogomogoKey: "mogomogo1",
				createdAt: t(0),
				lastActiveAt: t(5),
			});
			await storage.deleteMuttererSession("m1");
			expect(await storage.loadMuttererSession("m1")).toBeNull();
		});

		test("counts tapper sessions active since the given time", async ({ expect }) => {
			const storage = create();
			for (const [id, seconds] of [
				["t1", 0],
				["t2", 10],
				["t3", 20],
			] as const) {
				await storage.saveTapperSession(id, {
					webRtcServerSessionId: `w-${id}`,
					muttererMogomogoSessionId: "m1",
					tracks: [{ mid: "0" }],
					createdAt: t(seconds),
					lastActiveAt: t(seconds),
				});
			}
			expect(await storage.countTapperSessions("m1", { activeSince: t(10) })).toBe(2);
			await storage.touchTapperSession("t1", t(30));
			await storage.deleteTapperSession("t2");
			expect(await storage.countTapperSessions("m1", { activeSince: t(10) })).toBe(2);
			expect(await storage.countTapperSessions("other", { activeSince: t(0) })).toBe(0);
		});

		test("deletes outdated tapper sessions and returns them", async ({ expect }) => {
			const storage = create();
			const tapper = (lastActiveAt: Date) => ({
				webRtcServerSessionId: "w",
				muttererMogomogoSessionId: "m1",
				tracks: [{ mid: "0" }],
				createdAt: t(0),
				lastActiveAt,
			});
			await storage.saveTapperSession("old", tapper(t(0)));
			await storage.saveTapperSession("touched", tapper(t(0)));
			await storage.saveTapperSession("stopped", tapper(t(0)));
			await storage.saveTapperSession("new", tapper(t(20)));
			await storage.touchTapperSession("touched", t(15));
			await storage.deleteTapperSession("stopped");

			expect(await storage.deleteOutdatedTapperSessions(t(10))).toEqual([
				{ mogomogoSessionId: "old", session: tapper(t(0)) },
			]);
			expect(await storage.loadTapperSession("old")).toBeNull();
			expect(await storage.loadTapperSession("touched")).not.toBeNull();
			expect(await storage.deleteOutdatedTapperSessions(t(10))).toEqual([]);
		});

		test("lists mogomogos by activity", async ({ expect }) => {
			const storage = create();
			for (const [key, seconds] of [
				["a", 0],
				["b", 20],
				["c", 10],
			] as const) {
				await storage.saveMogomogo(key, {
					muttererMogomogoSessionId: `m-${key}`,
					openedAt: t(0),
					lastActiveAt: t(seconds),
				});
			}
			expect(await storage.listActiveMogomogos({ activeSince: t(5), limit: 10 })).toEqual([
				"b",
				"c",
			]);
			expect(await storage.listActiveMogomogos({ activeSince: t(0), limit: 1 })).toEqual(["b"]);
			expect(await storage.listOutdatedMogomogos(t(10))).toEqual(["a"]);
			expect(await storage.loadMogomogo("c")).toEqual({
				muttererMogomogoSessionId: "m-c",
				openedAt: t(0),
				lastActiveAt: t(10),
			});

			await storage.deleteMogomogo("b");
			expect(await storage.loadMogomogo("b")).toBeNull();
			expect(await storage.listActiveMogomogos({ activeSince: t(0), limit: 10 })).toEqual([
				"c",
				"a",
			]);
		});

		if (name === "RedisStorageProvider") {
			test("takes a lock only once until it expires", async ({ expect }) => {
				const storage = create();
				expect(await storage.tryLock?.("job", 1_000)).toBe(true);
				expect(await storage.tryLock?.("job", 1_000)).toBe(false);
				expect(await storage.tryLock?.("another", 1_000)).toBe(true);
			});
		}
	});
}
