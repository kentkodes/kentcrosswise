import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_CONFIGS, WORKFLOW_AGENTS } from "../lib/agents";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8").replace(/\r/g, "");
function jobs(yml: string): Record<string, string> {
  const chunks = yml.split(/^ {2}([a-z]+):\n/gm);
  const out: Record<string,string> = {};
  for(let i=1;i<chunks.length;i+=2) if(chunks[i+1]?.includes("runs-on:")) out[chunks[i]!] = chunks[i+1]!;
  return out;
}
const tools = (s: string) => s.replace(/\s+/g," ").trim().split(",").map(s=>s.trim());
const prompt = (job: string) => / {10}prompt: \|\n((?: {12}[^\n]*\n|\n)*)/.exec(job)?.[1] ?? "";
const permissions = (job: string) => Object.fromEntries(
  (/ {4}permissions:\n((?: {6}[^\n]+\n)*)/.exec(job)?.[1] ?? "").trim().split("\n")
    .filter(Boolean).map((line) => line.trim().split(": ")),
);
describe.each(WORKFLOW_AGENTS)("isolated %s workflow", (agent) => {
  const yml=read(`.github/workflows/agent-${agent}.yml`), job=jobs(yml);
  it("separates public prepare, work and privileged publish/report runners",()=>{
    expect(Object.keys(job)).toEqual(agent==='qa' ? ['prepare','start','work','review','publish','report'] : ['prepare','start','work','publish','report']);
    expect(yml).toMatch(/^permissions: \{\}$/m);
    expect(job.prepare).toContain("vars.KCW_AGENT_WORKFLOWS_ENABLED == 'true'");
    for(const name of ['start','publish','report']) {
      expect(job[name]).toContain(`environment: agent-publish-${agent}`);
      expect(job[name]).toContain(`vars.AWS_ROLE_AGENT_${agent.toUpperCase()}_ARN`);
      expect(job[name]).toContain(`--command guard --agent ${agent}`);
      expect(job[name]!.indexOf('--command guard')).toBeLessThan(job[name]!.indexOf('uses: aws-actions/configure-aws-credentials'));
      expect(job[name]).not.toMatch(/path: payload|ref: main|--dir payload|--source|execution_file/);
    }
    expect(yml).not.toContain('AWS_ROLE_AGENT_ARN');
    expect(job.work).not.toMatch(/environment: agent-publish|create-github-app-token|KCW_APP|AWS_ROLE_AGENT_(DEVELOPER|QA|SCRAPER|DOCS)_ARN|kcw-report/);
    expect(job.prepare).not.toMatch(/id-token: write|aws-actions|create-github-app-token/);
  });
  it("pins all trusted source and avoids caches and lifecycle scripts before privilege",()=>{
    expect(yml).not.toMatch(/uses: actions\/cache|cache: true|ref: main/);
    // The only local action is the SSM reader, from the pinned trusted checkout (never payload/).
    expect([...new Set(yml.match(/uses: \.\/\S+/g))]).toEqual(["uses: ./.github/actions/ssm-json-env"]);
    expect(yml).not.toMatch(/pnpm exec tsx (?!--tsconfig scripts\/tsconfig\.json)/);
    for (const name of Object.keys(job)) {
      expect(job[name]).toContain('ref: ${{ github.sha }}');
      expect(job[name]).toContain('persist-credentials: false');
      expect(job[name]).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    }
    expect(job.publish).not.toContain('pnpm install --frozen-lockfile\n');
    expect(job.report).not.toContain('pnpm install --frozen-lockfile\n');
  });
  it("normalizes and masks the fetched App key only on the trusted publisher before token minting", () => {
    const command = "pnpm exec tsx --tsconfig scripts/tsconfig.json scripts/agent-private-key.ts";
    expect(job.publish!.split(command)).toHaveLength(2);
    expect(job.publish!.indexOf("uses: ./.github/actions/ssm-json-env")).toBeLessThan(job.publish!.indexOf(command));
    expect(job.publish!.indexOf(command)).toBeLessThan(job.publish!.indexOf("uses: actions/create-github-app-token"));
    expect(job.publish).toContain("private-key: ${{ env.KCW_APP_PRIVATE_KEY }}");
    for (const [name, content] of Object.entries(job)) if (name !== "publish") {
      expect(content).not.toContain("agent-private-key");
    }
  });
  it("consumes explicit job-produced immutable artifact ids and no artifact-name fallback",()=>{
    const downloads=[...yml.matchAll(/uses: actions\/download-artifact@[^]*?(?= {6}-|$)/g)].map(m=>m[0]);
    expect(downloads.length).toBeGreaterThanOrEqual(4);
    for(const d of downloads) {
      expect(d).toMatch(/artifact-ids: \$\{\{ needs\.(prepare|work|review)\.outputs\.artifact_id \}\}/);
      expect(d).not.toMatch(/\n +name:|pattern:/);
    }
    expect(job.work).toContain('--command sanitize');
    expect(job.publish).toContain('--command publish');
    expect(job.report).toContain('if: always()');
    expect(yml).not.toContain('--claude-execution-file');
    expect(yml).not.toContain('--minutes');
  });
  it("keeps the work model tools aligned with the canonical role",()=>{
    const workTools=/--allowedTools "([^"]*)"/.exec(job.work!)?.[1];
    const roleTools=/## Tool allowlist[^]*?```\s*([^]*?)```/.exec(read(`docs/agents/${agent}.md`))?.[1];
    expect(workTools).toBeTruthy(); expect(tools(workTools!)).toEqual(tools(roleTools!));
    expect(workTools).not.toMatch(/git push|Bash\((?:aws|gh|curl|wget|node:\*)/);
    expect(job.work).toContain('github_token: ${{ github.token }}');
    if (agent === 'qa') {
      expect(job.work).toContain('anthropic_federation_rule_id: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}');
      expect(job.work).toContain('anthropic_organization_id: ${{ vars.ANTHROPIC_ORGANIZATION_ID }}');
      expect(job.work).toContain('anthropic_service_account_id: ${{ vars.ANTHROPIC_SERVICE_ACCOUNT_ID }}');
      expect(job.work).toContain('anthropic_workspace_id: ${{ vars.ANTHROPIC_WORKSPACE_ID }}');
      expect(job.work).not.toContain('anthropic_api_key');
      expect(job.work).toContain('--model claude-haiku-5-5');
      expect(job.work).not.toContain('deepseek');
      expect(job.work!.match(/--provider anthropic/g)).toHaveLength(2);
    } else {
      expect(job.work).not.toContain('anthropic_federation');
      expect(job.work).toContain('anthropic_api_key: ${{ env.DEEPSEEK_DEEPSEEK_API_KEY }}');
      expect(job.work).toContain('ANTHROPIC_BASE_URL: https://api.deepseek.com/anthropic');
      expect(job.work).toContain('--model deepseek-flash');
      expect(job.work).not.toContain('claude-haiku-5-5');
      expect(job.work!.match(/--provider deepseek/g)).toHaveLength(2);
    }
  });
  it("binds only the non-QA work job to the model environment", () => {
    const bound = agent === 'qa' ? [] : ['work'];
    for (const [name, content] of Object.entries(job)) expect(content.includes("environment: agent-model")).toBe(bound.includes(name));
  });
  it("uses Anthropic federation and Haiku only in the QA workflow", () => {
    if (agent === 'qa') {
      expect(yml).toContain("anthropic_federation_rule_id");
      expect(yml).toContain("claude-haiku-5-5");
      expect(yml).not.toContain("anthropic_api_key");
    } else {
      expect(yml).not.toContain("anthropic_federation");
      expect(yml).not.toContain("claude-haiku-5-5");
    }
  });
  if (agent === 'qa') it("reads no model key and assumes no model AWS role in QA", () => {
    expect(yml).not.toContain("AWS_ROLE_AGENT_MODEL_ARN");
    expect(yml).not.toContain("/kcw/agent/deepseek");
    expect(job.work).not.toContain("aws-actions");
    expect(job.work).not.toContain("ANTHROPIC_BASE_URL");
  });
  if (agent !== 'qa') it("reads the model key after the payload install and before the model step, with AWS credentials cleared for the model", () => {
    const w = job.work!;
    const aws = w.indexOf("uses: aws-actions/configure-aws-credentials");
    const secrets = w.indexOf("uses: ./.github/actions/ssm-json-env");
    const model = w.indexOf("uses: anthropics/claude-code-action");
    expect(w.indexOf("pnpm --dir payload install")).toBeLessThan(aws);
    expect(aws).toBeLessThan(secrets);
    expect(secrets).toBeLessThan(model);
    expect(w).toContain("role-to-assume: ${{ vars.AWS_ROLE_AGENT_MODEL_ARN }}");
    expect(w).toContain("DEEPSEEK, /kcw/agent/deepseek");
    const modelStep = w.slice(model, w.indexOf("        with:", model));
    expect(modelStep).toContain('AWS_ACCESS_KEY_ID: ""');
    expect(modelStep).toContain('AWS_SECRET_ACCESS_KEY: ""');
    expect(modelStep).toContain('AWS_SESSION_TOKEN: ""');
    expect(modelStep).toContain("ANTHROPIC_BASE_URL: https://api.deepseek.com/anthropic");
    expect(modelStep).not.toMatch(/AWS_ROLE|role-to-assume/);
  });
  it.skipIf(agent === "scraper")("carries the dispatch operation id into the run-name, prepare and the publisher fence (AR2 slice 2b)", () => {
    expect(yml).toContain(`run-name: ${agent} task \${{ inputs.task_id }} op \${{ inputs.op }}`);
    expect(/^ {6}op:\n((?: {8}[^\n]+\n)*)/m.exec(yml)?.[1]).toMatch(/type: string\n {8}required: true\n/);
    expect(job.prepare).toContain("KCW_OP: ${{ inputs.op }}");
    expect(job.publish).toContain("KCW_RUN_TOKEN: ${{ github.token }}");
    expect(job.publish).toContain(`--command publish --agent ${agent}`);
    for (const name of ["start", "work", "publish", "report"]) expect(job[name]).toContain("needs.prepare.outputs.skip != 'true'");
    for (const name of Object.keys(job).filter((n) => n !== "prepare")) expect(job[name]).not.toContain("KCW_OP");
  });
  it.skipIf(agent !== "scraper")("leaves the undispatched scraper without an operation id", () => {
    expect(yml).not.toMatch(/inputs\.op|KCW_OP/);
    expect(yml).toContain("run-name: scraper task ${{ inputs.task_id }}\n");
  });
  it("retains exact job permissions while explaining the command shapes", () => {
    const common = { actions: "read", contents: "read", "id-token": "write" };
    for (const [name, content] of Object.entries(job)) {
      expect(permissions(content)).toEqual(name === "prepare"
        ? { ...(agent === "scraper" ? {} : { actions: "read" }), contents: "read", issues: "read", "pull-requests": "read", checks: "read" }
        : name === "publish" || name === "review" ? { ...common, "pull-requests": "read", checks: "read" } : common);
    }
  });
  it("explains separately callable work commands without widening the tool rules", () => {
    const workPrompt = prompt(job.work!);
    const allowed = tools(/--allowedTools "([^"]*)"/.exec(job.work!)![1]!);
    const examples = ["git -C payload status", "git -C payload log -5 --oneline", "git -C payload add -- <path-relative-to-payload>",
      'git -C payload commit -m "<message>"', "pnpm --dir payload lint", "pnpm --dir payload typecheck", "pnpm --dir payload test"];
    for (const command of examples) {
      expect(workPrompt).toContain(`\`${command}\``);
      expect(allowed.some((rule) => rule === `Bash(${command})` ||
        (rule.endsWith(":*)") && command.startsWith(`${rule.slice(5, -3)} `)))).toBe(true);
    }
    expect(workPrompt).toContain("one Bash call per command");
    expect(workPrompt).toContain("Do not use cd, chained commands, shell heredocs or absolute git -C paths");
    expect(workPrompt).toContain("Keep Edit and Write targets inside payload/");
    expect(workPrompt).toContain("Read may access trusted root guidance/context and payload data");
    expect(workPrompt).toContain("status has no flags");
  });
  if(agent==='docs') it("names each run after its docs task and operation (the orchestrator's docs sweep finds runs by it)",()=>{
    expect(yml).toMatch(/^name: agent-docs\nrun-name: docs task \$\{\{ inputs\.task_id \}\} op \$\{\{ inputs\.op \}\}\n/);
  });
  if(agent==='docs') it("checks the edited payload documentation instead of the trusted root",()=>{
    expect(job.work).toContain('Bash(node payload/scripts/check-agent-docs.mjs)');
    expect(job.work).not.toContain('Bash(node scripts/check-agent-docs.mjs)');
    const playbook=read('docs/agents/docs.md');
    expect(playbook).toContain('node payload/scripts/check-agent-docs.mjs');
    expect(playbook).toContain('report the capability gap');
  });
  if(agent==='qa' || agent==='docs') it("publishes without an unsupported Issues permission",()=>{
    expect(job.publish).not.toContain('permission-issues:');
    expect(job.publish).toContain('permission-contents: write');
    expect(job.publish).toContain('permission-pull-requests: write');
  });
  if(agent==='qa') it("makes the final decision on a fresh runner with no PR execution or write tools",()=>{
    expect(job.review).toContain('--command review-input');
    expect(job.review).toContain('--command review-output');
    expect(job.review).not.toMatch(/pnpm --dir payload|Bash\(pnpm|Edit,|Write,|create-github-app-token|KCW_APP|environment: agent-publish|AWS_ROLE_AGENT_(DEVELOPER|QA|SCRAPER|DOCS|MODEL)_ARN|kcw-report|environment: agent-model|aws-actions|kcw\/agent\/deepseek/);
    expect(job.review).toContain("anthropic_federation_rule_id: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}");
    expect(job.review).toContain("anthropic_workspace_id: ${{ vars.ANTHROPIC_WORKSPACE_ID }}");
    expect(job.review).not.toContain("anthropic_api_key");
    expect(job.review).not.toContain("ANTHROPIC_BASE_URL");
    expect(job.review).toContain("--model claude-haiku-5-5");
    expect(job.review).toContain("--provider anthropic");
    expect(job.review).not.toContain("deepseek");
    expect(job.review).toContain('diff --no-ext-diff --no-textconv');
    expect(job.publish).toContain('needs: [prepare, work, review]');
    expect(prompt(job.review!)).toContain('git -C payload --no-pager diff --no-ext-diff --no-textconv origin/main...HEAD --');
    expect(tools(/--allowedTools "([^"]*)"/.exec(job.review!)![1]!)).toEqual([
      "Read", "Glob", "Grep", "Bash(git -C payload --no-pager diff --no-ext-diff --no-textconv:*)",
    ]);
  });
});

describe.each(WORKFLOW_AGENTS)("%s workflow limits and contract input match AGENT_CONFIGS (AR5a)", (agent) => {
  const yml = read(`.github/workflows/agent-${agent}.yml`), job = jobs(yml), cfg = AGENT_CONFIGS[agent];
  const minutes = (name: string) => Number(/timeout-minutes: (\d+)/.exec(job[name]!)?.[1]);
  const turns = (name: string) => [...job[name]!.matchAll(/--max-turns (\d+)/g)].map((m) => Number(m[1]));
  it("pins each model job's timeout and turn limit", () => {
    expect(minutes("work")).toBe(cfg.limits.work.minutes);
    expect(turns("work")).toEqual([cfg.limits.work.turns]);
    if (cfg.limits.review) {
      expect(minutes("review")).toBe(cfg.limits.review.minutes);
      expect(turns("review")).toEqual([cfg.limits.review.turns]);
    } else expect(job.review).toBeUndefined();
  });
  it("takes the contract input only in the Developer and QA workflows, as a required string for prepare only", () => {
    const input = /^ {6}contract:\n((?: {8}[^\n]+\n)*)/m.exec(yml)?.[1];
    if (agent === "developer" || agent === "qa") {
      expect(input).toMatch(agent === "qa" ? /type: string\n {8}required: false\n {8}default: ""\n/ : /type: string\n {8}required: true\n/);
      expect(job.prepare).toContain("KCW_CONTRACT: ${{ inputs.contract }}");
      expect(Object.keys(job).filter((n) => n !== "prepare").every((n) => !job[n]!.includes("KCW_CONTRACT"))).toBe(true);
      expect(yml.match(/inputs\.contract/g)).toHaveLength(1);
    } else {
      expect(input).toBeUndefined();
      expect(yml).not.toMatch(/contract/i);
    }
  });
});

describe("publish contract binding order (AR5a)", () => {
  it("checks the contract after the fence and before any git work, push or review", () => {
    const src = read("scripts/agent-pipeline.ts");
    const at = (needle: string) => { const i = src.indexOf(needle); expect(i).toBeGreaterThan(0); return i; };
    const binding = at("requireContractIssue(gh, c, contract)");
    expect(at("await fence(")).toBeLessThan(at("readContract("));
    expect(binding).toBeLessThan(at('runGit(["init"'));
    expect(binding).toBeLessThan(at("pushCommits("));
    expect(binding).toBeLessThan(at("submitReview("));
  });
});
