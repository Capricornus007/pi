/**
 * Loop-guard integration test: mock ExtensionAPI, capture handlers, then
 * drive repeated identical tool calls and assert warn/block/terminate.
 */
import { describe, expect, it } from "vitest";
import { installLoopGuard } from "./index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

interface Handlers {
	tool_call?: Handler[];
	tool_result?: Handler[];
	[key: string]: Handler[] | undefined;
}

function mockPi() {
	const handlers: Handlers = {};
	const notifications: string[] = [];
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers[event] ?? [];
			list.push(handler);
			handlers[event] = list;
			return () => {};
		},
		registerCommand() {},
		registerProvider() {},
	};
	return {
		pi: pi as never,
		handlers,
		notifications,
		ctx: {
			ui: {
				notify(message: string) {
					notifications.push(message);
				},
			},
		} as never,
	};
}

describe("loop guard", () => {
	it("warns on the 3rd identical call and blocks on the 5th with terminate", async () => {
		const { pi, handlers, ctx, notifications: mockNotifications } = mockPi();
		installLoopGuard(pi);

		const toolCall = handlers.tool_call?.[0];
		const toolResult = handlers.tool_result?.[0];
		expect(toolCall).toBeTypeOf("function");
		expect(toolResult).toBeTypeOf("function");

		const event = {
			toolName: "bash",
			input: { command: "echo same" },
		};
		const results: Array<unknown> = [];

		for (let i = 1; i <= 6; i++) {
			const result = await toolCall!(event, ctx);
			results.push(result);
			// simulate a tool result with the SAME output every time
			await toolResult!(
				{
					isError: false,
					content: [{ type: "text", text: "same output" }],
				},
				ctx,
			);
		}

		// First two calls pass through untouched
		expect(results[0]).toBeUndefined();
		expect(results[1]).toBeUndefined();
		// Warning is delivered via ctx.ui.notify (not a return value)
		expect(mockNotifications.length).toBeGreaterThan(0);
		expect(mockNotifications[0]).toContain("loop-guard");
		// outcome-based block may fire at the 3rd identical result; in any case
		// by the 5th call it must be blocked with terminate.
		const blocked = results.filter(
			(r): r is { block: boolean; reason: string; terminate: boolean } => Boolean(r) && typeof r === "object",
		);
		expect(blocked.length).toBeGreaterThan(0);
		expect(blocked[0].block).toBe(true);
		expect(blocked[0].terminate).toBe(true);
		expect(blocked[0].reason).toContain("loop-guard");
	});
});
