// Text-level invariants of the essay-ingest workflow and its bootstrap role (no AWS, GitHub or Terraform calls).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (name: string) => readFileSync(path.join(root, name), "utf8").replace(/\r/g, "");
const code = (name: string) => read(name).replace(/^\s*#.*$/gm, "");
const yml = read(".github/workflows/essay-ingest.yml");
const iam = code("infra/bootstrap/iam.tf");
const outputs = code("infra/bootstrap/outputs.tf");

/** The step text starting at the line that contains `marker`, up to the next step. */
function step(marker: string): string {
  const start = yml.indexOf(marker);
  if (start < 0) throw new Error(`no step ${marker}`);
  const lineStart = yml.lastIndexOf("\n      - ", start);
  const next = yml.indexOf("\n      - ", start);
  return yml.slice(lineStart, next < 0 ? undefined : next);
}

describe("essay-ingest workflow", () => {
  it("is manual only, main only, and gated by its own environment", () => {
    expect(yml).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(yml).not.toMatch(/^ {2}(schedule|pull_request\w*|push|workflow_run):/m);
    expect(yml).toMatch(/^permissions: \{\}$/m);
    expect(yml).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
    expect(yml).toMatch(/^ {4}environment: essay-ingest$/m);
    expect(yml).toMatch(/^ {4}timeout-minutes: 30$/m);
    expect(yml).toMatch(/group: essay-ingest\n {2}cancel-in-progress: false/);
    expect(yml.match(/^ {2}[a-z-]+:\n {4}if:/gm)).toHaveLength(1);
    expect(yml).toMatch(/ {4}permissions:\n {6}contents: read\n {6}id-token: write\n/);
  });

  it("validates the ids from env before anything uses them, never inline in a run", () => {
    expect(yml).toContain("BOOK_IDS: ${{ inputs.book_ids }}");
    expect(yml).toContain("'^[1-9][0-9]{0,6}$'");
    const runs = [...yml.matchAll(/run: [|>]?-?\n?(.*(?:\n {10}.*)*)/g)].map((m) => m[1]).join("\n");
    expect(runs).not.toContain("${{");
    expect(yml.indexOf("Validate book ids")).toBeLessThan(yml.indexOf("actions/checkout"));
    expect(yml.indexOf("Validate book ids")).toBeLessThan(yml.indexOf("--phase fetch"));
  });

  it("fetches before any AWS credential exists, with no AWS or secret values in that step", () => {
    const aws = yml.indexOf("aws-actions/configure-aws-credentials@");
    expect(aws).toBeGreaterThan(yml.indexOf("--phase fetch"));
    expect(yml.split("aws-actions/")).toHaveLength(2);
    const fetch = step("--phase fetch");
    expect(fetch).not.toMatch(/AWS|secret|--bucket|--confirm|vars\./i);
    expect(fetch).toContain('--dir "$RUNNER_TEMP/gutenberg"');
  });

  it("assumes only the essay-ingest role and gates the store steps on its variable", () => {
    expect(yml).toContain("role-to-assume: ${{ vars.AWS_ROLE_ESSAY_INGEST_ARN }}");
    const gate = "if: vars.AWS_ROLE_ESSAY_INGEST_ARN != ''";
    expect(step("aws-actions/configure-aws-credentials@")).toContain(gate);
    const store = step("--phase store");
    expect(store).toContain(gate);
    expect(store).toContain("--secret /kcw/prod/pipeline");
    expect(yml.indexOf("--phase store")).toBeGreaterThan(aws());
    expect(yml.split("--phase store")).toHaveLength(2);
  });

  it("categorizes only when asked: opt-in boolean input, after the store step, same role, no inline expressions", () => {
    expect(yml).toMatch(/ {6}categorize:\n {8}description: [^\n]*\n {8}type: boolean\n {8}default: false\n/);
    const cat = step("--phase categorize");
    expect(cat).toContain("if: vars.AWS_ROLE_ESSAY_INGEST_ARN != '' && inputs.categorize");
    expect(cat).toContain('--ids "$BOOK_IDS" --dir "$RUNNER_TEMP/gutenberg" --secret /kcw/prod/pipeline --confirm');
    expect(cat).not.toMatch(/--bucket|--models-secret|\$\{\{/);
    expect(yml.split("--phase categorize")).toHaveLength(2);
    expect(yml.indexOf("--phase categorize")).toBeGreaterThan(yml.indexOf("--phase store"));
    expect(yml.indexOf("--phase categorize")).toBeGreaterThan(aws());
    expect(yml.indexOf("--phase fetch")).toBeLessThan(yml.indexOf("--phase categorize"));
    expect(yml.split("inputs.categorize")).toHaveLength(2);
  });

  it("re-extracts only when asked: opt-in input, its own gated step, store and categorize skipped", () => {
    expect(yml).toMatch(/ {6}reextract:\n {8}description: "Re-extract already stored essays with the current extractor \(keeps ids, ratings, categories\)"\n {8}type: boolean\n {8}default: false\n/);
    const store = step("--phase store");
    expect(store).toContain("if: vars.AWS_ROLE_ESSAY_INGEST_ARN != '' && !inputs.reextract");
    const re = step("--phase reextract");
    expect(re).toContain("if: vars.AWS_ROLE_ESSAY_INGEST_ARN != '' && inputs.reextract");
    expect(re).toContain('--ids "$BOOK_IDS" --dir "$RUNNER_TEMP/gutenberg" --bucket "$KCW_BUCKET" --secret /kcw/prod/pipeline --confirm');
    expect(re).toContain("KCW_BUCKET: kentcrosswise-pipelines-${{ vars.AWS_ACCOUNT_ID }}");
    expect(re).not.toMatch(/inputs\.book_ids|\$\{\{ inputs\.(?!reextract)/);
    expect(yml.split("--phase reextract")).toHaveLength(2);
    expect(yml.indexOf("--phase reextract")).toBeGreaterThan(yml.indexOf("--phase store"));
    expect(yml.indexOf("--phase reextract")).toBeGreaterThan(aws());
    expect(yml.indexOf("--phase reextract")).toBeLessThan(yml.indexOf("--phase categorize"));
    expect(yml.split("inputs.reextract")).toHaveLength(5);
    const cat = step("--phase categorize");
    expect(cat).toContain("&& inputs.categorize && !inputs.reextract");
  });

  it("writes hooks only when asked: opt-in input, after categorize, same role, command and gates", () => {
    expect(yml).toMatch(/ {6}hooks:\n {8}description: [^\n]*\n {8}type: boolean\n {8}default: false\n/);
    const hooks = step("--phase hooks");
    expect(hooks).toContain("if: vars.AWS_ROLE_ESSAY_INGEST_ARN != '' && inputs.hooks && !inputs.reextract && !inputs.acceptance");
    expect(hooks).toContain('--ids "$BOOK_IDS" --dir "$RUNNER_TEMP/gutenberg" --secret /kcw/prod/pipeline --confirm');
    expect(hooks).not.toMatch(/--bucket|--models-secret|\$\{\{/);
    expect(yml.split("--phase hooks")).toHaveLength(2);
    expect(yml.split("inputs.hooks")).toHaveLength(2);
    expect(yml.indexOf("--phase hooks")).toBeGreaterThan(yml.indexOf("--phase categorize"));
    expect(yml.indexOf("--phase hooks")).toBeGreaterThan(aws());
  });

  it("runs the read-only acceptance report alone: no ids, no fetch, no store, same role and secret", () => {
    expect(yml).toMatch(/ {6}acceptance:\n {8}description: [^\n]*\n {8}type: boolean\n {8}default: false\n/);
    expect(yml).toMatch(/ {6}book_ids:\n(?: {8}.*\n)*? {8}required: false\n/);
    expect(yml).toContain("ACCEPTANCE: ${{ inputs.acceptance }}");
    const acc = step("--phase acceptance");
    expect(acc).toContain("if: vars.AWS_ROLE_ESSAY_INGEST_ARN != '' && inputs.acceptance");
    expect(acc).toContain("run: pnpm essay-ingest --phase acceptance --secret /kcw/prod/pipeline");
    expect(acc).not.toMatch(/--ids|--bucket|BOOK_IDS|\$\{\{/);
    expect(yml.split("--phase acceptance")).toHaveLength(2);
    expect(yml.indexOf("--phase acceptance")).toBeGreaterThan(aws());
    // every other phase is off when acceptance is set; the id check is skipped only through the env value
    for (const phase of ["fetch", "store", "reextract", "categorize", "hooks"]) {
      const text = step(`--phase ${phase}`);
      expect(text).toMatch(/!inputs.acceptance/);
    }
    expect(step("Ensure rsync")).toContain("!inputs.acceptance");
    expect(step("Validate book ids")).toContain('if [ "$ACCEPTANCE" = "true" ]');
    // acceptance without the role variable fails instead of finishing green with no report
    const gate = step("Require the role for acceptance");
    expect(gate).toContain("ROLE_ARN: ${{ vars.AWS_ROLE_ESSAY_INGEST_ARN }}");
    expect(gate).toContain('[ "$ACCEPTANCE" = "true" ] && [ -z "$ROLE_ARN" ]');
    expect(gate).toContain("exit 1");
    expect(yml.indexOf("Require the role for acceptance")).toBeLessThan(yml.indexOf("Validate book ids"));
    expect(yml).toMatch(/ {6}hooks:\n {8}description: "[^"\n]*skipped together with categorize when reextract is set"\n/);
    expect(yml.split("inputs.acceptance").length - 1).toBe(8);
  });

  it("passes no workflow input into a run script (inputs appear only in if and env values)", () => {
    const runs = [...yml.matchAll(/run: [|>]?-?\n?(.*(?:\n {10}.*)*)/g)].map((m) => m[1]).join("\n");
    expect(runs).not.toContain("inputs.");
    expect(runs).not.toContain("${{");
  });

  it("pins actions and installs without lifecycle scripts like the other workflows", () => {
    expect(yml).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(yml).toContain("persist-credentials: false");
    expect(yml).not.toMatch(/uses: actions\/cache|cache: true/);
    for (const m of yml.matchAll(/uses: (\S+)@(\S+)/g)) expect(m[2]).toMatch(/^v\d/);
  });
});

function aws(): number {
  return yml.indexOf("aws-actions/configure-aws-credentials@");
}

describe("kcw-gh-essay-ingest role", () => {
  const start = iam.indexOf('data "aws_iam_policy_document" "essay_ingest"');
  const policy = iam.slice(start, iam.indexOf("resource \"aws_iam_role_policy\" \"essay_ingest\"", start) + 200);

  it("trusts exactly the essay-ingest environment", () => {
    expect([...iam.matchAll(/"kcw-gh-essay-ingest"\s*=\s*\[([^\]]*)\]/g)]).toHaveLength(1);
    expect(iam).toContain('"kcw-gh-essay-ingest" = ["${local.github_sub}:environment:essay-ingest"]');
    expect(/"kcw-gh-essay-ingest"\s*=\s*\[([^\]]*)\]/.exec(iam)![1]).not.toContain("*");
    expect(policy).not.toMatch(/principals|identifiers/);
  });

  it("can read only the pipeline and models secrets and put only under essays/text/", () => {
    const actions = [...policy.matchAll(/actions\s*=\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((a) => a[1]));
    expect(actions).toEqual([
      "secretsmanager:GetSecretValue", "ssm:GetParameter", "s3:PutObject", "secretsmanager:GetSecretValue", "ssm:GetParameter",
    ]);
    const resources = [...policy.matchAll(/resources\s*=\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((a) => a[1]));
    expect(resources).toEqual([
      "${local.secret_arn}:kcw/prod/pipeline-??????",
      "${local.ssm_arn}:parameter/kcw/prod/pipeline",
      "${aws_s3_bucket.pipelines.arn}/essays/text/*",
      "${local.secret_arn}:kcw/prod/models-??????",
      "${local.ssm_arn}:parameter/kcw/prod/models",
    ]);
    expect([...policy.matchAll(/\bsid\s*=\s*"([^"]+)"/g)].map((m) => m[1])).toEqual([
      "PipelineSecret", "PipelineParameter", "PutEssayText", "ModelsSecret", "ModelsParameter",
    ]);
    expect(policy).not.toMatch(/sqs|s3:(Get|List|Delete)|effect\s*=\s*"Allow"\s*\n\s*actions\s*=\s*\["\*"\]/);
    expect(policy).toContain('role   = aws_iam_role.github["kcw-gh-essay-ingest"].id');
  });

  it("exposes the role ARN as a repo variable output", () => {
    expect(outputs).toMatch(/AWS_ROLE_ESSAY_INGEST_ARN\s*=\s*aws_iam_role\.github\["kcw-gh-essay-ingest"\]\.arn/);
  });
});
