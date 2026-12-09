// Contract of .github/actions/ssm-json-env: ALIAS_<UPPERCASEKEY> exports like parse-json-secrets, every value
// line masked before export, multi-line values in GITHUB_ENV under a random heredoc delimiter, no value echoed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = path.join(root, ".github/actions/ssm-json-env");

interface Io {
  getParameter: (name: string, region: string) => string;
  stdout: (s: string) => void;
  appendEnv: (file: string, text: string) => void;
}
interface Mod {
  parseLines: (text: string) => { alias: string; name: string }[];
  run: (input: { parameters: string; region?: string; githubEnv: string }, io: Io) => void;
}
// A variable specifier keeps TypeScript from resolving the untyped .mjs.
const mod = (await import(pathToFileURL(path.join(dir, "ssm-json-env.mjs")).href)) as Mod;

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIBfakefakefake\nQUJDREVGRw==\n-----END RSA PRIVATE KEY-----\n";

function exec(params: Record<string, string>, parameters: string) {
  const out: string[] = [];
  const env: string[] = [];
  const reads: string[] = [];
  mod.run(
    { parameters, region: "us-east-1", githubEnv: "env-file" },
    {
      getParameter: (name, region) => {
        reads.push(`${name}@${region}`);
        const v = params[name];
        if (v === undefined) throw new Error("ssm-json-env: could not read " + name);
        return v;
      },
      stdout: (s) => out.push(s),
      appendEnv: (file, text) => {
        expect(file).toBe("env-file");
        env.push(text);
      },
    },
  );
  return { stdout: out.join(""), env: env.join(""), reads };
}

describe("ssm-json-env", () => {
  it("parses ALIAS, /kcw/name lines and rejects anything else", () => {
    expect(mod.parseLines("KCW_APP, /kcw/github/qa-app\n\n  DEEPSEEK ,/kcw/agent/deepseek \n")).toEqual([
      { alias: "KCW_APP", name: "/kcw/github/qa-app" },
      { alias: "DEEPSEEK", name: "/kcw/agent/deepseek" },
    ]);
    for (const bad of ["", "KCW_APP, kcw/github/qa-app", "KCW_APP, /other/x", "kcw_app, /kcw/x", "KCW_APP /kcw/x", "A, /kcw/x y"]) {
      expect(() => mod.parseLines(bad), JSON.stringify(bad)).toThrow(/ssm-json-env/);
    }
  });

  it("exports ALIAS_<UPPERCASEKEY> with the decrypted JSON values, reading each parameter once", () => {
    const r = exec({ "/kcw/ci": JSON.stringify({ neon_api_key: "napi_synthetic", port: 5432 }) }, "KCW_CI, /kcw/ci");
    expect(r.reads).toEqual(["/kcw/ci@us-east-1"]);
    expect(r.env).toMatch(/^KCW_CI_NEON_API_KEY<<(KCW_SSM_[0-9a-f-]+)\nnapi_synthetic\n\1\nKCW_CI_PORT<<(KCW_SSM_[0-9a-f-]+)\n5432\n\2\n$/);
  });

  it("masks every line of a multi-line value before exporting it, and writes it under a random delimiter", () => {
    const first = exec({ "/kcw/github/qa-app": JSON.stringify({ private_key: PEM, note: "50% done\r" }) }, "KCW_APP, /kcw/github/qa-app");
    const masks = first.stdout.split("\n").filter(Boolean);
    expect(masks).toEqual([
      "::add-mask::-----BEGIN RSA PRIVATE KEY-----",
      "::add-mask::MIIBfakefakefake",
      "::add-mask::QUJDREVGRw==",
      "::add-mask::-----END RSA PRIVATE KEY-----",
      "::add-mask::50%25 done%0D",
    ]);
    const m = /^KCW_APP_PRIVATE_KEY<<(KCW_SSM_[0-9a-f-]{36})\n([\s\S]*?)\n\1\n/.exec(first.env);
    expect(m).not.toBeNull();
    expect(m![2]).toBe(PEM);
    const second = exec({ "/kcw/github/qa-app": JSON.stringify({ private_key: PEM }) }, "KCW_APP, /kcw/github/qa-app");
    expect(/<<(KCW_SSM_[0-9a-f-]+)/.exec(second.env)![1]).not.toBe(m![1]);
  });

  it("prints nothing but add-mask commands, and its errors never contain a value", () => {
    const r = exec({ "/kcw/agent/deepseek": JSON.stringify({ api_key: "sk-synthetic-value" }) }, "DEEPSEEK, /kcw/agent/deepseek");
    for (const line of r.stdout.split("\n").filter(Boolean)) expect(line).toMatch(/^::add-mask::/);
    for (const raw of ["not json sk-leak", '["sk-leak"]', '"sk-leak"']) {
      let message = "";
      try {
        exec({ "/kcw/x": raw }, "X, /kcw/x");
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/is not a JSON object/);
      expect(message).not.toContain("sk-leak");
    }
  });

  it("refuses to export the same variable twice and a missing GITHUB_ENV", () => {
    expect(() => exec({ "/kcw/a": '{"k":"v1"}', "/kcw/b": '{"k":"v2"}' }, "X, /kcw/a\nX, /kcw/b")).toThrow(/exported twice/);
    expect(() => mod.run({ parameters: "X, /kcw/a", githubEnv: "" }, { getParameter: () => "{}", stdout: () => {}, appendEnv: () => {} })).toThrow(/GITHUB_ENV/);
  });

  it("is a composite action that passes the input through env and runs the script with node", () => {
    const action = readFileSync(path.join(dir, "action.yml"), "utf8");
    expect(action).toContain("using: composite");
    expect(action).toContain("SSM_PARAMETERS: ${{ inputs.parameters }}");
    expect(action).toContain('run: node "$ACTION_PATH/ssm-json-env.mjs"');
    expect(action).not.toMatch(/run:[^\n]*\$\{\{/);
    const script = readFileSync(path.join(dir, "ssm-json-env.mjs"), "utf8");
    expect(script).toContain('"--with-decryption"');
    expect(script).toContain("execFileSync");
  });

  it("no workflow or action still uses the Secrets Manager action", () => {
    for (const f of [
      ".github/workflows/agent-developer.yml", ".github/workflows/agent-docs.yml", ".github/workflows/agent-qa.yml",
      ".github/workflows/agent-scraper.yml", ".github/workflows/preview-trusted.yml", ".github/workflows/deploy.yml",
      ".github/workflows/essay-ingest.yml", ".github/actions/neon-preview/action.yml", ".github/actions/preview-gc/action.yml",
    ]) {
      expect(readFileSync(path.join(root, f), "utf8"), f).not.toContain("aws-secretsmanager-get-secrets");
    }
  });
});
