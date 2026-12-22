import type { ReadonlyRecursive } from "../../../../util/type.ts";
import type {
	MogomogoSessionId,
	MuttererSession,
	Room,
	RoomKey,
	StorageProvider,
	TapperSession,
} from "../../interface.ts";

/**
 * The Redis commands used by {@link RedisStorageProvider}
 *
 * A client of [ioredis](https://github.com/redis/ioredis) can be passed as is.
 * Wrap other clients to match these signatures.
 */
export interface RedisClient {
	get(key: string): Promise<string | null>;
	set(key: string, value: string, expiryMode: "PX", milliseconds: number): Promise<unknown>;
	set(
		key: string,
		value: string,
		expiryMode: "PX",
		milliseconds: number,
		condition: "NX",
	): Promise<"OK" | null>;
	del(...keys: string[]): Promise<number>;
	pexpire(key: string, milliseconds: number): Promise<number>;
	zadd(key: string, score: number, member: string): Promise<unknown>;
	zrem(key: string, ...members: string[]): Promise<number>;
	zcount(key: string, min: number | string, max: number | string): Promise<number>;
	zremrangebyscore(key: string, min: number | string, max: number | string): Promise<number>;
	zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>;
	zrevrangebyscore(
		key: string,
		max: number | string,
		min: number | string,
		limit: "LIMIT",
		offset: number,
		count: number,
	): Promise<string[]>;
}

export interface RedisStorageProviderOptions {
	redis: RedisClient;
	/**
	 * Prefix of the keys
	 * @default "mogomogo"
	 */
	keyPrefix?: string | undefined;
	/**
	 * Milliseconds after which keys are removed by Redis even if they are not cleaned up.
	 * Whether a session is active is decided by its `lastActiveAt`, not by this.
	 * @default 86_400_000 (a day)
	 */
	keyTtl?: number | undefined;
}

type Serialized<T> = {
	[K in keyof T]: T[K] extends Date ? number : T[K];
};

/**
 * {@link StorageProvider} keeping sessions in Redis
 *
 * Can be shared by multiple processes. Tapper sessions are linked to nobody.
 */
export class RedisStorageProvider implements StorageProvider {
	readonly #redis: RedisClient;
	readonly #keyPrefix: string;
	readonly #keyTtl: number;

	constructor({ redis, keyPrefix = "mogomogo", keyTtl = 86_400_000 }: RedisStorageProviderOptions) {
		this.#redis = redis;
		this.#keyPrefix = keyPrefix;
		this.#keyTtl = keyTtl;
	}

	#key(...parts: string[]) {
		return [this.#keyPrefix, ...parts].join(":");
	}

	async #getJson<T>(key: string): Promise<T | null> {
		const raw = await this.#redis.get(key);
		return raw === null ? null : (JSON.parse(raw) as T);
	}

	async #setJson(key: string, value: unknown) {
		await this.#redis.set(key, JSON.stringify(value), "PX", this.#keyTtl);
	}

	// #region Mutterer

	async saveMuttererSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<MuttererSession>,
	): Promise<void> {
		await this.#setJson(this.#key("mutterer", mogomogoSessionId), {
			webRtcServerSessionId: session.webRtcServerSessionId,
			tracks: session.tracks.map(({ trackName, mid }) => ({ trackName, mid })),
			roomKey: session.roomKey,
			createdAt: session.createdAt.getTime(),
			lastActiveAt: session.lastActiveAt.getTime(),
		} satisfies Serialized<MuttererSession>);
	}

	async loadMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<null | MuttererSession> {
		const raw = await this.#getJson<Serialized<MuttererSession>>(
			this.#key("mutterer", mogomogoSessionId),
		);
		return raw === null
			? null
			: { ...raw, createdAt: new Date(raw.createdAt), lastActiveAt: new Date(raw.lastActiveAt) };
	}

	async touchMuttererSession(
		mogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<void> {
		const session = await this.loadMuttererSession(mogomogoSessionId);
		if (session) await this.saveMuttererSession(mogomogoSessionId, { ...session, lastActiveAt });
	}

	async deleteMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<void> {
		await this.#redis.del(
			this.#key("mutterer", mogomogoSessionId),
			this.#key("tappersOf", mogomogoSessionId),
		);
	}

	async deleteOutdatedMuttererSessions(_olderThan: Date): Promise<void> {
		// Left to the TTL of the keys. Outdated sessions are already regarded as gone by `lastActiveAt`.
	}

	// #endregion

	// #region Tapper

	async saveTapperSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<TapperSession>,
	): Promise<void> {
		const tappersOf = this.#key("tappersOf", session.muttererMogomogoSessionId);
		await Promise.all([
			this.#setJson(this.#key("tapper", mogomogoSessionId), {
				webRtcServerSessionId: session.webRtcServerSessionId,
				muttererMogomogoSessionId: session.muttererMogomogoSessionId,
				tracks: session.tracks.map(({ mid }) => ({ mid })),
				createdAt: session.createdAt.getTime(),
				lastActiveAt: session.lastActiveAt.getTime(),
			} satisfies Serialized<TapperSession>),
			this.#redis
				.zadd(tappersOf, session.lastActiveAt.getTime(), mogomogoSessionId)
				.then(() => this.#redis.pexpire(tappersOf, this.#keyTtl)),
		]);
	}

	async loadTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<null | TapperSession> {
		const raw = await this.#getJson<Serialized<TapperSession>>(
			this.#key("tapper", mogomogoSessionId),
		);
		return raw === null
			? null
			: { ...raw, createdAt: new Date(raw.createdAt), lastActiveAt: new Date(raw.lastActiveAt) };
	}

	async touchTapperSession(
		mogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<void> {
		const session = await this.loadTapperSession(mogomogoSessionId);
		if (session) await this.saveTapperSession(mogomogoSessionId, { ...session, lastActiveAt });
	}

	async deleteTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<void> {
		const session = await this.loadTapperSession(mogomogoSessionId);
		await Promise.all([
			this.#redis.del(this.#key("tapper", mogomogoSessionId)),
			session &&
				this.#redis.zrem(
					this.#key("tappersOf", session.muttererMogomogoSessionId),
					mogomogoSessionId,
				),
		]);
	}

	async countTapperSessions(
		muttererMogomogoSessionId: MogomogoSessionId,
		{ activeSince }: { activeSince: Date },
	): Promise<number> {
		const key = this.#key("tappersOf", muttererMogomogoSessionId);
		// Forget outdated tappers on the way
		await this.#redis.zremrangebyscore(key, "-inf", `(${activeSince.getTime()}`);
		return this.#redis.zcount(key, activeSince.getTime(), "+inf");
	}

	async deleteOutdatedTapperSessions(_olderThan: Date): Promise<void> {
		// Left to the TTL of the keys and `countTapperSessions()`
	}

	// #endregion

	// #region Room

	async saveRoom(roomKey: RoomKey, room: ReadonlyRecursive<Room>): Promise<void> {
		await Promise.all([
			this.#setJson(this.#key("room", roomKey), {
				muttererMogomogoSessionId: room.muttererMogomogoSessionId,
				openedAt: room.openedAt.getTime(),
				lastActiveAt: room.lastActiveAt.getTime(),
			} satisfies Serialized<Room>),
			this.#redis.zadd(this.#key("rooms"), room.lastActiveAt.getTime(), roomKey),
		]);
	}

	async loadRoom(roomKey: RoomKey): Promise<null | Room> {
		const raw = await this.#getJson<Serialized<Room>>(this.#key("room", roomKey));
		return raw === null
			? null
			: { ...raw, openedAt: new Date(raw.openedAt), lastActiveAt: new Date(raw.lastActiveAt) };
	}

	async deleteRoom(roomKey: RoomKey): Promise<void> {
		await Promise.all([
			this.#redis.del(this.#key("room", roomKey)),
			this.#redis.zrem(this.#key("rooms"), roomKey),
		]);
	}

	async listActiveRooms({
		activeSince,
		limit,
	}: {
		activeSince: Date;
		limit: number;
	}): Promise<RoomKey[]> {
		return this.#redis.zrevrangebyscore(
			this.#key("rooms"),
			"+inf",
			activeSince.getTime(),
			"LIMIT",
			0,
			limit,
		);
	}

	async listOutdatedRooms(olderThan: Date): Promise<RoomKey[]> {
		return this.#redis.zrangebyscore(this.#key("rooms"), "-inf", `(${olderThan.getTime()}`);
	}

	// #endregion

	async tryLock(name: string, ttl: number): Promise<boolean> {
		return (await this.#redis.set(this.#key("lock", name), "1", "PX", ttl, "NX")) !== null;
	}
}
