// Exports SSM SecureString JSON parameters as environment variables for later steps, like
// aws-actions/aws-secretsmanager-get-secrets with parse-json-secrets: ALIAS + key -> ALIAS_KEY (uppercase).
// No dependencies: composite-action steps run it before (or without) `pnpm install`.
// Values are masked before they are exported and are never printed.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ALIAS = /^[A-Z][A-Z0-9_]*$/;
const NAME = /^\/kcw\/[A-Za-z0-9_./-]+$/;

/** One "ALIAS, /kcw/name" pair per non-empty line. */
export function parseLines(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([^,\s]+)\s*,\s*(\S+)$/.exec(line);
    if (!m || !ALIAS.test(m[1]) || !NAME.test(m[2])) throw new Error(`ssm-json-env: invalid line "${line}" (expected "ALIAS, /kcw/name")`);
    out.push({ alias: m[1], name: m[2] });
  }
  if (out.length === 0) throw new Error("ssm-json-env: no parameters given");
  return out;
}

/** Workflow-command data escaping, as @actions/core does. */
const escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** The env variables of one parsed JSON parameter: string values as is, other values as JSON text. */
export function envEntries(alias, name, raw) {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    obj = undefined; // never include the parser message: it quotes the input
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error(`ssm-json-env: ${name} is not a JSON object`);
  return Object.entries(obj).map(([key, value]) => [
    `${alias}_${key.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`,
    typeof value === "string" ? value : JSON.stringify(value),
  ]);
}

/**
 * @param {{ parameters: string, region?: string, githubEnv: string }} input
 * @param {{ getParameter: (name: string, region: string) => string, stdout: (s: string) => void, appendEnv: (file: string, text: string) => void }} io
 */
export function run(input, io) {
  if (!input.githubEnv) throw new Error("ssm-json-env: GITHUB_ENV is not set");
  const region = input.region || "us-east-1";
  const seen = new Set();
  for (const { alias, name } of parseLines(input.parameters)) {
    const entries = envEntries(alias, name, io.getParameter(name, region));
    for (const [, value] of entries) {
      // The runner masks each line of a multi-line value separately, so every line gets its own command.
      for (const line of value.split(/\r?\n/)) if (line !== "") io.stdout(`::add-mask::${escapeData(line)}\n`);
    }
    for (const [envName, value] of entries) {
      if (seen.has(envName)) throw new Error(`ssm-json-env: ${envName} is exported twice`);
      seen.add(envName);
      const delimiter = `KCW_SSM_${randomUUID()}`;
      if (value.includes(delimiter)) throw new Error("ssm-json-env: delimiter collision");
      io.appendEnv(input.githubEnv, `${envName}<<${delimiter}\n${value}\n${delimiter}\n`);
    }
  }
}

function awsGetParameter(name, region) {
  try {
    const out = execFileSync(
      "aws",
      ["ssm", "get-parameter", "--name", name, "--with-decryption", "--region", region, "--query", "Parameter.Value", "--output", "json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 20 },
    );
    const value = JSON.parse(out);
    if (typeof value !== "string") throw new Error();
    return value;
  } catch (err) {
    // aws prints errors (not values) to stderr; show only its first line, never the exception object.
    const first = typeof err?.stderr === "string" ? err.stderr.trim().split("\n")[0] : "";
    throw new Error(`ssm-json-env: could not read ${name}${first ? ` (${first})` : ""}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    run(
      {
        parameters: process.env.SSM_PARAMETERS ?? "",
        region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
        githubEnv: process.env.GITHUB_ENV ?? "",
      },
      {
        getParameter: awsGetParameter,
        stdout: (s) => process.stdout.write(s),
        appendEnv: (file, text) => appendFileSync(file, text, "utf8"),
      },
    );
  } catch (err) {
    console.error(err instanceof Error && err.message.startsWith("ssm-json-env:") ? err.message : "ssm-json-env: failed");
    process.exitCode = 1;
  }
}
