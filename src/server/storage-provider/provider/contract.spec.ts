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

		test("deletes no more outdated tapper sessions than the limit", async ({ expect }) => {
			const storage = create();
			for (const [id, seconds] of [
				["t2", 2],
				["t1", 1],
				["t3", 3],
			] as const) {
				await storage.saveTapperSession(id, {
					webRtcServerSessionId: `w-${id}`,
					muttererMogomogoSessionId: "m1",
					tracks: [{ mid: "0" }],
					createdAt: t(0),
					lastActiveAt: t(seconds),
				});
			}
			const first = await storage.deleteOutdatedTapperSessions(t(10), { limit: 2 });
			expect(first).toHaveLength(2);
			const rest = await storage.deleteOutdatedTapperSessions(t(10), { limit: 2 });
			expect(rest).toHaveLength(1);
			expect([...first, ...rest].map(({ mogomogoSessionId }) => mogomogoSessionId).sort()).toEqual([
				"t1",
				"t2",
				"t3",
			]);
		});

		const openedBy = (muttererMogomogoSessionId: string) => ({
			muttererMogomogoSessionId,
			openedAt: t(0),
			lastActiveAt: t(0),
		});

		test("touches a mogomogo only for the mutterer it is of", async ({ expect }) => {
			const storage = create();
			await storage.saveMogomogo("a", openedBy("m1"));

			expect(await storage.touchMogomogo?.("a", "m2", t(5))).toBe(false);
			expect(await storage.loadMogomogo("a")).toEqual(openedBy("m1"));
			expect(await storage.touchMogomogo?.("a", "m1", t(5))).toBe(true);
			expect(await storage.loadMogomogo("a")).toEqual({ ...openedBy("m1"), lastActiveAt: t(5) });
			expect(await storage.listActiveMogomogos({ activeSince: t(3), limit: 10 })).toEqual(["a"]);

			expect(await storage.touchMogomogo?.("b", "m1", t(5))).toBe(false);
			expect(await storage.loadMogomogo("b")).toBeNull();
			expect(await storage.listActiveMogomogos({ activeSince: t(0), limit: 10 })).toEqual(["a"]);
		});

		test("deletes a mogomogo only for the mutterer it is of, once", async ({ expect }) => {
			const storage = create();
			await storage.saveMogomogo("a", openedBy("m1"));

			expect(await storage.deleteMogomogoOfMutterer?.("a", "m2")).toBe(false);
			expect(await storage.loadMogomogo("a")).not.toBeNull();
			expect(
				await Promise.all([
					storage.deleteMogomogoOfMutterer?.("a", "m1"),
					storage.deleteMogomogoOfMutterer?.("a", "m1"),
				]),
			).toEqual([true, false]);
			expect(await storage.loadMogomogo("a")).toBeNull();
			expect(await storage.touchMogomogo?.("a", "m1", t(5))).toBe(false);
			expect(await storage.listActiveMogomogos({ activeSince: t(0), limit: 10 })).toEqual([]);
			expect(await storage.listOutdatedMogomogos(t(10))).toEqual([]);

			// Saved again, it is there again
			await storage.saveMogomogo("a", openedBy("m1"));
			expect(await storage.loadMogomogo("a")).toEqual(openedBy("m1"));
			expect(await storage.listActiveMogomogos({ activeSince: t(0), limit: 10 })).toEqual(["a"]);
		});

		if (name === "RedisStorageProvider") {
			test("keeps a touched mogomogo beyond the TTL of its keys", async ({ expect }) => {
				let now = 0;
				const storage = new RedisStorageProvider({
					redis: createFakeRedis({ now: () => now }),
					keyTtl: 1_000,
				});
				await storage.saveMogomogo("a", openedBy("m1"));
				for (const at of [800, 1_600]) {
					now = at;
					await storage.touchMogomogo("a", "m1", t(5));
				}
				now = 2_400;
				expect((await storage.loadMogomogo("a"))?.lastActiveAt).toEqual(t(5));
			});

			test("takes a lock only once until it expires", async ({ expect }) => {
				const storage = create();
				expect(await storage.tryLock?.("job", 1_000)).toBe(true);
				expect(await storage.tryLock?.("job", 1_000)).toBe(false);
				expect(await storage.tryLock?.("another", 1_000)).toBe(true);
			});
		}
	});
}
