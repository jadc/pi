import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL = "skill";

function isInside(directory: string, path: string) {
  const rel = relative(directory, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveReference(skill: Skill, reference: string) {
  if (basename(skill.filePath) !== "SKILL.md") {
    throw new Error("Only directory-backed skills support references.");
  }
  if (!reference.trim() || win32.isAbsolute(reference) || /^[a-z]:/i.test(reference)) {
    throw new Error("Provide a non-blank, relative skill reference path.");
  }

  const candidate = resolve(skill.baseDir, reference);
  const containmentError = "Skill reference must be a file inside the skill directory.";
  if (!isInside(skill.baseDir, candidate)) throw new Error(containmentError);

  let baseDir: string;
  let path: string;
  try {
    [baseDir, path] = await Promise.all([realpath(skill.baseDir), realpath(candidate)]);
  } catch {
    throw new Error(`Could not resolve skill reference ${JSON.stringify(reference)}.`);
  }
  if (!isInside(baseDir, path)) {
    // Per-file installs may mirror the skill's relative layout into a symlink tree.
    const sourceSkill = await realpath(skill.filePath).catch(() => undefined);
    const mirrored = sourceSkill && resolve(dirname(sourceSkill), relative(skill.baseDir, candidate));
    if (path !== mirrored) throw new Error(containmentError);
  }
  // Pi's read tool normalizes these spaces, which could redirect the checked path.
  if ([candidate, path].some((file) => /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(file))) {
    throw new Error("Skill reference path contains spaces that read would normalize.");
  }
  const stats = await stat(path).catch(() => undefined);
  if (!stats?.isFile()) throw new Error("Skill reference must be an accessible regular file.");
  // Give read permission hooks the installed path, just as for SKILL.md itself.
  return candidate;
}

function stripLeadingFrontmatter(text: string) {
  // Match complete delimiter lines without parsing YAML or trimming the body.
  return text.replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/, "");
}

export default function skillExtension(pi: ExtensionAPI) {
  let catalog: { sessionId: string; skills: Map<string, Skill> } | undefined;

  pi.on("before_agent_start", (event, ctx) => {
    const { skills, selectedTools, hiddenTools, sections } = event.systemPromptOptions;
    const visible = skills.filter((skill) => !skill.disableModelInvocation);
    catalog = {
      sessionId: ctx.sessionManager.getSessionId(),
      skills: new Map(visible.map((skill) => [skill.name, skill])),
    };

    if (!selectedTools.includes(TOOL) || !selectedTools.includes("read") || !visible.length) return;

    const loader = hiddenTools.includes(TOOL) ? "tools.skill via codemode" : "skill";
    sections.skills = [
      `When a task matches a skill below, use ${loader} with its exact name to load the instructions.`,
      'To read a known bundled file of a directory-backed skill, pass the same name and a reference relative to the returned directory, such as "references/format.md".',
      "",
      ...visible.map(({ name, description }) => `- ${JSON.stringify(name)}: ${JSON.stringify(description)}`),
    ].join("\n");
  });

  pi.registerTool({
    name: TOOL,
    label: "Load skill",
    description: "Load a skill from the session's catalog by exact name, or read a known bundled file of a directory-backed skill with reference (e.g. references/format.md). Requires the read tool.",
    promptSnippet: "Load a skill by name",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      name: Type.String({ minLength: 1, description: "Exact name of a skill in the catalog" }),
      reference: Type.Optional(Type.String({
        description: "Known bundled file path relative to the directory-backed skill, e.g. references/format.md. Omit to load the main instructions.",
      })),
    }, { additionalProperties: false }),
    prepareLoadout(loadout) {
      if (!loadout.callable.some(({ name }) => name === "read")) {
        return { hiddenDeclarations: [TOOL] };
      }
    },
    async execute(_id, { name, reference: requestedReference }, _signal, _update, ctx) {
      if (!ctx.tools.some(({ name }) => name === "read")) {
        throw new Error("The skill tool requires read, which is unavailable in this session.");
      }

      const skill = catalog?.skills.get(name);
      if (!skill || catalog?.sessionId !== ctx.sessionManager.getSessionId()) {
        throw new Error(`No model-invocable skill named ${JSON.stringify(name)} in this session.`);
      }

      const reference = requestedReference || undefined;
      const path = reference === undefined ? skill.filePath : await resolveReference(skill, reference);
      // Use the authorized read tool so the same hooks and permissions apply.
      const { result, isError } = await ctx.executeTool("read", { path });
      const details = { path, read: result.details, ...(reference === undefined ? {} : { reference }) };
      if (isError) return { content: result.content, details, isError };

      const header = `Skill: ${skill.name}\nDirectory: ${skill.baseDir}`;
      const content = reference === undefined
        ? result.content.map((block, index) => index === 0 && block.type === "text"
          ? { ...block, text: stripLeadingFrontmatter(block.text) }
          : block)
        : result.content;
      return {
        content: [
          { type: "text", text: reference === undefined ? header : `${header}\nReference: ${JSON.stringify(reference)}` },
          ...content,
        ],
        details,
      };
    },
  });
}
