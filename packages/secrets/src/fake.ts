import { GetParameterCommand, PutParameterCommand } from "@aws-sdk/client-ssm";
import { SecretStore, isSsmName, type SecretJson, type SsmLike } from "./store";

function awsError(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

/**
 * In-memory stand-in for the AWS SSM client. It records every command and can be told to fail.
 * Values are kept as raw strings, exactly like AWS.
 */
export class FakeAwsSecrets implements SsmLike {
  readonly values = new Map<string, string>();
  readonly calls: { command: string; name: string }[] = [];
  /** If set, the next `send` throws an error with this AWS error name. */
  failNextWith: string | undefined;

  constructor(initial: Readonly<Record<string, string | SecretJson>> = {}) {
    for (const [name, value] of Object.entries(initial)) {
      this.values.set(name, typeof value === "string" ? value : JSON.stringify(value));
    }
  }

  async send(command: GetParameterCommand | PutParameterCommand): Promise<unknown> {
    if (command instanceof GetParameterCommand) {
      if (command.input.WithDecryption !== true) throw new Error("fake: GetParameter without WithDecryption");
      return this.#get("GetParameter", command.input.Name);
    }
    if (command instanceof PutParameterCommand) {
      if (command.input.Type !== "SecureString" || command.input.Overwrite !== true) {
        throw new Error("fake: PutParameter must be a SecureString with Overwrite");
      }
      return this.#put("PutParameter", command.input.Name, command.input.Value);
    }
    throw new Error("fake: unsupported command");
  }

  #check(command: string, name: string | undefined): string {
    if (name === undefined) throw new Error(`fake: ${command} without a name`);
    if (!isSsmName(name)) throw new Error(`fake: ${command} called for "${name}"`);
    this.calls.push({ command, name });
    if (this.failNextWith !== undefined) {
      const failure = this.failNextWith;
      this.failNextWith = undefined;
      throw awsError(failure);
    }
    return name;
  }

  #get(command: string, rawName: string | undefined): unknown {
    const name = this.#check(command, rawName);
    const value = this.values.get(name);
    if (value === undefined) throw awsError("ParameterNotFound");
    return { Parameter: { Name: name, Value: value } };
  }

  #put(command: string, rawName: string | undefined, value: string | undefined): unknown {
    const name = this.#check(command, rawName);
    if (value === undefined) throw new Error(`fake: ${command} without a value`);
    this.values.set(name, value);
    return {};
  }
}

/** A real SecretStore backed by the in-memory fake. Use it in tests of code that needs secrets. */
export function createFakeSecrets(initial: Readonly<Record<string, string | SecretJson>> = {}): {
  store: SecretStore;
  aws: FakeAwsSecrets;
} {
  const aws = new FakeAwsSecrets(initial);
  return { store: new SecretStore({ ssm: aws }), aws };
}
