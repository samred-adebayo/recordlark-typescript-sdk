// What the tests of the packed package share: they pack it, install that file in
// an empty project without the npm registry, and run programs there.

import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const read = (path: string) => readFileSync(join(root, path), "utf8");

const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

// The variables that pnpm run test sets would change what npm does here.
export function environment(
  added: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(
    ([name]) => !/^(npm_|pnpm_|RECORDLARK_)/i.test(name),
  );
  return { ...Object.fromEntries(kept), ...added };
}

export interface Run {
  /** The exit code, or null when a signal ended the program. */
  code: number | string | null;
  stdout: string;
  stderr: string;
}

// Not execFileSync, which would stop a server of this process.
function run(
  command: string,
  args: string[],
  cwd: string,
  env = environment(),
): Promise<Run> {
  return new Promise((done) => {
    execFile(
      command,
      args,
      { cwd, env, timeout: 90_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : (error.code ?? null);
        done({ code, stdout, stderr });
      },
    );
  });
}

async function must(command: string, args: string[], cwd: string) {
  const { code, stdout, stderr } = await run(command, args, cwd);
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")}\n${stdout}${stderr}`);
  }
  return stdout;
}

/** An empty project that has the packed package installed. */
export interface App {
  dir: string;
  /** The packed file. */
  tarball: string;
  /** What node_modules held right after the install. */
  installed: string[];
  write(name: string, text: string): void;
  /** Runs Node.js in the project. */
  node(args: string[], env?: Record<string, string>): Promise<Run>;
  /**
   * Compiles files with the settings that tsc --init wrote, the types of
   * Node.js and the options given. The output goes to out/.
   */
  compile(
    name: string,
    files: string[],
    options?: Record<string, unknown>,
  ): Promise<Run>;
  /** Adds packages of this repository, such as for a type check. */
  link(...names: string[]): void;
  remove(): void;
}

export async function makeApp(): Promise<App> {
  const base = mkdtempSync(join(tmpdir(), "recordlark-packed-"));
  const packed = join(base, "packed");
  const dir = join(base, "app");
  mkdirSync(packed);
  mkdirSync(dir);
  await must("pnpm", ["pack", "--pack-destination", packed], root);
  const [file] = readdirSync(packed);
  if (file === undefined) throw new Error("pnpm pack made no file");
  const tarball = join(packed, file);

  const write = (name: string, text: string) =>
    writeFileSync(join(dir, name), text);
  write("package.json", '{ "private": true, "type": "module" }\n');
  // Nothing listens at the registry, so that any need for it fails.
  await must(
    "npm",
    [
      "install",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--cache",
      join(base, "cache"),
      "--registry",
      "http://127.0.0.1:9",
      tarball,
    ],
    dir,
  );
  const modules = join(dir, "node_modules");
  const installed = readdirSync(modules).filter(
    (name) => name !== ".package-lock.json",
  );
  await must(process.execPath, [tsc, "--init"], dir);

  return {
    dir,
    tarball,
    installed,
    write,
    node: (args, env) => run(process.execPath, args, dir, environment(env)),
    compile(name, files, options = {}) {
      const settings = `tsconfig.${name}.json`;
      write(
        settings,
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: { types: ["node"], outDir: "out", ...options },
          files,
        }),
      );
      return run(process.execPath, [tsc, "--project", settings], dir);
    },
    link(...names) {
      for (const name of names) {
        const to = join(modules, name);
        mkdirSync(dirname(to), { recursive: true });
        symlinkSync(realpathSync(join(root, "node_modules", name)), to);
      }
    },
    remove: () => rmSync(base, { recursive: true, force: true }),
  };
}

/** How many events the requests to the fake service hold. */
export function eventsIn(
  requests: readonly { path: string; body: string }[],
): unknown[] {
  return requests.flatMap(({ path, body }) => {
    const data = JSON.parse(body) as { events?: { event: unknown }[] };
    return path === "/v1/events/batch"
      ? (data.events ?? []).map((item) => item.event)
      : [data];
  });
}
