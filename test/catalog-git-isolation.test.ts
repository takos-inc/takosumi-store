import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultCheckoutSource,
  defaultResolveGitRefs,
} from "../scripts/catalog-conformance.ts";

describe("catalog Git process isolation", () => {
  test("both remote operations discard operator Git configuration and forbid redirects", async () => {
    const root = await mkdtemp(join(tmpdir(), "store-git-isolation-test-"));
    const bin = join(root, "bin");
    const log = join(root, "git.log");
    const original = Object.fromEntries(
      [
        "PATH",
        "HOME",
        "XDG_CONFIG_HOME",
        "GIT_CONFIG_PARAMETERS",
        "GIT_ASKPASS",
        "CONFORMANCE_GIT_TEST_LOG",
      ].map((key) => [key, process.env[key]]),
    );
    try {
      await mkdir(bin);
      await writeFile(
        join(root, ".gitconfig"),
        "[http]\n\tfollowRedirects = true\n",
      );
      await writeFile(
        join(root, ".netrc"),
        "machine example.com login secret\n",
      );
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s|%s|%s|%s\\n' "$PWD" "$GIT_CEILING_DIRECTORIES" "$HOME" "$XDG_CONFIG_HOME" "\${GIT_CONFIG_PARAMETERS-unset}" "\${GIT_ASKPASS-unset}" "\${GIT_CONFIG_GLOBAL-unset}" "\${GIT_CONFIG_NOSYSTEM-unset}" "$*" >> "$CONFORMANCE_GIT_TEST_LOG"
case " $* " in
  *" ls-remote "*) printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\tHEAD\\n' ;;
  *" rev-parse HEAD "*) printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' ;;
esac
`,
      );
      await chmod(join(bin, "git"), 0o700);
      process.env.PATH = `${bin}:${original.PATH ?? ""}`;
      process.env.HOME = root;
      process.env.XDG_CONFIG_HOME = root;
      process.env.GIT_CONFIG_PARAMETERS = "'http.followRedirects=true'";
      process.env.GIT_ASKPASS = join(root, "credential-helper");
      process.env.CONFORMANCE_GIT_TEST_LOG = log;

      const url = "https://example.com/public/repo.git";
      expect(await defaultResolveGitRefs(url)).toEqual([
        { commit: "a".repeat(40), ref: "HEAD" },
      ]);
      const checkout = await defaultCheckoutSource(url, "HEAD", "a".repeat(40));
      checkout.cleanup();

      const calls = (await readFile(log, "utf8")).trim().split("\n");
      expect(calls.length).toBeGreaterThanOrEqual(6);
      for (const call of calls) {
        const [
          cwd,
          ceiling,
          home,
          xdg,
          parameters,
          askpass,
          globalConfig,
          noSystem,
          args,
        ] = call.split("|");
        expect(ceiling).toBe(dirname(home!));
        expect(cwd).not.toBe(process.cwd());
        if (args?.includes("ls-remote")) expect(cwd).toBe(home);
        expect(home).not.toBe(root);
        expect(home).toBe(xdg);
        expect(existsSync(home!)).toBe(false);
        expect(parameters).toBe("unset");
        expect(askpass).toBe("unset");
        expect(globalConfig).toBe("/dev/null");
        expect(noSystem).toBe("1");
        expect(args).toContain("http.followRedirects=false");
        expect(args).toContain("credential.helper=");
      }
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
