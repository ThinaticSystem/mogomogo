import { suite, test } from "vitest";

import { messageOf, wrapAsyncMethods } from "./wrap.ts";

suite("messageOf", () => {
	test("tells what was thrown", ({ expect }) => {
		expect(messageOf(new Error("boom"))).toBe("boom");
		expect(messageOf({ code: "NOT_MOGOMOGOING", message: "The user is not mogomogo-ing." })).toBe(
			"NOT_MOGOMOGOING: The user is not mogomogo-ing.",
		);
		expect(messageOf({ status: 503 })).toBe('{"status":503}');
		expect(messageOf("oops")).toBe("oops");
	});
});

suite("wrapAsyncMethods", () => {
	test("wraps what the methods throw and leaves the rest", async ({ expect }) => {
		const target = {
			value: 1,
			async fail(): Promise<void> {
				throw new Error(`failed with ${this.value}`);
			},
		};
		const wrapped = wrapAsyncMethods(target, ["fail"], (key, thrown) =>
			Object.assign(new Error(`${key} wrapped`), { cause: thrown }),
		);
		expect(wrapped.value).toBe(1);
		const error = await wrapped.fail().catch((error: unknown) => error);
		expect(error).toMatchObject({ message: "fail wrapped", cause: { message: "failed with 1" } });
	});
});
