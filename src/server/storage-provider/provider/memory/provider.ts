import type { ReadonlyRecursive } from "../../../../util/type.ts";
import type {
	MogomogoSessionId,
	MuttererSession,
	MogomogoRecord,
	MogomogoKey,
	StorageProvider,
	TapperSession,
} from "../../interface.ts";

const cloneMutterer = (session: ReadonlyRecursive<MuttererSession>): MuttererSession => ({
	webRtcServerSessionId: session.webRtcServerSessionId,
	tracks: session.tracks.map(({ trackName, mid }) => ({ trackName, mid })),
	mogomogoKey: session.mogomogoKey,
	createdAt: new Date(session.createdAt.getTime()),
	lastActiveAt: new Date(session.lastActiveAt.getTime()),
});
const cloneTapper = (session: ReadonlyRecursive<TapperSession>): TapperSession => ({
	webRtcServerSessionId: session.webRtcServerSessionId,
	muttererMogomogoSessionId: session.muttererMogomogoSessionId,
	tracks: session.tracks.map(({ mid }) => ({ mid })),
	createdAt: new Date(session.createdAt.getTime()),
	lastActiveAt: new Date(session.lastActiveAt.getTime()),
});

const cloneMogomogo = (record: ReadonlyRecursive<MogomogoRecord>): MogomogoRecord => ({
	muttererMogomogoSessionId: record.muttererMogomogoSessionId,
	openedAt: new Date(record.openedAt.getTime()),
	lastActiveAt: new Date(record.lastActiveAt.getTime()),
});

/**
 * {@link StorageProvider} keeping sessions in the process memory
 *
 * Suitable for tests and single-process deployments. Sessions are lost on restart.
 */
export class MemoryStorageProvider implements StorageProvider {
	readonly #mutterers = new Map<MogomogoSessionId, MuttererSession>();
	readonly #tappers = new Map<MogomogoSessionId, TapperSession>();
	readonly #mogomogos = new Map<MogomogoKey, MogomogoRecord>();

	async saveMuttererSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<MuttererSession>,
	): Promise<void> {
		this.#mutterers.set(mogomogoSessionId, cloneMutterer(session));
	}

	async loadMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<null | MuttererSession> {
		const session = this.#mutterers.get(mogomogoSessionId);
		return session ? cloneMutterer(session) : null;
	}

	async touchMuttererSession(
		mogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<void> {
		const session = this.#mutterers.get(mogomogoSessionId);
		if (session) session.lastActiveAt = new Date(lastActiveAt.getTime());
	}

	async deleteMuttererSession(mogomogoSessionId: MogomogoSessionId): Promise<void> {
		this.#mutterers.delete(mogomogoSessionId);
	}

	async deleteOutdatedMuttererSessions(olderThan: Date): Promise<void> {
		for (const [id, { lastActiveAt }] of this.#mutterers) {
			if (lastActiveAt.getTime() < olderThan.getTime()) this.#mutterers.delete(id);
		}
	}

	async saveTapperSession(
		mogomogoSessionId: MogomogoSessionId,
		session: ReadonlyRecursive<TapperSession>,
	): Promise<void> {
		this.#tappers.set(mogomogoSessionId, cloneTapper(session));
	}

	async loadTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<null | TapperSession> {
		const session = this.#tappers.get(mogomogoSessionId);
		return session ? cloneTapper(session) : null;
	}

	async touchTapperSession(
		mogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<void> {
		const session = this.#tappers.get(mogomogoSessionId);
		if (session) session.lastActiveAt = new Date(lastActiveAt.getTime());
	}

	async deleteTapperSession(mogomogoSessionId: MogomogoSessionId): Promise<void> {
		this.#tappers.delete(mogomogoSessionId);
	}

	async countTapperSessions(
		muttererMogomogoSessionId: MogomogoSessionId,
		{ activeSince }: { activeSince: Date },
	): Promise<number> {
		let count = 0;
		for (const session of this.#tappers.values()) {
			if (
				session.muttererMogomogoSessionId === muttererMogomogoSessionId &&
				session.lastActiveAt.getTime() >= activeSince.getTime()
			) {
				count++;
			}
		}
		return count;
	}

	async deleteOutdatedTapperSessions(
		olderThan: Date,
		{ limit }: { limit?: number | undefined } = {},
	): Promise<{ mogomogoSessionId: MogomogoSessionId; session: TapperSession }[]> {
		const outdated = [...this.#tappers]
			.filter(([, { lastActiveAt }]) => lastActiveAt.getTime() < olderThan.getTime())
			.sort(([, a], [, b]) => a.lastActiveAt.getTime() - b.lastActiveAt.getTime())
			.slice(0, limit);
		return outdated.map(([mogomogoSessionId, session]) => {
			this.#tappers.delete(mogomogoSessionId);
			return { mogomogoSessionId, session: cloneTapper(session) };
		});
	}

	async saveMogomogo(
		mogomogoKey: MogomogoKey,
		record: ReadonlyRecursive<MogomogoRecord>,
	): Promise<void> {
		this.#mogomogos.set(mogomogoKey, cloneMogomogo(record));
	}

	async loadMogomogo(mogomogoKey: MogomogoKey): Promise<null | MogomogoRecord> {
		const record = this.#mogomogos.get(mogomogoKey);
		return record ? cloneMogomogo(record) : null;
	}

	async touchMogomogo(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
		lastActiveAt: Date,
	): Promise<boolean> {
		const record = this.#mogomogos.get(mogomogoKey);
		if (record?.muttererMogomogoSessionId !== muttererMogomogoSessionId) return false;
		record.lastActiveAt = new Date(lastActiveAt.getTime());
		return true;
	}

	async deleteMogomogo(mogomogoKey: MogomogoKey): Promise<void> {
		this.#mogomogos.delete(mogomogoKey);
	}

	async deleteMogomogoOfMutterer(
		mogomogoKey: MogomogoKey,
		muttererMogomogoSessionId: MogomogoSessionId,
	): Promise<boolean> {
		const record = this.#mogomogos.get(mogomogoKey);
		if (record?.muttererMogomogoSessionId !== muttererMogomogoSessionId) return false;
		return this.#mogomogos.delete(mogomogoKey);
	}

	async listActiveMogomogos({
		activeSince,
		limit,
	}: {
		activeSince: Date;
		limit: number;
	}): Promise<MogomogoKey[]> {
		return [...this.#mogomogos]
			.filter(([, { lastActiveAt }]) => lastActiveAt.getTime() >= activeSince.getTime())
			.sort(([, a], [, b]) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime())
			.slice(0, limit)
			.map(([mogomogoKey]) => mogomogoKey);
	}

	async listOutdatedMogomogos(olderThan: Date): Promise<MogomogoKey[]> {
		return [...this.#mogomogos]
			.filter(([, { lastActiveAt }]) => lastActiveAt.getTime() < olderThan.getTime())
			.map(([mogomogoKey]) => mogomogoKey);
	}
}
