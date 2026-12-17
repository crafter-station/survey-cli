import { basename } from "node:path";
import type { Survey } from "../define.ts";
import type { AgentError } from "./agent.ts";

export const MACHINE_SCHEMA_VERSION = 1 as const;

export type MachineErrorCode =
  | "EXECUTION_ERROR"
  | "INVALID_JSON"
  | "MACHINE_MODE_REQUIRES_BATCH"
  | "MACHINE_MODE_REQUIRES_YES"
  | "SURVEY_NOT_FOUND"
  | "VALIDATION_FAILED";

export type MachineErrorDetail = {
  questionId: string;
  reason: "missing" | "invalid";
};

export type MachineSuccessV1 = {
  schemaVersion: typeof MACHINE_SCHEMA_VERSION;
  ok: true;
  surveyId: string;
  responseId: string;
  responsePath: string;
  visited: string[];
};

export type MachineFailureV1 = {
  schemaVersion: typeof MACHINE_SCHEMA_VERSION;
  ok: false;
  surveyId?: string;
  error: {
    code: MachineErrorCode;
    message: string;
    details: MachineErrorDetail[];
  };
  visited?: string[];
};

export type MachineTakeResultV1 = MachineSuccessV1 | MachineFailureV1;

const ERROR_MESSAGES: Record<MachineErrorCode, string> = {
  EXECUTION_ERROR: "Survey execution failed",
  INVALID_JSON: "Invalid JSON input",
  MACHINE_MODE_REQUIRES_BATCH:
    "Machine output requires --answers or --json batch input",
  MACHINE_MODE_REQUIRES_YES: "Machine output requires --yes",
  SURVEY_NOT_FOUND: "Survey not found",
  VALIDATION_FAILED: "Survey answers failed validation",
};

export function responseIdFromPath(responsePath: string): string {
  const name = basename(responsePath);
  return name.endsWith(".json") ? name.slice(0, -".json".length) : name;
}

export function buildMachineSuccess(args: {
  surveyId: string;
  responsePath: string;
  visited: string[];
}): MachineSuccessV1 {
  return {
    schemaVersion: MACHINE_SCHEMA_VERSION,
    ok: true,
    surveyId: args.surveyId,
    responseId: responseIdFromPath(args.responsePath),
    responsePath: args.responsePath,
    visited: args.visited,
  };
}

export function buildMachineFailure(args: {
  code: MachineErrorCode;
  surveyId?: string;
  details?: MachineErrorDetail[];
  visited?: string[];
}): MachineFailureV1 {
  const result: MachineFailureV1 = {
    schemaVersion: MACHINE_SCHEMA_VERSION,
    ok: false,
    ...(args.surveyId !== undefined ? { surveyId: args.surveyId } : {}),
    error: {
      code: args.code,
      message: ERROR_MESSAGES[args.code],
      details: args.details ?? [],
    },
    ...(args.visited !== undefined ? { visited: args.visited } : {}),
  };

  return result;
}

export function agentErrorsToDetails(
  survey: Survey,
  errors: AgentError[],
): MachineErrorDetail[] {
  const questionIds = new Set(survey.questions.map((question) => question.id));
  const details: MachineErrorDetail[] = [];

  for (const error of errors) {
    if (error.reason !== "missing" && error.reason !== "invalid") continue;
    if (!questionIds.has(error.questionId)) continue;
    details.push({ questionId: error.questionId, reason: error.reason });
  }

  return details;
}

export function printMachineResult(result: MachineTakeResultV1): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
