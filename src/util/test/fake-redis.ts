import type { RedisClient } from "../../server/storage-provider/provider/redis/provider.ts";

const parseScore = (value: number | string, side: "min" | "max") => {
	if (typeof value === "number") return { score: value, exclusive: false };
	if (value === "-inf") return { score: -Infinity, exclusive: false };
	if (value === "+inf") return { score: Infinity, exclusive: false };
	if (value.startsWith("(")) return { score: Number(value.slice(1)), exclusive: true };
	void side;
	return { score: Number(value), exclusive: false };
};

/** Just enough of Redis for {@link RedisClient}, in memory */
export const createFakeRedis = ({ now = () => Date.now() }: { now?: () => number } = {}) => {
	const strings = new Map<string, string>();
	const sortedSets = new Map<string, Map<string, number>>();
	const expiresAt = new Map<string, number>();

	const expire = (key: string) => {
		const at = expiresAt.get(key);
		if (at !== undefined && at <= now()) {
			strings.delete(key);
			sortedSets.delete(key);
			expiresAt.delete(key);
		}
	};
	const inRange = (score: number, min: number | string, max: number | string) => {
		const lo = parseScore(min, "min");
		const hi = parseScore(max, "max");
		return (
			(lo.exclusive ? score > lo.score : score >= lo.score) &&
			(hi.exclusive ? score < hi.score : score <= hi.score)
		);
	};
	const members = (key: string) => {
		expire(key);
		return [...(sortedSets.get(key) ?? new Map<string, number>())].sort(([, a], [, b]) => a - b);
	};

	const client: RedisClient = {
		get: async (key) => {
			expire(key);
			return strings.get(key) ?? null;
		},
		set: async (key: string, value: string, _px: "PX", ms: number, condition?: "NX") => {
			expire(key);
			if (condition === "NX" && strings.has(key)) return null;
			strings.set(key, value);
			expiresAt.set(key, now() + ms);
			return "OK";
		},
		del: async (...keys) => {
			let count = 0;
			for (const key of keys) {
				if (strings.delete(key) || sortedSets.delete(key)) count++;
				expiresAt.delete(key);
			}
			return count;
		},
		pexpire: async (key, ms) => {
			expiresAt.set(key, now() + ms);
			return 1;
		},
		zadd: async (key, score, member) => {
			expire(key);
			const set = sortedSets.get(key) ?? new Map<string, number>();
			set.set(member, score);
			sortedSets.set(key, set);
			return 1;
		},
		zrem: async (key, ...removed) => {
			const set = sortedSets.get(key);
			return removed.filter((member) => set?.delete(member)).length;
		},
		zcount: async (key, min, max) => members(key).filter(([, s]) => inRange(s, min, max)).length,
		zremrangebyscore: async (key, min, max) => {
			const set = sortedSets.get(key);
			let count = 0;
			for (const [member, score] of members(key)) {
				if (inRange(score, min, max)) {
					set?.delete(member);
					count++;
				}
			}
			return count;
		},
		zrangebyscore: async (key, min, max) =>
			members(key)
				.filter(([, s]) => inRange(s, min, max))
				.map(([member]) => member),
		zrevrangebyscore: async (key, max, min, _limit, offset, count) =>
			members(key)
				.filter(([, s]) => inRange(s, min, max))
				.reverse()
				.slice(offset, offset + count)
				.map(([member]) => member),
	};
	return client;
};
