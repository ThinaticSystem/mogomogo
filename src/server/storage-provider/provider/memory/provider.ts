import type { ReadonlyRecursive } from "../../../../util/type.ts";
import type {
	MogomogoSessionId,
	MuttererSession,
	Room,
	RoomKey,
	StorageProvider,
	TapperSession,
} from "../../interface.ts";

const cloneMutterer = (session: ReadonlyRecursive<MuttererSession>): MuttererSession => ({
	webRtcServerSessionId: session.webRtcServerSessionId,
	tracks: session.tracks.map(({ trackName, mid }) => ({ trackName, mid })),
	roomKey: session.roomKey,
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

const cloneRoom = (room: ReadonlyRecursive<Room>): Room => ({
	muttererMogomogoSessionId: room.muttererMogomogoSessionId,
	openedAt: new Date(room.openedAt.getTime()),
	lastActiveAt: new Date(room.lastActiveAt.getTime()),
});

/**
 * {@link StorageProvider} keeping sessions in the process memory
 *
 * Suitable for tests and single-process deployments. Sessions are lost on restart.
 */
export class MemoryStorageProvider implements StorageProvider {
	readonly #mutterers = new Map<MogomogoSessionId, MuttererSession>();
	readonly #tappers = new Map<MogomogoSessionId, TapperSession>();
	readonly #rooms = new Map<RoomKey, Room>();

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

	async deleteOutdatedTapperSessions(olderThan: Date): Promise<void> {
		for (const [id, { lastActiveAt }] of this.#tappers) {
			if (lastActiveAt.getTime() < olderThan.getTime()) this.#tappers.delete(id);
		}
	}

	async saveRoom(roomKey: RoomKey, room: ReadonlyRecursive<Room>): Promise<void> {
		this.#rooms.set(roomKey, cloneRoom(room));
	}

	async loadRoom(roomKey: RoomKey): Promise<null | Room> {
		const room = this.#rooms.get(roomKey);
		return room ? cloneRoom(room) : null;
	}

	async deleteRoom(roomKey: RoomKey): Promise<void> {
		this.#rooms.delete(roomKey);
	}

	async listActiveRooms({
		activeSince,
		limit,
	}: {
		activeSince: Date;
		limit: number;
	}): Promise<RoomKey[]> {
		return [...this.#rooms]
			.filter(([, { lastActiveAt }]) => lastActiveAt.getTime() >= activeSince.getTime())
			.sort(([, a], [, b]) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime())
			.slice(0, limit)
			.map(([roomKey]) => roomKey);
	}

	async listOutdatedRooms(olderThan: Date): Promise<RoomKey[]> {
		return [...this.#rooms]
			.filter(([, { lastActiveAt }]) => lastActiveAt.getTime() < olderThan.getTime())
			.map(([roomKey]) => roomKey);
	}
}
