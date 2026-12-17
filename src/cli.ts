import { confirm, intro, isCancel, outro } from "@clack/prompts";
import { Command } from "commander";
import pc from "picocolors";
import { buildCsvExport } from "./export.ts";
import { runAgent } from "./runner/agent.ts";
import { runInteractive } from "./runner/interactive.ts";
import {
  agentErrorsToDetails,
  buildMachineFailure,
  buildMachineSuccess,
  type MachineTakeResultV1,
  printMachineResult,
} from "./runner/machine.ts";
import { showSummary } from "./runner/summary.ts";
import { scaffoldSurvey } from "./scaffold.ts";
import { serializeSurvey } from "./serialize.ts";
import {
  AmbiguousResponsePrefixError,
  clearInProgress,
  deleteResponse,
  listResponses,
  loadAllSurveys,
  loadInProgress,
  loadSurveyById,
  readResponse,
  saveInProgress,
  saveResponse,
} from "./storage.ts";

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("survey")
    .description(
      "Run surveys from your terminal. Agent-friendly, type-safe, OSS.",
    )
    .version("0.0.1");

  program
    .command("new <id>")
    .description("Create a survey scaffold")
    .option("-d, --dir <path>", "directory for the new survey", "./surveys")
    .action((id, opts) => {
      try {
        console.log(pc.cyan(scaffoldSurvey(id, opts.dir)));
      } catch (error) {
        console.error(pc.red((error as Error).message));
        process.exit(1);
      }
    });

  program
    .command("list")
    .description("List surveys in ./surveys (or --dir)")
    .option(
      "-d, --dir <path>",
      "directory containing survey files",
      "./surveys",
    )
    .action(async (opts) => {
      const surveys = await loadAllSurveys(opts.dir);
      if (surveys.length === 0) {
        console.log(pc.dim(`No surveys found in ${opts.dir}`));
        return;
      }
      for (const survey of surveys) {
        console.log(
          `${pc.cyan(survey.id)}  ${pc.dim(survey.title)}  ${pc.gray(`(${survey.questions.length} questions)`)}`,
        );
      }
    });

  program
    .command("schema <id>")
    .description("Print survey schema as JSON")
    .option(
      "-d, --dir <path>",
      "directory containing survey files",
      "./surveys",
    )
    .action(async (id, opts) => {
      const survey = await loadSurveyById(id, opts.dir);
      if (!survey) {
        console.error(pc.red(`Survey not found: ${id}`));
        process.exit(1);
      }
      console.log(colorizeJson(serializeSurvey(survey)));
    });

  program
    .command("take <id>")
    .description(
      "Run survey interactively, in agent batch mode, or via stdin JSON",
    )
    .option(
      "-d, --dir <path>",
      "directory containing survey files",
      "./surveys",
    )
    .option(
      "-a, --answers <json>",
      "agent batch: provide answers as JSON string",
    )
    .option("--json", "agent batch: read answers from stdin as JSON")
    .option("-y, --yes", "skip summary confirm prompt")
    .option("--output <format>", "machine output format (json)")
    .action(async (id, opts) => {
      if (opts.output !== undefined && opts.output !== "json") {
        console.error(`Unknown output format: ${opts.output}`);
        process.exitCode = 1;
        return;
      }

      if (opts.output === "json") {
        const result = await takeMachine(id, opts, opts.answers !== undefined);
        process.exitCode = result.ok ? 0 : 1;
        printMachineResult(result);
        return;
      }

      const survey = await loadSurveyById(id, opts.dir);
      if (!survey) {
        console.error(pc.red(`Survey not found: ${id}`));
        process.exit(1);
      }

      if (opts.answers || opts.json) {
        const raw = opts.json
          ? await Bun.stdin.text()
          : (opts.answers as string);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          console.error(pc.red(`Invalid JSON: ${(error as Error).message}`));
          process.exit(1);
        }

        const result = runAgent(survey, parsed);
        if (!result.ok) {
          for (const err of result.errors) {
            console.error(
              `${pc.red(pc.bold(err.reason))} ${pc.cyan(err.questionId)}${err.detail ? pc.dim(` — ${err.detail}`) : ""}`,
            );
          }
          console.error(pc.dim(`visited: ${result.visited.join(" → ")}`));
          process.exit(1);
        }

        const summary = await showSummary(survey, result.answers, {
          skipConfirm: Boolean(opts.yes),
        });
        if (!summary.confirmed) {
          console.error(pc.red(`Cancelled: ${summary.reason}`));
          process.exit(1);
        }

        console.log(
          pc.cyan(pc.underline(saveResponse(survey.id, result.answers))),
        );
        return;
      }

      const inProgress = loadInProgress(survey.id);
      let resumeFrom: Record<string, unknown> | undefined;
      let resumeStartId: string | null | undefined;
      if (inProgress) {
        intro("Resume previous session?");
        const choice = await confirm({
          message: `Found in-progress at ${inProgress.lastQuestionId ?? "start"}. Resume?`,
        });
        if (isCancel(choice)) {
          outro("Cancelled");
          process.exit(0);
        }
        if (choice) {
          resumeFrom = inProgress.answers;
          resumeStartId = inProgress.lastQuestionId;
        } else {
          clearInProgress(survey.id);
        }
      }

      const result = await runInteractive(survey, {
        resumeFrom,
        resumeStartId,
      });
      if (!result.ok) {
        saveInProgress(survey.id, result.partial, result.lastQuestionId);
        console.error(pc.dim("Saved in-progress. Run again to resume."));
        process.exit(1);
      }

      const summary = await showSummary(survey, result.answers, {
        skipConfirm: Boolean(opts.yes),
      });
      if (!summary.confirmed) {
        console.error(pc.red(`Cancelled: ${summary.reason}`));
        process.exit(1);
      }

      clearInProgress(survey.id);
      console.log(
        pc.cyan(pc.underline(saveResponse(survey.id, result.answers))),
      );
    });

  program
    .command("responses <id> [action] [timestamp]")
    .description("List, show, delete, or export responses for a survey")
    .option("--export <format>", "export all responses (csv|json)")
    .action((id, action, timestamp, opts) => {
      if (opts.export) {
        if (action || timestamp) {
          console.error("--export cannot be combined with show or delete");
          process.exit(1);
        }
        const all = listResponses(id);
        if (opts.export === "csv") {
          const exported = buildCsvExport(all);
          if (exported.mixedShapes) {
            console.error(
              pc.yellow(
                "Warning: responses contain different answer shapes; CSV columns are unioned and missing answers are blank.",
              ),
            );
          }
          process.stdout.write(exported.csv);
          return;
        }
        if (opts.export === "json") {
          console.log(JSON.stringify(all, null, 2));
          return;
        }
        console.error(`Unknown export format: ${opts.export}`);
        process.exit(1);
      }

      if (action === "show" || action === "delete") {
        if (!timestamp) {
          console.error(`Missing timestamp for responses ${id} ${action}`);
          process.exit(1);
        }

        try {
          if (action === "show") {
            const response = readResponse(id, timestamp);
            if (!response) {
              console.error(pc.red("not found"));
              process.exit(1);
            }
            console.log(colorizeJson(response));
            return;
          }

          const deleted = deleteResponse(id, timestamp);
          if (!deleted) {
            console.error(pc.red(`Response not found: ${timestamp}`));
            process.exit(1);
          }
          console.log(pc.dim(`Deleted ${deleted.timestamp}`));
        } catch (error) {
          if (error instanceof AmbiguousResponsePrefixError) {
            console.error(
              pc.red(
                `Ambiguous response timestamp: ${timestamp}\nMatches:\n${error.matches.map((match) => `  ${match}`).join("\n")}`,
              ),
            );
            process.exit(1);
          }
          throw error;
        }
        return;
      }

      if (action) {
        console.error(`Unknown responses action: ${action}`);
        process.exit(1);
      }

      const all = listResponses(id);
      if (all.length === 0) {
        console.log(pc.dim("(no responses)"));
        return;
      }
      for (const response of all) console.log(pc.cyan(response.timestamp));
    });

  return program;
}

type TakeMachineOpts = {
  dir: string;
  answers?: string;
  json?: boolean;
  yes?: boolean;
};

async function takeMachine(
  id: string,
  opts: TakeMachineOpts,
  answersGiven: boolean,
): Promise<MachineTakeResultV1> {
  try {
    return await runMachineTake(id, opts, answersGiven);
  } catch {
    // Survey code can throw from a custom validator or a branching callback,
    // and those messages are built from submitted answers. Nothing from the
    // thrown error reaches stdout or stderr.
    return buildMachineFailure({ code: "EXECUTION_ERROR", surveyId: id });
  }
}

async function runMachineTake(
  id: string,
  opts: TakeMachineOpts,
  answersGiven: boolean,
): Promise<MachineTakeResultV1> {
  if (!answersGiven && !opts.json) {
    return buildMachineFailure({
      code: "MACHINE_MODE_REQUIRES_BATCH",
      surveyId: id,
    });
  }

  if (!opts.yes) {
    return buildMachineFailure({
      code: "MACHINE_MODE_REQUIRES_YES",
      surveyId: id,
    });
  }

  const survey = await loadSurveyById(id, opts.dir, {
    warnFallback: false,
  });
  if (!survey) {
    return buildMachineFailure({ code: "SURVEY_NOT_FOUND", surveyId: id });
  }

  const raw = opts.json ? await Bun.stdin.text() : (opts.answers ?? "");
  const answers = parseAnswerDocument(raw);
  if (!answers) {
    return buildMachineFailure({ code: "INVALID_JSON", surveyId: survey.id });
  }

  const result = runAgent(survey, answers);
  if (!result.ok) {
    return buildMachineFailure({
      code: "VALIDATION_FAILED",
      surveyId: survey.id,
      details: agentErrorsToDetails(survey, result.errors),
      visited: result.visited,
    });
  }

  const responsePath = saveResponse(survey.id, result.answers);
  return buildMachineSuccess({
    surveyId: survey.id,
    responsePath,
    visited: result.visited,
  });
}

function parseAnswerDocument(raw: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function colorizeJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  return json.replace(
    /"([^"]+)":/g,
    (_match, key) => `${pc.cyan(`"${key}"`)}:`,
  );
}

if (import.meta.main) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
