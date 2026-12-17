import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const VALID_ANSWERS = {
  role: "dev",
  stack: ["next"],
  biggest_blocker: "this is a long blocker text",
  want_followup: false,
};
const SENTINEL = "sentinel-6c1f0a-private-answer";

const originalHome = process.env.SURVEY_CLI_HOME;
let home: string;

beforeEach(() => {
  home = join(tmpdir(), `survey-cli-machine-test-${crypto.randomUUID()}`);
  process.env.SURVEY_CLI_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.SURVEY_CLI_HOME;
  } else {
    process.env.SURVEY_CLI_HOME = originalHome;
  }
  rmSync(home, { recursive: true, force: true });
});

type RunResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

async function runCLI(
  args: string[],
  options: { stdin?: string } = {},
): Promise<RunResult> {
  const proc = Bun.spawn([process.execPath, "bin/survey.ts", ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, SURVEY_CLI_HOME: home },
    stdin: options.stdin !== undefined ? new Blob([options.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
}

function responseFiles(): string[] {
  const dir = join(home, "onboarding");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(
    (file) => file.endsWith(".json") && file !== "in-progress.json",
  );
}

function parseStdout(stdout: string): unknown {
  expect(stdout).not.toContain("\u001b");
  return JSON.parse(stdout);
}

type FailureDoc = {
  schemaVersion: number;
  ok: boolean;
  surveyId?: string;
  error: { code: string; message: string; details: unknown[] };
  visited?: string[];
};

describe("machine JSON output (--output json)", () => {
  test("success with --answers --output json --yes emits one ANSI-free envelope and writes response", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("\u001b");

    const doc = parseStdout(result.stdout) as {
      schemaVersion: number;
      ok: boolean;
      surveyId: string;
      responseId: string;
      responsePath: string;
      visited: string[];
    };

    expect(doc).toEqual({
      schemaVersion: 1,
      ok: true,
      surveyId: "onboarding",
      responseId: doc.responseId,
      responsePath: doc.responsePath,
      visited: doc.visited,
    });
    expect(doc.visited).toEqual([
      "role",
      "stack",
      "biggest_blocker",
      "want_followup",
    ]);
    expect(doc.responsePath).toBe(resolve(doc.responsePath));
    expect(existsSync(doc.responsePath)).toBe(true);
    expect(doc.responseId).toBe(
      doc.responsePath
        .split("/")
        .pop()
        ?.replace(/\.json$/, "") ?? "",
    );
    expect(result.stdout).not.toContain("this is a long blocker text");
    expect(result.stdout).not.toContain('"dev"');
    expect(responseFiles()).toHaveLength(1);
  });

  test("the emitted responseId resolves through responses show", async () => {
    const taken = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
      "--yes",
    ]);
    expect(taken.exitCode).toBe(0);

    const { responseId } = parseStdout(taken.stdout) as { responseId: string };
    const shown = await runCLI(["responses", "onboarding", "show", responseId]);

    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toContain("biggest_blocker");
    expect(shown.stdout).toContain("this is a long blocker text");
  });

  test("VALIDATION_FAILED emits error envelope and does not write a response", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify({ role: SENTINEL }),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.schemaVersion).toBe(1);
    expect(doc.ok).toBe(false);
    expect(doc.surveyId).toBe("onboarding");
    expect(doc.error.code).toBe("VALIDATION_FAILED");
    expect(doc.error.message).toBe("Survey answers failed validation");
    expect(doc.error.details.length).toBeGreaterThan(0);
    expect(doc.error.details[0]).toEqual({
      questionId: "role",
      reason: "invalid",
    });
    expect(doc.visited).toContain("role");
    expect(result.stdout).not.toContain(SENTINEL);
    expect(responseFiles()).toHaveLength(0);
  });

  test("INVALID_JSON from --json stdin emits a fixed message without echoing input", async () => {
    const result = await runCLI(
      [
        "take",
        "onboarding",
        "--dir",
        "./examples",
        "--json",
        "--output",
        "json",
        "--yes",
      ],
      { stdin: `{"role": "${SENTINEL}",` },
    );

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.schemaVersion).toBe(1);
    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("INVALID_JSON");
    expect(doc.error.message).toBe("Invalid JSON input");
    expect(doc.error.details).toEqual([]);
    expect(doc.visited).toBeUndefined();
    expect(result.stdout).not.toContain(SENTINEL);
    expect(result.stderr).not.toContain(SENTINEL);
    expect(responseFiles()).toHaveLength(0);
  });

  test("an empty --answers value counts as batch input and fails as INVALID_JSON", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      "",
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("INVALID_JSON");
    expect(responseFiles()).toHaveLength(0);
  });

  test("--answers null fails as INVALID_JSON", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      "null",
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("INVALID_JSON");
    expect(responseFiles()).toHaveLength(0);
  });

  test("--answers with an array fails as INVALID_JSON", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify([VALID_ANSWERS]),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("INVALID_JSON");
    expect(responseFiles()).toHaveLength(0);
  });

  test("failed machine runs leave no storage directories behind", async () => {
    const failures = [
      ["--answers", JSON.stringify({ role: SENTINEL })],
      ["--answers", ""],
      ["--answers", "null"],
      ["--answers", "[]"],
    ];

    for (const answers of failures) {
      const result = await runCLI([
        "take",
        "onboarding",
        "--dir",
        "./examples",
        ...answers,
        "--output",
        "json",
        "--yes",
      ]);
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(join(home, "onboarding"))).toBe(false);
    }

    expect(existsSync(home)).toBe(false);
  });

  test("MACHINE_MODE_REQUIRES_BATCH when --output json has no batch input", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--output",
      "json",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("MACHINE_MODE_REQUIRES_BATCH");
    expect(doc.visited).toBeUndefined();
    expect(existsSync(home)).toBe(false);
  });

  test("MACHINE_MODE_REQUIRES_YES when --output json lacks --yes", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("MACHINE_MODE_REQUIRES_YES");
    expect(doc.visited).toBeUndefined();
    expect(responseFiles()).toHaveLength(0);
  });

  test("SURVEY_NOT_FOUND emits error envelope and does not write", async () => {
    const result = await runCLI([
      "take",
      "nosuch",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).not.toBe(0);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.schemaVersion).toBe(1);
    expect(doc.ok).toBe(false);
    expect(doc.surveyId).toBe("nosuch");
    expect(doc.error.code).toBe("SURVEY_NOT_FOUND");
    expect(doc.visited === undefined || doc.visited.length === 0).toBe(true);
    expect(existsSync(home)).toBe(false);
  });

  test("machine mode emits no Clack or ANSI output", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--dir",
      "./examples",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
  });

  test("a large envelope is written in full before the process exits", async () => {
    const questionCount = 6000;
    const padding = "p".repeat(150);
    const questions = Array.from({ length: questionCount }, (_, index) => {
      const id = `question_${String(index + 1).padStart(4, "0")}_${padding}`;
      return { id, type: "text", prompt: id };
    });
    const surveysDir = join(home, "surveys");
    mkdirSync(surveysDir, { recursive: true });
    writeFileSync(
      join(surveysDir, "bulk.ts"),
      `export default ${JSON.stringify({
        id: "bulk",
        title: "Bulk",
        questions,
      })};\n`,
    );
    const answers = Object.fromEntries(questions.map((q) => [q.id, "ok"]));

    const result = await runCLI(
      [
        "take",
        "bulk",
        "--dir",
        surveysDir,
        "--json",
        "--output",
        "json",
        "--yes",
      ],
      { stdin: JSON.stringify(answers) },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(1000000);

    const doc = JSON.parse(result.stdout) as {
      ok: boolean;
      visited: string[];
    };
    expect(doc.ok).toBe(true);
    expect(doc.visited).toHaveLength(questionCount);
    expect(doc.visited.at(-1)).toBe(questions.at(-1)?.id);
  });
});

describe("machine execution failures", () => {
  function writeSurvey(surveysDir: string, source: string): void {
    mkdirSync(surveysDir, { recursive: true });
    writeFileSync(join(surveysDir, "boom.ts"), source);
  }

  async function runBoom(surveysDir: string, answers: unknown) {
    return runCLI([
      "take",
      "boom",
      "--dir",
      surveysDir,
      "--answers",
      JSON.stringify(answers),
      "--output",
      "json",
      "--yes",
    ]);
  }

  function expectFixedExecutionFailure(result: {
    exitCode: number;
    stdout: string;
    stderr: string;
  }): void {
    expect(result.exitCode).toBe(1);

    const doc = parseStdout(result.stdout) as FailureDoc;

    expect(doc.schemaVersion).toBe(1);
    expect(doc.ok).toBe(false);
    expect(doc.surveyId).toBe("boom");
    expect(doc.error.code).toBe("EXECUTION_ERROR");
    expect(doc.error.message).toBe("Survey execution failed");
    expect(doc.error.details).toEqual([]);
    expect(result.stdout).not.toContain(SENTINEL);
    expect(result.stderr).toBe("");
    expect(responseFiles()).toHaveLength(0);
    expect(existsSync(join(home, "boom"))).toBe(false);
  }

  test("a throwing branching callback emits a fixed envelope without the answer", async () => {
    const surveysDir = join(home, "surveys");
    writeSurvey(
      surveysDir,
      `export default {
  id: "boom",
  title: "Boom",
  questions: [
    {
      id: "role",
      type: "text",
      prompt: "role",
      next: (answers) => {
        throw new Error("branch exploded for " + String(answers.role));
      },
    },
    { id: "after", type: "text", prompt: "after" },
  ],
};
`,
    );

    expectFixedExecutionFailure(await runBoom(surveysDir, { role: SENTINEL }));
  });

  test("a throwing custom validator emits a fixed envelope without the answer", async () => {
    const surveysDir = join(home, "surveys");
    writeSurvey(
      surveysDir,
      `export default {
  id: "boom",
  title: "Boom",
  questions: [
    {
      id: "role",
      type: "text",
      prompt: "role",
      schema: {
        safeParse: (value) => {
          throw new Error("validator exploded for " + String(value));
        },
      },
    },
  ],
};
`,
    );

    expectFixedExecutionFailure(await runBoom(surveysDir, { role: SENTINEL }));
  });
});

describe("machine mode stderr stays empty", () => {
  test("default discovery does not print the examples fallback warning", async () => {
    const result = await runCLI([
      "take",
      "onboarding",
      "--answers",
      JSON.stringify(VALID_ANSWERS),
      "--output",
      "json",
      "--yes",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const doc = parseStdout(result.stdout) as { ok: boolean; surveyId: string };
    expect(doc.ok).toBe(true);
    expect(doc.surveyId).toBe("onboarding");
  });

  test("human mode still warns on the examples fallback", async () => {
    const result = await runCLI(["list"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      "Warning: ./surveys not found; falling back to ./examples.",
    );
  });
});
