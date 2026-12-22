export class MogomogoError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MogomogoError";
	}
}

/** The session does not exist, has been stopped, or has timed out */
export class MogomogoSessionNotFoundError extends MogomogoError {
	readonly mogomogoSessionId: string;

	constructor(mogomogoSessionId: string, options?: ErrorOptions) {
		super(`Mogomogo session not found: ${mogomogoSessionId}`, options);
		this.name = "MogomogoSessionNotFoundError";
		this.mogomogoSessionId = mogomogoSessionId;
	}
}

/** No mutterer is muttering in the room */
export class MogomogoRoomNotFoundError extends MogomogoError {
	readonly roomKey: string;

	constructor(roomKey: string, options?: ErrorOptions) {
		super(`Mogomogo room not found: ${roomKey}`, options);
		this.name = "MogomogoRoomNotFoundError";
		this.roomKey = roomKey;
	}
}
