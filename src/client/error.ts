export class MogomogoClientError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MogomogoClientError";
	}
}
