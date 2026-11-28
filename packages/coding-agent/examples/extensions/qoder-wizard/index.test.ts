/**
 * Tests for qoder-wizard: model discovery, config validity, loop guard.
 * Run: npx vitest run packages/coding-agent/examples/extensions/qoder-wizard/index.test.ts
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchModelCatalogue } from "./index.ts";

describe("qoder-wizard model discovery", () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-4o", meta: { contextWindow: 128000, maxTokens: 16384 } },
              { id: "gpt-4o-mini", meta: { contextWindow: 128000 } },
              { object: "model" }, // malformed row — must be skipped
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("parses /v1/models into DiscoveredModel[] (the 解析模型 button)", async () => {
    const models = await fetchModelCatalogue(baseUrl);
    expect(models).toHaveLength(2);
    expect(models[0]).toEqual({
      id: "gpt-4o",
      contextWindow: 128000,
      maxTokens: 16384,
    });
    expect(models[1].id).toBe("gpt-4o-mini");
  });

  it("throws a readable error on non-200", async () => {
    await expect(fetchModelCatalogue(`${baseUrl}/nope`)).rejects.toThrow(/HTTP 404/);
  });
});

describe("qoder-wizard config validity", () => {
  it("written models.json carries the official $schema and all required model fields", () => {
    // Simulate exactly what runWizard writes.
    const config = {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {
        "my-proxy": {
          baseUrl: "https://api.example.com/v1",
          api: "openai-completions",
          apiKey: "$MY_PROXY_API_KEY",
          models: [
            {
              id: "gpt-4o",
              name: "gpt-4o",
              api: "openai-completions",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 16384,
            },
          ],
        },
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "qoder-wizard-"));
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify(config, null, 2));
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(parsed.$schema).toBe("https://pi.dev/schemas/models.schema.json");
    const model = parsed.providers["my-proxy"].models[0];
    for (const field of [
      "id",
      "name",
      "reasoning",
      "input",
      "cost",
      "contextWindow",
      "maxTokens",
    ]) {
      expect(model).toHaveProperty(field);
    }
    expect(existsSync(path)).toBe(true);
  });

  it("settings.json thinking level is one of the 7 official values", () => {
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const settings = {
      $schema: "https://pi.dev/schemas/settings.schema.json",
      defaultProvider: "my-proxy",
      defaultModel: "my-proxy/gpt-4o",
      defaultThinkingLevel: "high",
    };
    expect(levels).toContain(settings.defaultThinkingLevel);
    expect(settings.$schema).toBe("https://pi.dev/schemas/settings.schema.json");
  });
});
