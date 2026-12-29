import type { ReadonlyRecursive } from "../../../../util/type.ts";
import type {
	MogomogoSessionId,
	MuttererSession,
	MogomogoRecord,
	MogomogoKey,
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
 *
 * Another process can come in between two commands, so what is stopped or touched is marked in a key of its own
 * instead of being decided by a read before the write: no transaction or script is needed of {@link RedisClient}.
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
			mogomogoKey: session.mogomogoKey,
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
		if (!session) return;
		await this.saveMuttererSession(mogomogoSessionId, { ...session, lastActiveAt });
		// Deleted while being saved: do not bring it back
		if ((await this.#redis.get(this.#key("deletedMutterer", mogomogoSessionId))) !== null)
			await this.#redis.del(this.#key("mutterer", mogomogoSessionId));
	}

	async deleteMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<void> {
		// Marked before being deleted, so that a touch saving it again meanwhile can tell
		await this.#setJson(this.#key("deletedMutterer", mogomogoSessionId), 1);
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
			// Every tapper, to find the outdated ones on clean-up
			this.#redis.zadd(this.#key("tappers"), session.lastActiveAt.getTime(), mogomogoSessionId),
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
			this.#redis.zrem(this.#key("tappers"), mogomogoSessionId),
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

	async deleteOutdatedTapperSessions(
		olderThan: Date,
		{ limit }: { limit?: number | undefined } = {},
	): Promise<{ mogomogoSessionId: MogomogoSessionId; session: TapperSession }[]> {
		const key = this.#key("tappers");
		const outdated = await this.#redis.zrangebyscore(key, "-inf", `(${olderThan.getTime()}`);
		const ids = outdated.slice(0, limit);
		const deleted: { mogomogoSessionId: MogomogoSessionId; session: TapperSession }[] = [];
		for (const mogomogoSessionId of ids) {
			const session = await this.loadTapperSession(mogomogoSessionId);
			await this.deleteTapperSession(mogomogoSessionId);
			// Gone by the TTL of the key already, or touched meanwhile
			if (session && session.lastActiveAt.getTime() < olderThan.getTime())
				deleted.push({ mogomogoSessionId, session });
		}
		return deleted;
	}

	// #endregion

	// #region Mogomogo

	/** The keys marking what has happened to the record of one mutterer in one mogomogo */
	#marksOf(mogomogoKey: MogomogoKey, muttererMogomogoSessionId: MogomogoSessionId) {
		return {
			deleted: this.#key("deletedMogomogo", muttererMogomogoSessionId, mogomogoKey),
			lastActiveAt: this.#key("touchedMogomogo", muttererMogomogoSessionId, mogomogoKey),
		};
	}

	async saveMogomogo(
		mogomogoKey: MogomogoKey,
		record: ReadonlyRecursive<MogomogoRecord>,
	): Promise<void> {
		const marks = this.#marksOf(mogomogoKey, record.muttererMogomogoSessionId);
		await this.#redis.del(marks.deleted, marks.lastActiveAt);
		// Before the index, which `#reindexMogomogo()` relies on
		await this.#setJson(this.#key("mogomogo", mogomogoKey), {
			muttererMogomogoSessionId: record.muttererMogomogoSessionId,
			openedAt: record.openedAt.getTime(),
			lastActiveAt: record.lastActiveAt.getTime(),
		} satisfies Serialized<MogomogoRecord>);
		await this.#redis.zadd(this.#key("mogomogos"), record.lastActiveAt.getTime(), mogomogoKey);
	}

	async loadMogomogo(mogomogoKey: MogomogoKey): Promise<null | MogomogoRecord> {
		const raw = await this.#getJson<Serialized<MogomogoRecord>>(this.#key("mogomogo", mogomogoKey));
		if (raw === null) return null;
		const marks = this.#marksOf(mogomogoKey, raw.muttererMogomogoSessionId);
		const [deleted, touchedAt] = await Promise.all([
			this.#redis.get(marks.deleted),
			this.#getJson<number>(marks.lastActiveAt),
		]);
		if (deleted !== null) return null;
		return {
			...raw,
			openedAt: new Date(raw.openedAt),
			lastActiveAt: new Date(touchedAt ?? raw.lastActiveAt),
		};
	}

	/** Make the index of the mogomogos agree with the record, after writing to it what may be outdated */
	async #reindexMogomogo(mogomogoKey: MogomogoKey) {
		await this.#redis.zrem(this.#key("mogomogos"), mogomogoKey);
		const record = await this.loadMogomogo(mogomogoKey);
		if (record)
			await this.#redis.zadd(this.#key("mogomogos"), record.lastActiveAt.getTime(), mogomogoKey);
	}

	async touchMogomogo(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<boolean> {
		const isOfMutterer = async () =>
			(await this.loadMogomogo(mogomogoKey))?.muttererMogomogoSessionId ===
			muttererMogomogoSessionId;
		if (!(await isOfMutterer())) return false;

		// The record itself is not written, as another one may have been saved by now
		const marks = this.#marksOf(mogomogoKey, muttererMogomogoSessionId);
		await this.#setJson(marks.lastActiveAt, lastActiveAt.getTime());
		await this.#redis.pexpire(this.#key("mogomogo", mogomogoKey), this.#keyTtl);
		await this.#redis.zadd(this.#key("mogomogos"), lastActiveAt.getTime(), mogomogoKey);

		if (await isOfMutterer()) return true;
		await this.#reindexMogomogo(mogomogoKey);
		return false;
	}

	async deleteMogomogo(mogomogoKey: MogomogoKey): Promise<void> {
		await Promise.all([
			this.#redis.del(this.#key("mogomogo", mogomogoKey)),
			this.#redis.zrem(this.#key("mogomogos"), mogomogoKey),
		]);
	}

	async deleteMogomogoOfMutterer(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
	): Promise<boolean> {
		const record = await this.loadMogomogo(mogomogoKey);
		if (record?.muttererMogomogoSessionId !== muttererMogomogoSessionId) return false;

		// Only marked, as deleting the record could delete another one saved by now.
		// `NX` lets only one of the callers deleting it at the same time be told that it did.
		const { deleted } = this.#marksOf(mogomogoKey, muttererMogomogoSessionId);
		if ((await this.#redis.set(deleted, "1", "PX", this.#keyTtl, "NX")) === null) return false;
		await this.#reindexMogomogo(mogomogoKey);
		return true;
	}

	async listActiveMogomogos({
		activeSince,
		limit,
	}: {
		activeSince: Date;
		limit: number;
	}): Promise<MogomogoKey[]> {
		return this.#redis.zrevrangebyscore(
			this.#key("mogomogos"),
			"+inf",
			activeSince.getTime(),
			"LIMIT",
			0,
			limit,
		);
	}

	async listOutdatedMogomogos(olderThan: Date): Promise<MogomogoKey[]> {
		return this.#redis.zrangebyscore(this.#key("mogomogos"), "-inf", `(${olderThan.getTime()}`);
	}

	// #endregion

	async tryLock(name: string, ttl: number): Promise<boolean> {
		return (await this.#redis.set(this.#key("lock", name), "1", "PX", ttl, "NX")) !== null;
	}
}
