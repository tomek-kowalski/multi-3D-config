import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The permanent enhancement instructions: two Markdown files in src/server/prompts, the single source
 * of truth. Both are read for every request (they are small) and both are mandatory: if either cannot
 * be read or is empty, no request is sent — there is no fallback prompt. Changing the instructions
 * means editing the Markdown files only (the version below changes with their content).
 *
 * Production deployments must ship src/server/prompts/*.md: next.config.ts traces them into the route's
 * server bundle (outputFileTracingIncludes), and the files are resolved from the project root.
 */
export const PROMPT_FILES = ["furniture-preservation.md", "photorealistic-enhancement.md"] as const;

export interface PermanentPrompts {
  readonly preservation: string;
  readonly enhancement: string;
  /** "p1-" + first 16 hex characters of SHA-256 over both files (recorded with every generation). */
  readonly version: string;
}

let directory: string | null = null;

/** Tests only: read the prompt files from another directory (null: the project's). */
export function setPromptDirectoryForTests(dir: string | null): void {
  directory = dir;
}

export function promptDirectory(): string {
  return directory ?? join(process.cwd(), "src", "server", "prompts");
}

export class PromptUnavailableError extends Error {
  constructor(readonly file: string) {
    super(`Mandatory prompt file unavailable: ${file}`);
  }
}

export async function loadPermanentPrompts(): Promise<PermanentPrompts> {
  const texts: string[] = [];
  for (const file of PROMPT_FILES) {
    let text: string;
    try {
      text = (await readFile(join(promptDirectory(), file), "utf8")).replace(/\r\n/g, "\n").trim();
    } catch {
      throw new PromptUnavailableError(file);
    }
    if (!text) throw new PromptUnavailableError(file);
    texts.push(text);
  }
  const [preservation, enhancement] = texts;
  const version = "p1-" + createHash("sha256").update(`${preservation}\n\u0000\n${enhancement}`).digest("hex").slice(0, 16);
  return { preservation, enhancement, version };
}
