import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { bedrockCatalog, bedrockGroup, bedrockModel } from "../../src/models/bedrock/catalog.ts";
import {
  CoreClient,
  createConclaveModels,
  isBedrockModelId,
  McpBridge,
  MemoryState,
  resolveTitleModel,
  type RunDeps,
  runHarness,
} from "../../src/index.ts";
import { failureReason } from "../../src/models/failures.ts";
import { FakeCore } from "../fakes/core.ts";

const SONNET = "us.anthropic.claude-sonnet-4-6";
const ACCOUNT = "arn:aws:bedrock:eu-west-1:123456789012:";
const FOUNDATION = "arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-sonnet-4-6";
const PROFILE = `${ACCOUNT}inference-profile/eu.anthropic.claude-sonnet-4-6`;
const APP = `${ACCOUNT}application-inference-profile/a1b2c3d4e5f6`;
const PROVISIONED = `${ACCOUNT}provisioned-model/a1b2c3d4e5f6`;

type Sent = { model: string; region: string; key: string; session?: string; body: Record<string, any> };
let aws: Server;
const sent: Sent[] = [];
let onRequest: (() => void) | undefined;
let refusal = { status: 403, type: "AccessDeniedException", message: "" };

beforeAll(async () => {
  aws = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      sent.push({
        model: decodeURIComponent(/^\/model\/([^/]+)\/converse-stream$/.exec(req.url ?? "")?.[1] ?? ""),
        region: /Credential=[^/]+\/\d+\/([^/]+)\//.exec(req.headers.authorization ?? "")?.[1] ?? "",
        key: /Credential=([^/]+)\//.exec(req.headers.authorization ?? "")?.[1] ?? "",
        session: req.headers["x-amz-security-token"] as string | undefined,
        body: JSON.parse(raw),
      });
      if (onRequest) return onRequest();
      res.writeHead(refusal.status, { "content-type": "application/json", "x-amzn-errortype": refusal.type });
      res.end(JSON.stringify({ message: refusal.message }));
    });
  });
  await new Promise<void>((r) => aws.listen(0, "127.0.0.1", () => r()));
});
afterAll(() => {
  aws.closeAllConnections();
  aws.close();
});
beforeEach(() => {
  sent.length = 0;
  refusal = {
    status: 403,
    type: "AccessDeniedException",
    message: "User: arn:aws:sts::123456789012:assumed-role/agents is not authorized",
  };
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
  for (const k of [
    "AWS_PROFILE",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_SESSION_TOKEN",
    "HTTPS_PROXY",
    "https_proxy",
    "CONCLAVE_MODEL_ID",
    "CONCLAVE_SPECIALIST_MODEL_ID",
    "CONCLAVE_TITLE_MODEL_ID",
  ])
    vi.stubEnv(k, undefined);
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", `http://127.0.0.1:${(aws.address() as AddressInfo).port}`);
  vi.stubEnv("AWS_BEDROCK_FORCE_HTTP1", "1");
});
afterEach(() => vi.unstubAllEnvs());

async function ask(id: string, base?: string): Promise<Sent> {
  const all = createConclaveModels("bedrock");
  const model = all.ensureBedrockModel!(id, base)!;
  expect(all.models.getModel("amazon-bedrock", id)).toEqual(model);
  const now = Date.now();
  await all.models.completeSimple(
    model,
    {
      messages: [
        { role: "system", content: "Be brief.", timestamp: now },
        { role: "user", content: [{ type: "text", text: "Hi" }], timestamp: now },
      ],
    },
    { reasoning: "high" },
  );
  return sent.at(-1)!;
}

describe("the request for a Bedrock model", () => {
  it("names the ARN, is signed for the ARN's region, and keeps what the catalog knows of the model", async () => {
    const plain = await ask(SONNET);
    expect(plain).toMatchObject({ model: SONNET, region: "us-east-1" });
    expect(plain.body.additionalModelRequestFields.thinking).toBeTruthy();
    expect(JSON.stringify(plain.body.system)).toContain("cachePoint");
    for (const [id, base] of [
      [FOUNDATION],
      [PROFILE],
      [APP, SONNET],
      [PROVISIONED, "anthropic.claude-sonnet-4-6"],
    ] as const) {
      const got = await ask(id!, base);
      expect(got).toMatchObject({ model: id, region: "eu-west-1" });
      expect(got.body.additionalModelRequestFields).toEqual(plain.body.additionalModelRequestFields);
      expect(got.body.inferenceConfig).toEqual(plain.body.inferenceConfig);
      expect(got.body.system).toEqual(plain.body.system);
    }
  });

  it("asks for nothing special of a model nobody here knows", async () => {
    for (const id of [
      APP,
      PROVISIONED,
      "newlab.thing-9-v1:0",
      "arn:aws:bedrock:eu-west-1::foundation-model/newlab.thing-9",
    ]) {
      const { model, body } = await ask(id);
      expect(model).toBe(id);
      expect(body.additionalModelRequestFields).toBeUndefined();
      expect(body.inferenceConfig.maxTokens).toBeLessThanOrEqual(4096);
      expect(JSON.stringify(body)).not.toContain("cachePoint");
    }
  });

  it("never counts a model of unknown price as free, so spending caps still hold", () => {
    const all = createConclaveModels("bedrock");
    for (const model of [
      all.ensureBedrockModel!(APP),
      all.ensureBedrockModel!(APP, "anthropic.claude-nonexistent-9"),
      all.ensureBedrockModel!("newlab.thing-9-v1:0"),
      all.ensureOpenRouterModel!("newlab/thing-9"),
    ]) {
      expect(model!.cost.input).toBeGreaterThan(0);
      expect(model!.cost.output).toBeGreaterThan(0);
    }
    expect(all.ensureOpenRouterModel!("newlab/thing-9:free")!.cost.output).toBe(0);
    const known = all.models.getModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-6")!;
    expect(all.ensureBedrockModel!(APP, "us.anthropic.claude-sonnet-4-6")!.cost).toEqual(known.cost);
  });
});

describe("with a role from EKS Pod Identity and no keys", () => {
  let agent: Server;
  const asked: (string | undefined)[] = [];
  beforeAll(async () => {
    agent = createServer((req, res) => {
      asked.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          AccessKeyId: "ASIAPODIDENTITY",
          SecretAccessKey: "from-the-agent",
          Token: "session-of-the-role",
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    });
    await new Promise<void>((r) => agent.listen(0, "127.0.0.1", () => r()));
  });
  afterAll(() => {
    agent.closeAllConnections();
    agent.close();
  });

  it("signs a request for an ARN with the role's credentials, for the ARN's region", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conclave-pod-"));
    writeFileSync(join(dir, "token"), "pod-token");
    for (const k of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_ROLE_ARN",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    ])
      vi.stubEnv(k, undefined);
    vi.stubEnv("AWS_CONFIG_FILE", join(dir, "none"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(dir, "none"));
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    vi.stubEnv(
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      `http://127.0.0.1:${(agent.address() as AddressInfo).port}/v1/credentials`,
    );
    vi.stubEnv("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", join(dir, "token"));
    expect(await ask(APP, SONNET)).toMatchObject({
      model: APP,
      region: "eu-west-1",
      key: "ASIAPODIDENTITY",
      session: "session-of-the-role",
    });
    expect(asked).toEqual(["pod-token"]);
  });
});

describe("a Bedrock model", () => {
  it("has the ARN's own endpoint for when no region is set", () => {
    expect(bedrockModel(FOUNDATION)?.baseUrl).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com");
    expect(
      bedrockModel("arn:aws-cn:bedrock:cn-north-1::foundation-model/amazon.nova-pro-v1:0")?.baseUrl,
    ).toBe("https://bedrock-runtime.cn-north-1.amazonaws.com.cn");
    const gov =
      "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0";
    expect(bedrockModel(gov)).toMatchObject({
      id: gov,
      reasoning: true,
      baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com",
    });
  });

  it("may be any well-formed ID or ARN that Converse takes", () => {
    for (const id of bedrockCatalog().keys()) expect(isBedrockModelId(id), id).toBe(true);
    for (const id of [
      FOUNDATION,
      PROFILE,
      APP,
      PROVISIONED,
      `${ACCOUNT}custom-model-deployment/a1b2c3d4e5f6`,
      "anthropic.claude-next-9",
    ])
      expect(isBedrockModelId(id), id).toBe(true);
    for (const id of [
      "",
      "claude",
      "Made.Up/v9",
      "anthropic/claude-sonnet-4.5",
      "arn:aws:s3:::bucket",
      `${ACCOUNT}imported-model/a1b2c3d4e5f6`,
      `${ACCOUNT}custom-model/amazon.nova-pro-v1:0/a1b2c3d4e5f6`,
      `${ACCOUNT}prompt/ABCDEFGHIJ`,
      `${ACCOUNT}foundation-model/amazon.nova-pro-v1:0`,
      `${APP}/more`,
      `${ACCOUNT}application-inference-profile/${"a".repeat(200)}`,
    ])
      expect(isBedrockModelId(id), id).toBe(false);
  });

  it("is grouped by who made it", () => {
    expect(
      [SONNET, PROFILE, "us.openai.gpt-9", "zai.glm-9", "newlab.thing", APP].map((id) => bedrockGroup(id)),
    ).toEqual(["Anthropic", "Anthropic", "OpenAI", "Z.ai", "Newlab", "Amazon Bedrock"]);
    expect(bedrockGroup(APP, SONNET)).toBe("Anthropic");
  });
});

describe("a run on an ARN", () => {
  let core: FakeCore;
  let stderr: MockInstance;
  let logLines: string[];
  beforeAll(async () => {
    core = await new FakeCore().start();
  });
  afterAll(() => core.stop());
  beforeEach(() => {
    logLines = [];
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      logLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
  });
  afterEach(() => stderr.mockRestore());

  const pool = [
    { id: APP, name: "Team Sonnet", note: "", base_model: SONNET },
    { id: SONNET, name: "Sonnet", note: "" },
  ];
  const cfg = {
    model_provider: "bedrock",
    lead_model: APP,
    specialist_model: "",
    enabled_models: pool.map((m) => ({ provider: "bedrock", ...m })),
    model_pools: { openrouter: [], bedrock: pool },
  };

  const workerDeps = (): RunDeps => {
    const state = new MemoryState();
    return {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({}),
      models: createConclaveModels("scripted"),
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-arn-")),
    };
  };

  it("calls that ARN only, and names the model when AWS refuses it", async () => {
    core.runtimeConfigOverride = cfg;
    const deps = workerDeps();
    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Hi", workflowId: "wf-arn" }, deps);
    expect(out).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining('refused the model "Team Sonnet"'),
    });
    expect(JSON.stringify(out)).not.toContain("assumed-role");
    const parsedLogs = logLines
      .flatMap((l) => l.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { event?: string; msg?: string; error?: { message?: string } });
    expect(
      parsedLogs.some(
        (rec) =>
          rec.event === "harness.model_error" &&
          rec.msg?.includes(APP) &&
          rec.error?.message?.includes("assumed-role"),
      ),
    ).toBe(true);
    expect(new Set(sent.map((s) => s.model))).toEqual(new Set([APP]));
    expect(sent[0]!.body.additionalModelRequestFields.thinking).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  it("goes on with that ARN on another worker, though an admin turned it off by then", async () => {
    core.runtimeConfigOverride = cfg;
    const stopping = new AbortController();
    onRequest = () => stopping.abort();
    const deps = workerDeps();
    const input = { rootTaskId: core.root("lead").task_id, prompt: "Hi", workflowId: "wf-moved" };
    await expect(runHarness(input, { ...deps, interrupted: stopping.signal })).rejects.toThrow();
    onRequest = undefined;
    core.runtimeConfigOverride = {
      ...cfg,
      lead_model: SONNET,
      enabled_models: cfg.enabled_models.slice(1),
      model_pools: { openrouter: [], bedrock: pool.slice(1) },
    };
    let out = await runHarness(input, { ...deps, models: createConclaveModels("scripted") });
    while (out.kind === "asleep") {
      await new Promise((r) => setTimeout(r, 200));
      out = await runHarness(input, { ...deps, models: createConclaveModels("scripted") });
    }
    expect(out).toMatchObject({ kind: "failed", reason: expect.stringContaining(APP) });
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((s) => s.model))).toEqual(new Set([APP]));
  });

  it("gets its title from an enabled ARN too", () => {
    const model = resolveTitleModel(
      createConclaveModels("scripted"),
      "amazon-bedrock",
      cfg,
      undefined,
    ) as Model<Api>;
    expect(model).toMatchObject({ id: APP, name: bedrockCatalog().get(SONNET)!.name });
  });
});

it("says which model AWS refused, and what else may be wrong", () => {
  const model = { provider: "amazon-bedrock", name: "Team Sonnet" };
  for (const said of [
    "Validation error: The provided model identifier is invalid.",
    "Validation error: Invocation of model ID x with on-demand throughput isn’t supported.",
    "ResourceNotFoundException: Could not resolve the foundation model from the provided model identifier.",
    "AccessDeniedException: You don't have access to the model with the specified model ID.",
  ])
    expect(failureReason("model_error", said, model)).toContain('refused the model "Team Sonnet"');
  expect(
    failureReason("model_error", "UnrecognizedClientException: The security token is invalid", model),
  ).toContain("AWS credentials");
  expect(failureReason("model_error", "Throttling error: Too many tokens", model)).toContain(
    "too many requests",
  );
  expect(failureReason("model_error", "Internal server error: x", model)).toContain("returned an error");
});
