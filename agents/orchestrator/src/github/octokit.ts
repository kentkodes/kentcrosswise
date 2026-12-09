// GitHubClient over the REST API, authenticated as the orchestrator GitHub App (DESIGN §4.1).
// @octokit/auth-app signs a JWT with the App's private key, exchanges it for an installation
// token (cached and renewed by auth-app, ~1 h) and sends that token on every request.
import { createPrivateKey } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { MERGE_INPUT_ARTIFACT, MERGE_INPUT_FILE, MergeInputFormatError, parseMergeInput } from "@kcw/core/merge-input";
import { verifyTrustedPreview, type GitHubRead } from "@kcw/core/trusted-run";
import { getSecret } from "@kcw/secrets";
import {
  ArtifactFormatError,
  DEFAULT_REPO,
  GitHubApiError,
  GitHubConfigError,
  MERGE_RULES_CHECK,
  type ArtifactResult,
  type CancelResult,
  type ChangedFile,
  type CreateIssueInput,
  type CreatedIssue,
  type DispatchResult,
  type DispatchWorkflowInput,
  type FindWorkflowRunInput,
  type GetArtifactInput,
  type GitHubClient,
  type ListRecentIssuesInput,
  type MergePrInput,
  type MergeResult,
  type PostCheckInput,
  type PostedCheck,
  type PrDiff,
  type PrMergeState,
  type RecentIssue,
  type WorkflowRunInfo,
} from "./types";
import { ZipFormatError, readZipEntry } from "./zip";

/** Upper bound for the artifact zip and for the extracted JSON (the real file is a few KB). */
export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

export interface AppCredentials {
  /** The App's client ID (`Iv...`, secret key github_app_client_id) or its numeric App ID; both work as the JWT issuer. */
  appId: string;
  /** PEM, PKCS#8 or PKCS#1 (GitHub's download format). */
  privateKey: string;
  installationId: number;
}

export interface OctokitClientOptions {
  /** `owner/name`; defaults to DEFAULT_REPO. */
  repo?: string;
  /** Injected in tests (never the network there). Also used for the artifact download. */
  fetch?: typeof fetch;
  /** Fixed-code lines only (`dispatch_run_id_missing`), never response content. Defaults to console.log. */
  log?: (line: string) => void;
}

/**
 * The REST API version sent with a dispatch (RUN-ID-MAPPING-SPEC §1). 2022-11-28 accepts
 * `return_run_details`; 2026-03-10 removes the parameter and always answers 200 with run details.
 * Moving to 2026-03-10 means dropping `return_run_details` here; parsing accepts both answers.
 */
export const DISPATCH_API_VERSION = "2022-11-28";

/** The fixed log code of a dispatch without a usable run id (204, missing or invalid). */
export const DISPATCH_RUN_ID_MISSING = "dispatch_run_id_missing";

/** Run details are ~200 bytes; anything far larger is not a dispatch answer. */
const MAX_DISPATCH_BODY_CHARS = 64 * 1024;

/** The exact JSON text of a positive integer below 2^53 (at most 16 digits; the BigInt check bounds the rest). */
const RUN_ID_TEXT = /^[1-9][0-9]{0,15}$/;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** JSON.parse's reviver with the source text access argument (Node 21+; absent on older runtimes). */
type SourceReviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

/**
 * The top-level `workflow_run_id` of a dispatch answer's raw body, or null. Valid only as a positive
 * safe integer: GitHub ids are int64 and must never be rounded, so anything at or above 2^53 is
 * refused. The value is checked twice: the parsed number must be a safe integer (a decimal at or
 * above 2^53 always parses to a number at or above 2^53), and, where the runtime exposes the raw
 * JSON text of the value (JSON.parse source text access), those exact characters must be plain
 * digits below 2^53, so forms such as `12.0`, `1e3` or a rounded neighbour of 2^53 are refused too.
 */
export function parseDispatchRunId(text: string): number | null {
  if (text.length === 0 || text.length > MAX_DISPATCH_BODY_CHARS) return null;
  const sources = new Map<object, string | undefined>();
  const reviver: SourceReviver = function (key, value, context) {
    if (key === "workflow_run_id" && typeof this === "object" && this !== null) sources.set(this, context?.source);
    return value;
  };
  let root: unknown;
  try {
    root = JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    return null;
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) return null;
  const value = (root as Record<string, unknown>).workflow_run_id;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  const source = sources.get(root);
  if (source !== undefined && (!RUN_ID_TEXT.test(source) || BigInt(source) > MAX_SAFE)) return null;
  return value;
}

/**
 * The run id of a 200 dispatch answer. The request asks Octokit for the unparsed body (a stream),
 * so the id is validated from its raw text. A body Octokit parsed anyway (a string, or an object
 * from its bigint-aware JSON parser, where an unsafe integer is a bigint) is checked by type.
 */
async function runIdFromBody(data: unknown): Promise<number | null> {
  if (typeof data === "string") return parseDispatchRunId(data);
  if (data === null || data === undefined || data instanceof ReadableStream) {
    return parseDispatchRunId(await new Response(data ?? null).text());
  }
  if (typeof data === "object" && !Array.isArray(data)) {
    const value = (data as Record<string, unknown>).workflow_run_id;
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  return null;
}

export function parseRepo(full: string): { owner: string; repo: string } {
  const m = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(full);
  if (!m) throw new GitHubConfigError("repo must be owner/name");
  return { owner: m[1]!, repo: m[2]! };
}

function statusOf(err: unknown): number | undefined {
  return typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
    ? err.status
    : undefined;
}

const newestFirst = (a: { created_at: string | null | undefined; id: number }, b: typeof a) =>
  (b.created_at ?? "").localeCompare(a.created_at ?? "") || b.id - a.id;

export class OctokitGitHubClient implements GitHubClient {
  readonly owner: string;
  readonly repo: string;
  readonly #octokit: Octokit;
  readonly #fetch: typeof fetch;
  readonly #log: (line: string) => void;

  /** `octokit` must already be authenticated (see createOctokitGitHubClient). */
  constructor(octokit: Octokit, opts: OctokitClientOptions = {}) {
    ({ owner: this.owner, repo: this.repo } = parseRepo(opts.repo ?? DEFAULT_REPO));
    this.#octokit = octokit;
    this.#fetch = opts.fetch ?? fetch;
    this.#log = opts.log ?? ((line: string) => console.log(line));
  }

  get #r() {
    return { owner: this.owner, repo: this.repo };
  }

  /** The read-only GET the shared trusted-run check needs (undefined on 404). */
  readonly #reader: GitHubRead = {
    get: async <T>(path: string) => {
      try {
        return (await this.#octokit.request(`GET ${path}`)).data as T;
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },
  };

  /** Runs one API call; any failure becomes a GitHubApiError carrying only the operation and status. */
  async #call<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof GitHubApiError || err instanceof ArtifactFormatError || err instanceof MergeInputFormatError) throw err;
      throw new GitHubApiError(operation, statusOf(err), { cause: err });
    }
  }

  async createIssue(input: CreateIssueInput): Promise<CreatedIssue> {
    const { data } = await this.#call("createIssue", () =>
      this.#octokit.rest.issues.create({ ...this.#r, title: input.title, body: input.body, labels: input.labels ?? [] }),
    );
    return { number: data.number, url: data.html_url };
  }

  /**
   * Creates a workflow_dispatch run and returns its id (RUN-ID-MAPPING-SPEC §1). Uses
   * `octokit.request` because @octokit/rest 22's types (openapi-types 27) do not know
   * `return_run_details`. Once GitHub accepted the dispatch the run exists, so a 204, a missing or
   * an invalid id never fails or retries it: the result is `runId: null` plus one fixed-code log line.
   */
  async dispatchWorkflow(input: DispatchWorkflowInput): Promise<DispatchResult> {
    const res = await this.#call("dispatchWorkflow", () =>
      this.#octokit.request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
        ...this.#r,
        workflow_id: input.workflow,
        ref: input.ref ?? "main",
        inputs: input.inputs,
        return_run_details: true,
        headers: { "x-github-api-version": DISPATCH_API_VERSION },
        request: { parseSuccessResponseBody: false },
      }),
    );
    const status = res.status as number;
    let runId: number | null = null;
    if (status === 200) {
      try {
        runId = await runIdFromBody(res.data as unknown);
      } catch {
        runId = null; // an unreadable body: the run was still created
      }
    } else if (res.data instanceof ReadableStream) {
      await res.data.cancel().catch(() => undefined);
    }
    if (runId === null) {
      const reason = status === 204 || status === 205 ? "no_content" : "invalid";
      this.#log(`github: ${DISPATCH_RUN_ID_MISSING} workflow=${input.workflow} reason=${reason}`);
    }
    return { runId };
  }

  async merge(input: MergePrInput): Promise<MergeResult> {
    try {
      const { data } = await this.#octokit.rest.pulls.merge({
        ...this.#r,
        pull_number: input.pr,
        sha: input.headSha,
        merge_method: "squash",
        ...(input.title !== undefined && { commit_title: input.title }),
      });
      return data.merged ? { merged: true, sha: data.sha } : { merged: false, reason: "not_mergeable" };
    } catch (err) {
      const status = statusOf(err);
      if (status === 409) return { merged: false, reason: "head_changed" };
      if (status === 405) return { merged: false, reason: "not_mergeable" };
      throw new GitHubApiError("merge", status, { cause: err });
    }
  }

  async postCheck(input: PostCheckInput): Promise<PostedCheck> {
    const { data } = await this.#call("postCheck", () =>
      this.#octokit.rest.checks.create({
        ...this.#r,
        name: input.name ?? MERGE_RULES_CHECK,
        head_sha: input.headSha,
        ...(input.state === "pending"
          ? { status: "in_progress" as const }
          : { status: "completed" as const, conclusion: input.state }),
        output: { title: input.title, summary: input.summary },
      }),
    );
    return { id: data.id };
  }

  async cancelRun(runId: number): Promise<CancelResult> {
    try {
      await this.#octokit.rest.actions.cancelWorkflowRun({ ...this.#r, run_id: runId });
      return "cancelled";
    } catch (err) {
      // 409: the run already completed.
      if (statusOf(err) === 409) return "not_running";
      throw new GitHubApiError("cancelRun", statusOf(err), { cause: err });
    }
  }

  async getDiff(pr: number): Promise<PrDiff> {
    return this.#call("getDiff", async () => {
      const { data: pull } = await this.#octokit.rest.pulls.get({ ...this.#r, pull_number: pr });
      const listed = await this.#octokit.paginate(this.#octokit.rest.pulls.listFiles, {
        ...this.#r,
        pull_number: pr,
        per_page: 100,
      });
      const files: ChangedFile[] = [];
      const patches: Record<string, string | undefined> = {};
      for (const f of listed) {
        files.push({
          path: f.filename,
          status: f.status,
          ...(f.previous_filename !== undefined && { previousPath: f.previous_filename }),
        });
        patches[f.filename] = f.patch;
      }
      return {
        headSha: pull.head.sha,
        author: pull.user.login,
        files,
        patches,
        complete: files.length >= pull.changed_files,
      };
    });
  }

  async getArtifact(input: GetArtifactInput): Promise<ArtifactResult> {
    return this.#call("getArtifact", async () => {
      // Only the trusted preview run (workflow from main) may supply merge-rules input: a pull_request
      // workflow of the PR itself could forge it. The same check the owner merge script uses decides which run.
      const trusted = await verifyTrustedPreview(this.#reader, { repo: `${this.owner}/${this.repo}`, pr: input.pr, sha: input.headSha });
      if (!trusted.ok) return { found: false, reason: trusted.state === "pending" ? "trusted_run_pending" : "trusted_run_failed" } as const;
      const { data } = await this.#octokit.rest.actions.listWorkflowRunArtifacts({
        ...this.#r,
        run_id: trusted.runId,
        name: MERGE_INPUT_ARTIFACT,
        per_page: 100,
      });
      const artifact = data.artifacts
        .filter((a) => a.name === MERGE_INPUT_ARTIFACT && !a.expired)
        .sort(newestFirst)[0];
      if (!artifact) return { found: false, reason: "no_artifact" } as const;
      const zip = await this.#download(artifact.id, artifact.size_in_bytes);
      let file: Buffer | undefined;
      try {
        file = readZipEntry(zip, MERGE_INPUT_FILE, { maxBytes: MAX_ARTIFACT_BYTES });
      } catch (err) {
        if (err instanceof ZipFormatError) throw new ArtifactFormatError(err.message, { cause: err });
        throw err;
      }
      if (!file) throw new ArtifactFormatError(`${MERGE_INPUT_ARTIFACT} has no ${MERGE_INPUT_FILE}`);
      // parseMergeInput throws MergeInputFormatError on any deviation: callers fail closed.
      const parsed = parseMergeInput(file.toString("utf8"));
      if (parsed.pr !== input.pr || parsed.headSha !== input.headSha) throw new ArtifactFormatError(`${MERGE_INPUT_FILE} belongs to another PR or head`);
      return { found: true, input: parsed, runId: trusted.runId, artifactId: artifact.id };
    });
  }

  async findWorkflowRun(input: FindWorkflowRunInput): Promise<WorkflowRunInfo | null> {
    return this.#call("findWorkflowRun", async () => {
      const { data } = await this.#octokit.rest.actions.listWorkflowRuns({
        ...this.#r,
        workflow_id: input.workflow,
        event: "workflow_dispatch",
        created: `>=${input.createdAfter}`,
        per_page: 30,
      });
      const after = Date.parse(input.createdAfter);
      const run = data.workflow_runs
        .filter((r) => r.display_title === input.displayTitle && Date.parse(r.created_at) >= after)
        .sort(newestFirst)[0];
      return run ? { id: run.id, status: run.status ?? "unknown", conclusion: run.conclusion ?? null } : null;
    });
  }

  async listRecentIssues(input: ListRecentIssuesInput): Promise<RecentIssue[]> {
    return this.#call("listRecentIssues", async () => {
      const { data } = await this.#octokit.rest.issues.listForRepo({
        ...this.#r,
        state: "all",
        sort: "created",
        direction: "desc",
        since: input.createdAfter, // updated since: a superset of created since
        per_page: 100,
      });
      const after = Date.parse(input.createdAfter);
      // Pull requests are listed as issues too; only an App (bot) author counts, so a marker in a stranger's issue is ignored.
      return data
        .filter((i) => i.pull_request === undefined && i.user?.type === "Bot" && Date.parse(i.created_at) >= after)
        .map((i) => ({ number: i.number, body: i.body ?? "", createdAt: i.created_at }));
    });
  }

  async getBranchHead(branch: string): Promise<string> {
    return this.#call("getBranchHead", async () => {
      const { data } = await this.#octokit.rest.repos.getBranch({ ...this.#r, branch });
      return data.commit.sha;
    });
  }

  async readFile(path: string, ref: string): Promise<string | null> {
    try {
      return await this.#call("readFile", async () => {
        const { data } = await this.#octokit.rest.repos.getContent({ ...this.#r, path, ref });
        if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
        return Buffer.from(data.content, "base64").toString("utf8");
      });
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) return null;
      throw err;
    }
  }

  async getPrMergeState(pr: number): Promise<PrMergeState> {
    return this.#call("getPrMergeState", async () => {
      const { data } = await this.#octokit.rest.pulls.get({ ...this.#r, pull_number: pr });
      return { merged: data.merged, mergeCommitSha: data.merge_commit_sha ?? null };
    });
  }

  /**
   * The download endpoint answers 302 with a short-lived signed URL (GitHub docs). The redirect is
   * followed here with a plain fetch, so the installation token is never sent to the storage host.
   */
  async #download(artifactId: number, declaredSize: number): Promise<Buffer> {
    if (declaredSize > MAX_ARTIFACT_BYTES) throw new ArtifactFormatError(`artifact larger than ${MAX_ARTIFACT_BYTES} bytes`);
    const res = await this.#octokit.request("GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}", {
      ...this.#r,
      artifact_id: artifactId,
      archive_format: "zip",
      request: { redirect: "manual" },
    });
    const status = res.status as number;
    const location = res.headers.location;
    if (status < 300 || status >= 400 || typeof location !== "string") {
      throw new GitHubApiError("getArtifact download", status);
    }
    const blob = await this.#fetch(location, { redirect: "follow" });
    if (!blob.ok) throw new GitHubApiError("getArtifact download", blob.status);
    const length = Number(blob.headers.get("content-length") ?? "0");
    if (length > MAX_ARTIFACT_BYTES) throw new ArtifactFormatError(`artifact larger than ${MAX_ARTIFACT_BYTES} bytes`);
    const body = Buffer.from(await blob.arrayBuffer());
    if (body.length > MAX_ARTIFACT_BYTES) throw new ArtifactFormatError(`artifact larger than ${MAX_ARTIFACT_BYTES} bytes`);
    return body;
  }
}

/**
 * What the installation token may do (DESIGN §11 Q11): the least the calls above need, a subset of
 * the App's permissions (§4.1). Per GitHub's "Permissions required for GitHub Apps":
 * - actions write: workflow dispatch and run cancel; read covers listing runs, their artifacts and
 *   the artifact download;
 * - checks write: create the `kcw/merge-rules` check run;
 * - contents write: merge a pull request (listed under Contents only);
 * - issues write: create issues;
 * - pull_requests read: get a pull request and list its files;
 * - metadata read: implied for every token.
 * Not requested: pull_requests write and statuses read (the App has them; no call needs them).
 */
export const TOKEN_PERMISSIONS = {
  actions: "write",
  checks: "write",
  contents: "write",
  issues: "write",
  metadata: "read",
  pull_requests: "read",
} as const satisfies Record<string, "read" | "write">;

/** Octokit's request function as an auth hook sees it (typed loosely: @octokit/types is not a direct dependency). */
interface HookRequest {
  (options: unknown): Promise<unknown>;
  endpoint: {
    merge(route: unknown, parameters?: unknown): { url: string; headers: Record<string, string | undefined> };
    DEFAULTS: { baseUrl: string };
  };
}

/** createAppAuth's result, as used here. */
interface AppAuth {
  (opts: { type: "installation"; repositoryNames: string[]; permissions: Record<string, string> }): Promise<{ token: string }>;
  hook(request: HookRequest, route: unknown, parameters?: unknown): Promise<unknown>;
}

/**
 * An Octokit auth strategy that sends every REST call with an installation token scoped to one
 * repository and TOKEN_PERMISSIONS. createAppAuth's own hook always asks for an unscoped token
 * (it passes no repository or permission options), so this hook asks createAppAuth for the
 * scoped one explicitly. createAppAuth still signs the JWT, caches the token per scope, and
 * handles the App endpoints (`/app/...`, including the token exchange itself, which needs the JWT).
 */
function scopedInstallationAuth(options: {
  appId: string;
  privateKey: string;
  installationId: number;
  repositoryName: string;
  request?: unknown;
  log?: unknown;
}) {
  const { repositoryName, ...appOptions } = options;
  const appAuth = createAppAuth(appOptions as Parameters<typeof createAppAuth>[0]) as unknown as AppAuth;
  const scope = { type: "installation" as const, repositoryNames: [repositoryName], permissions: { ...TOKEN_PERMISSIONS } };
  const auth = () => appAuth(scope);
  const hook = async (request: HookRequest, route: unknown, parameters?: unknown) => {
    const endpoint = request.endpoint.merge(route, parameters);
    const path = endpoint.url.replace(request.endpoint.DEFAULTS.baseUrl, "");
    if (/^\/app(?:[/?]|$)/.test(path)) return appAuth.hook(request, route, parameters);
    endpoint.headers.authorization = `token ${(await appAuth(scope)).token}`;
    return request(endpoint);
  };
  return Object.assign(auth, { hook });
}

/** An Octokit authenticated as one installation of a GitHub App, with a token scoped to `repo` (owner/name). */
export function createAppOctokit(
  creds: AppCredentials,
  opts: Pick<OctokitClientOptions, "fetch"> & { repo?: string } = {},
): Octokit {
  return new Octokit({
    authStrategy: scopedInstallationAuth,
    auth: {
      appId: creds.appId,
      privateKey: creds.privateKey,
      installationId: creds.installationId,
      repositoryName: parseRepo(opts.repo ?? DEFAULT_REPO).repo,
    },
    userAgent: "kcw-orchestrator",
    ...(opts.fetch && { request: { fetch: opts.fetch } }),
  });
}

export function createOctokitGitHubClient(creds: AppCredentials, opts: OctokitClientOptions = {}): OctokitGitHubClient {
  return new OctokitGitHubClient(createAppOctokit(creds, opts), opts);
}

/** Keys of the orchestrator's secret `/kcw/prod/orchestrator` (DESIGN §6). */
export const APP_SECRET_KEYS = {
  appId: "github_app_client_id",
  installationId: "github_app_installation_id",
  privateKey: "github_app_private_key",
} as const;

export interface SecretGetter {
  get(name: string, key: string): Promise<string>;
}

/**
 * Reads the App credentials from the orchestrator's secret (D9: env holds the secret *name*).
 * Errors name the secret key, never a value.
 */
export async function readAppCredentials(secretName: string, secrets?: SecretGetter): Promise<AppCredentials> {
  const get = (key: string) => (secrets ? secrets.get(secretName, key) : getSecret(secretName, key));
  const [appId, installation, key] = await Promise.all([
    get(APP_SECRET_KEYS.appId),
    get(APP_SECRET_KEYS.installationId),
    get(APP_SECRET_KEYS.privateKey),
  ]);
  if (appId.trim() === "") throw new GitHubConfigError(`${APP_SECRET_KEYS.appId} is empty`);
  if (!/^\d+$/.test(installation.trim()) || Number(installation) < 1) {
    throw new GitHubConfigError(`${APP_SECRET_KEYS.installationId} must be a positive integer`);
  }
  return { appId: appId.trim(), privateKey: normalizePrivateKey(key), installationId: Number(installation.trim()) };
}

const PEM = /-----BEGIN ((?:RSA )?PRIVATE KEY)-----([\s\S]*?)-----END \1-----/;

/**
 * Rebuilds the App's PEM key so it parses whatever happened to its line breaks, then checks that
 * it does. A key pasted into the Secrets Manager console's key/value field loses its newlines
 * (single-line input) or gets spaces or literal `\n` instead; the JWT library then fails before
 * any request (Node: "DECODER routines::unsupported" for PKCS#1, WebCrypto "Invalid keyData" for
 * PKCS#8), which surfaced as a status-less GitHubApiError on the first App call (P2-17 sweeper).
 * Errors name the setting and the parser's error, never key material.
 */
export function normalizePrivateKey(raw: string): string {
  const m = PEM.exec(raw.replace(/\\n/g, "\n"));
  if (!m) throw new GitHubConfigError(`${APP_SECRET_KEYS.privateKey} is not a PEM private key`);
  const body = m[2]!.replace(/\s+/g, "");
  if (body.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    throw new GitHubConfigError(`${APP_SECRET_KEYS.privateKey} has a malformed PEM body`);
  }
  const pem = `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END ${m[1]}-----\n`;
  try {
    createPrivateKey(pem);
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? ` ${String(err.code)}` : "";
    throw new GitHubConfigError(`${APP_SECRET_KEYS.privateKey} does not parse as a private key${code}`, { cause: err });
  }
  return pem;
}

/** The production client: credentials from the orchestrator secret, Octokit with App auth. */
export async function githubClientFromSecret(
  secretName: string,
  opts: OctokitClientOptions & { secrets?: SecretGetter } = {},
): Promise<OctokitGitHubClient> {
  return createOctokitGitHubClient(await readAppCredentials(secretName, opts.secrets), opts);
}
